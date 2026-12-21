import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createPiAdapter } from '../src/adapters/pi-adapter.mjs';
import { createZcodeAdapter } from '../src/adapters/zcode-adapter.mjs';

function makeFakePiRpcChild({ sessionId, sessionFile, failOnPrompt = false, pid = 61001 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.commands = [];
  let streaming = false;
  let buf = '';

  const emitJson = (obj) => child.stdout.write(`${JSON.stringify(obj)}\n`);

  child.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const raw = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!raw.trim()) continue;
      const req = JSON.parse(raw);
      child.commands.push(req);
      if (req.type === 'get_state') {
        emitJson({ type: 'response', id: req.id, command: 'get_state', success: true, data: { sessionId, sessionFile, isStreaming: streaming } });
      } else if (req.type === 'prompt') {
        if (failOnPrompt) {
          emitJson({ type: 'response', id: req.id, command: 'prompt', success: true, data: { disposition: 'started' } });
          emitJson({ type: 'agent_start' });
          setTimeout(() => {
            child.stderr.write('fatal backend error\n');
            child.exitCode = 1;
            child.emit('exit', 1, null);
          }, 15);
          return;
        }
        streaming = true;
        emitJson({ type: 'response', id: req.id, command: 'prompt', success: true, data: { disposition: 'started' } });
        emitJson({ type: 'agent_start' });
      } else if (req.type === 'steer') {
        emitJson({ type: 'response', id: req.id, command: 'steer', success: true, data: { disposition: 'queued' } });
        emitJson({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'steered\u2028reply\u2029ok' }] } });
        streaming = false;
        emitJson({ type: 'agent_settled', aborted: false });
      } else if (req.type === 'abort') {
        emitJson({ type: 'response', id: req.id, command: 'abort', success: true, data: {} });
        streaming = false;
        emitJson({ type: 'agent_settled', aborted: true });
      }
    }
  });

  child.kill = (sig) => {
    child.signalCode = sig;
    setImmediate(() => child.emit('exit', null, sig));
    return true;
  };
  setImmediate(() => child.emit('spawn'));
  return child;
}

test('Pi adapter supports multi-profile discovery, ambiguity protection, native RPC steer/abort, and failed exit detection', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-pi-'));
  try {
    const defDir = path.join(tmp, 'pi-default');
    const altDir = path.join(tmp, 'pi-alt');
    const defSessDir = path.join(defDir, 'sessions', '--tmp-proj--');
    const altSessDir = path.join(altDir, 'sessions', '--tmp-proj--');
    fs.mkdirSync(defSessDir, { recursive: true });
    fs.mkdirSync(altSessDir, { recursive: true });

    const sharedId = '55555555-5555-4555-8555-555555555555';
    const altOnlyId = '99999999-9999-4999-8999-999999999999';
    const writeSession = (dir, id, text) => {
      const f = path.join(dir, `2026-12-21T00-00-00Z_${id}.jsonl`);
      fs.writeFileSync(
        f,
        [
          JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-12-21T00:00:00Z', cwd: '/tmp/proj' }),
          JSON.stringify({ type: 'message', timestamp: '2026-12-21T00:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text }] } }),
        ].join('\n') + '\n',
        'utf8',
      );
      return f;
    };
    writeSession(defSessDir, sharedId, 'from default profile');
    writeSession(altSessDir, sharedId, 'from alt profile');
    const altFile = writeSession(altSessDir, altOnlyId, 'alt only\u2028content');

    const spawns = [];
    const adapter = createPiAdapter({
      piBin: 'pi',
      agentDir: defDir,
      piProfiles: { alt: { bin: '/opt/mock/pi-alt', agentDir: altDir } },
      cancelTimeoutMs: 200,
      spawnImpl: (cmd, args, opts) => {
        const failNext = spawns.length === 1;
        const c = makeFakePiRpcChild({
          sessionId: failNext ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' : altOnlyId,
          sessionFile: altFile,
          failOnPrompt: failNext,
          pid: 61010 + spawns.length,
        });
        spawns.push({ cmd, args, env: opts.env, child: c });
        return c;
      },
    });

    // Multi-profile list + filter
    const allList = await adapter.list({});
    assert.equal(allList.count, 3);
    assert.deepEqual(allList.profiles, ['default', 'alt']);
    const altList = await adapter.list({ profile: 'alt' });
    assert.equal(altList.count, 2);
    assert.ok(altList.sessions.every((s) => s.profile === 'alt'));

    // Ambiguous session_id across two profiles rejects unless `profile` is specified
    await assert.rejects(() => adapter.read({ session_id: sharedId, include_git_stat: false }), /Ambiguous pi session/);
    const explicitRead = await adapter.read({ profile: 'alt', session_id: sharedId, include_git_stat: false });
    assert.equal(explicitRead.profile, 'alt');
    assert.match(explicitRead.transcript, /from alt profile/);

    // Spawn RPC under `alt` profile propagates PI_CODING_AGENT_DIR and supports native mid-turn steer + LF-only U+2028
    const sent = await adapter.send({ profile: 'alt', session_id: altOnlyId, prompt: 'start work' });
    assert.equal(sent.profile, 'alt');
    assert.equal(sent.state, 'running');
    assert.equal(spawns[0].cmd, '/opt/mock/pi-alt');
    assert.equal(spawns[0].env.PI_CODING_AGENT_DIR, altDir);

    const steered = await adapter.steer({ profile: 'alt', session_id: altOnlyId, prompt: 'pivot now' });
    assert.equal(steered.ok, true);
    assert.equal(steered.mode, 'rpc_steer');

    const waited = await adapter.wait({ profile: 'alt', session_id: altOnlyId, timeout_sec: 5 });
    assert.equal(waited.state, 'completed');
    assert.equal(waited.result, 'steered\u2028reply\u2029ok');

    // Start a second turn then abort natively
    await adapter.send({ profile: 'alt', session_id: altOnlyId, prompt: 'second turn' });
    const aborted = await adapter.interrupt({ profile: 'alt', session_id: altOnlyId });
    assert.equal(aborted.interrupted, true);
    assert.equal(aborted.mode, 'rpc_abort');

    // Non-zero RPC process crash maps wait state to `failed`
    const crashed = await adapter.send({ profile: 'default', prompt: 'crash test', wait_sec: 5 });
    assert.equal(crashed.state, 'failed');
    assert.match(crashed.note, /fatal backend error/);

    await adapter.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ZCode adapter uses indexed SQLite plans, filters synthetic parts, guards live presence, and binds --prompt= with node', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-zcode-'));
  try {
    const zDir = path.join(tmp, '.zcode', 'cli');
    fs.mkdirSync(path.join(zDir, 'db'), { recursive: true });
    const dbPath = path.join(zDir, 'db', 'db.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER,
        time_updated INTEGER, time_archived INTEGER, time_deleted INTEGER, last_outcome TEXT
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        time_created INTEGER, time_updated INTEGER, data TEXT
      );
      CREATE INDEX message_session_sequence_idx ON message (session_id, sequence, time_created, id);
      CREATE TABLE part (
        id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
        sequence INTEGER NOT NULL, data TEXT
      );
      CREATE INDEX part_session_message_sequence_idx ON part (session_id, message_id, sequence);
      CREATE TABLE session_runtime_presence (
        session_id TEXT NOT NULL, owner_id TEXT NOT NULL, process_id INTEGER NOT NULL,
        PRIMARY KEY (session_id, owner_id)
      );
    `);

    const sid = 'ses_test_zcode_1';
    const synthKey = 'sk' + '-ant-oat01-ZYXWVUTSRQPONMLKJIHG';
    const dirtyTitle = `${'t'.repeat(110)} ${synthKey}`;
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)').run(
      sid,
      dirtyTitle,
      '/tmp/zcode-proj',
      Date.now() - 2000,
      Date.now(),
      'completed',
    );
    db.prepare('INSERT INTO message VALUES (?, ?, 1, ?, ?, ?)').run(
      'm1',
      sid,
      Date.now() - 1000,
      Date.now() - 1000,
      JSON.stringify({ role: 'user', metadata: { visibility: 'model-only' } }),
    );
    db.prepare('INSERT INTO message VALUES (?, ?, 2, ?, ?, ?)').run(
      'm2',
      sid,
      Date.now() - 500,
      Date.now() - 500,
      JSON.stringify({ role: 'assistant' }),
    );
    db.prepare('INSERT INTO part VALUES (?, ?, ?, 1, ?)').run('p1', 'm2', sid, JSON.stringify({ type: 'text', synthetic: true, text: 'sys inject' }));
    db.prepare('INSERT INTO part VALUES (?, ?, ?, 2, ?)').run('p2', 'm2', sid, JSON.stringify({ type: 'text', text: 'real zcode answer' }));

    // Verify query plans strictly use both production indexes (critical for multi-GB ZCode DBs)
    const msgPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT id, sequence, time_created, time_updated, data FROM message WHERE session_id = ? ORDER BY sequence DESC LIMIT ?')
      .all(sid, 10)
      .map((r) => r.detail)
      .join(' | ');
    const partPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT id, sequence, data FROM part WHERE session_id = ? AND message_id = ? ORDER BY sequence ASC LIMIT 40')
      .all(sid, 'm2')
      .map((r) => r.detail)
      .join(' | ');
    assert.match(msgPlan, /message_session_sequence_idx/);
    assert.match(partPlan, /part_session_message_sequence_idx/);

    const spawns = [];
    const adapter = createZcodeAdapter({
      zcodeBin: '/opt/mock/zcode.cjs',
      dataDir: zDir,
      cancelTimeoutMs: 200,
      spawnImpl: (cmd, args) => {
        const c = new EventEmitter();
        c.pid = 62010 + spawns.length;
        c.exitCode = null;
        c.signalCode = null;
        c.stdout = new PassThrough();
        c.stderr = new PassThrough();
        c.kill = (sig) => {
          c.signalCode = sig;
          setImmediate(() => c.emit('exit', null, sig));
          return true;
        };
        setImmediate(() => {
          c.emit('spawn');
          c.stdout.write(`${JSON.stringify({ type: 'result', sessionId: 'ses_new_zcode_2', response: 'zcode ok' })}\n`);
          c.exitCode = 0;
          c.emit('exit', 0, null);
        });
        spawns.push({ cmd, args, child: c });
        return c;
      },
    });

    const listed = await adapter.list({ cwd: '/tmp/zcode-proj' });
    assert.equal(listed.count, 1);
    assert.doesNotMatch(listed.sessions[0].title, /oat01/);

    const readRes = await adapter.read({ session_id: sid, include_git_stat: false });
    assert.equal(readRes.state, 'idle');
    assert.match(readRes.transcript, /real zcode answer/);
    assert.doesNotMatch(readRes.transcript, /sys inject/);

    // .cjs invokes node with `--prompt=<text>` flag binding and extracts `response` from final result event
    const sent = await adapter.send({ prompt: '--bad-flag', wait_sec: 5 });
    assert.equal(sent.session_id, 'ses_new_zcode_2');
    assert.equal(sent.state, 'completed');
    assert.equal(sent.result, 'zcode ok');
    assert.equal(spawns[0].cmd, process.execPath);
    assert.equal(spawns[0].args[0], '/opt/mock/zcode.cjs');
    assert.ok(spawns[0].args.includes('--prompt=--bad-flag'));

    // Live runtime presence fails closed on send and steer
    db.prepare('INSERT INTO session_runtime_presence VALUES (?, ?, ?)').run(sid, `${process.pid}:tab-1`, process.pid);
    db.close();

    await assert.rejects(() => adapter.send({ session_id: sid, prompt: 'blocked' }), /active in external process/);
    const extSteer = await adapter.steer({ session_id: sid, prompt: 'blocked' });
    assert.equal(extSteer.ok, false);
    assert.equal(extSteer.mode, 'zcode_external_active');

    await adapter.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
