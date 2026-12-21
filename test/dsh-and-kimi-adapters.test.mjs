import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createDshAdapter } from '../src/adapters/dsh-adapter.mjs';
import { createKimiAdapter } from '../src/adapters/kimi-adapter.mjs';
import { MAX_ARGV_PROMPT_BYTES } from '../src/guards.mjs';

function makeFakeCliChild({ pid = 51001, autoExitCode = 0, stdoutLines = [] } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdinData = '';
  child.stdin.on('data', (d) => {
    child.stdinData += d.toString('utf8');
  });
  child.signals = [];
  child.kill = (sig) => {
    child.signals.push(sig);
    child.signalCode = sig;
    setImmediate(() => child.emit('exit', null, sig));
    return true;
  };
  setImmediate(() => {
    child.emit('spawn');
    for (const line of stdoutLines) child.stdout.write(`${line}\n`);
    if (autoExitCode !== null) {
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.exitCode = autoExitCode;
          child.emit('exit', autoExitCode, null);
        }
      }, 15);
    }
  });
  return child;
}

test('DSH adapter lists/reads SQLite, sends via stdin "-", enforces live lock fail-closed, and rejects symlinked locks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-dsh-'));
  try {
    const dshDir = path.join(tmp, '.dsh');
    fs.mkdirSync(path.join(dshDir, 'sessions', 'encoded-proj', '11111111-1111-4111-8111-111111111111'), { recursive: true });
    const db = new DatabaseSync(path.join(dshDir, 'session-index.sqlite'));
    db.exec(`
      CREATE TABLE persisted_sessions (
        id TEXT PRIMARY KEY, version INTEGER, created_at INTEGER, cwd TEXT,
        parent_session TEXT, seed_length INTEGER, delegation_depth INTEGER,
        agent_preset TEXT, revision INTEGER, generation INTEGER
      );
      CREATE VIRTUAL TABLE persisted_docs USING fts5(
        text, session_id UNINDEXED, seq UNINDEXED, type UNINDEXED, time UNINDEXED, surface UNINDEXED, codepoint_length UNINDEXED
      );
    `);
    const sid = 'session-11111111-1111-4111-8111-111111111111';
    db.prepare('INSERT INTO persisted_sessions VALUES (?, 4, ?, ?, NULL, 1, 0, ?, 1, 1)').run(sid, Date.now(), '/tmp/work-a', 'code');
    db.prepare('INSERT INTO persisted_docs VALUES (?, ?, 1, ?, ?, ?, 12)').run('user asks hi', sid, 'user/message', Date.now(), 'current');
    db.prepare('INSERT INTO persisted_docs VALUES (?, ?, 2, ?, ?, ?, 14)').run('assistant done', sid, 'turn/end', Date.now(), 'current');
    db.close();

    const spawns = [];
    const adapter = createDshAdapter({
      dshBin: 'dsh',
      dataDir: dshDir,
      headlessProfile: 'headless',
      cancelTimeoutMs: 200,
      spawnImpl: (cmd, args) => {
        const isLong = args.includes(sid) && spawns.length === 1;
        const c = makeFakeCliChild({
          pid: 51010 + spawns.length,
          autoExitCode: isLong ? null : 0,
          stdoutLines: [
            JSON.stringify({ type: 'session.started', session_id: 'session-22222222-2222-4222-8222-222222222222' }),
            JSON.stringify({ type: 'assistant.message', text: 'dsh headless ok' }),
          ],
        });
        spawns.push({ cmd, args, child: c });
        return c;
      },
    });

    const listed = await adapter.list({ cwd: '/tmp/work-a' });
    assert.equal(listed.count, 1);
    assert.equal(listed.sessions[0].id, sid);

    const readRes = await adapter.read({ session_id: sid, include_git_stat: false });
    assert.equal(readRes.state, 'idle');
    assert.match(readRes.transcript, /assistant done/);

    // New send passes leading-dash prompt via stdin `-`, never in argv
    const sent = await adapter.send({ prompt: '--flag-not-injected', wait_sec: 5 });
    assert.equal(sent.session_id, 'session-22222222-2222-4222-8222-222222222222');
    assert.equal(sent.state, 'completed');
    assert.equal(sent.result, 'dsh headless ok');
    assert.equal(spawns[0].args.includes('--flag-not-injected'), false);
    assert.equal(spawns[0].args.at(-1), '-');
    assert.equal(spawns[0].child.stdinData, '--flag-not-injected');

    // Managed steer cancels running job and resumes
    await adapter.send({ session_id: sid, prompt: 'start long task' });
    const steered = await adapter.steer({ session_id: sid, prompt: 'switch plan' });
    assert.equal(steered.ok, true);
    assert.equal(steered.mode, 'dsh_cancel_and_resume');
    assert.ok(spawns[1].child.signals.includes('SIGTERM'));

    // Real 0-byte DSH session.lock held open/flocked by an external process fails closed; stale 0-byte lock after exit is idle
    const lockPath = path.join(dshDir, 'sessions', 'encoded-proj', '11111111-1111-4111-8111-111111111111', 'session.lock');
    fs.writeFileSync(lockPath, '', 'utf8');
    const holder =
      process.platform === 'linux'
        ? spawn('flock', ['-F', lockPath, process.execPath, '-e', 'process.stdout.write("ready\\n"); setInterval(()=>{},1000);'], {
            stdio: ['ignore', 'pipe', 'ignore'],
          })
        : spawn(
            process.execPath,
            ['-e', 'const fs=require("fs"); fs.openSync(process.argv[1],"r"); process.stdout.write("ready\\n"); setInterval(()=>{},1000);', lockPath],
            { stdio: ['ignore', 'pipe', 'ignore'] },
          );
    try {
      await new Promise((resolve, reject) => {
        holder.once('error', reject);
        holder.stdout.once('data', resolve);
      });
      await assert.rejects(() => adapter.send({ session_id: sid, prompt: 'blocked' }), /locked by external process/);
      const extSteer = await adapter.steer({ session_id: sid, prompt: 'blocked' });
      assert.equal(extSteer.ok, false);
      assert.equal(extSteer.mode, 'dsh_external_locked');
      assert.equal(extSteer.external_lock_pid, holder.pid);
      const extRead = await adapter.read({ session_id: sid, include_git_stat: false });
      assert.equal(extRead.state, 'running_external');
      assert.equal(extRead.external_lock_pid, holder.pid);
    } finally {
      holder.kill('SIGKILL');
      await new Promise((r) => holder.once('exit', r));
    }
    // Stale 0-byte lock remaining on disk after holder exits is no longer running_external
    const staleRead = await adapter.read({ session_id: sid, include_git_stat: false });
    assert.notEqual(staleRead.state, 'running_external');
    assert.equal(staleRead.external_lock_pid, undefined);

    // Lock probe failure fails closed
    const failingProbeAdapter = createDshAdapter({
      dshBin: 'dsh',
      dataDir: dshDir,
      lockProbeImpl: async () => ({ locked: true, pid: null, probeError: 'probe binary unavailable' }),
    });
    await assert.rejects(() => failingProbeAdapter.send({ session_id: sid, prompt: 'blocked' }), /lock probe failed/);
    const probeSteer = await failingProbeAdapter.steer({ session_id: sid, prompt: 'blocked' });
    assert.equal(probeSteer.ok, false);
    assert.equal(probeSteer.lock_probe_error, 'probe binary unavailable');
    await failingProbeAdapter.dispose();

    // Symlinked session.lock fails closed (never followed, reports lock_probe_error)
    const decoy = path.join(dshDir, 'sessions', 'decoy.json');
    fs.writeFileSync(decoy, JSON.stringify({ pid: process.pid }), 'utf8');
    fs.unlinkSync(lockPath);
    fs.symlinkSync(decoy, lockPath);
    const readAfterSym = await adapter.read({ session_id: sid, include_git_stat: false });
    assert.equal(readAfterSym.state, 'running_external');
    assert.match(readAfterSym.lock_probe_error, /Refused symlink/);
    await assert.rejects(() => adapter.send({ session_id: sid, prompt: 'blocked-sym' }), /lock probe failed/);

    // Pending job_<hex> handle remains interruptible even after the real session_id arrives later
    const lateChild = makeFakeCliChild({ pid: 51099, autoExitCode: null, stdoutLines: [] });
    const lateAdapter = createDshAdapter({
      dshBin: 'dsh',
      dataDir: dshDir,
      rpcTimeoutMs: 30,
      spawnImpl: () => lateChild,
    });
    const pendingDispatch = await lateAdapter.send({ prompt: 'slow id emit', wait_sec: 0 });
    assert.equal(pendingDispatch.pending_session_id, true);
    assert.match(pendingDispatch.session_id, /^job_/);
    lateChild.stdout.write(`${JSON.stringify({ type: 'session.started', session_id: 'session-late-alias-1' })}\n`);
    await new Promise((r) => setTimeout(r, 15));
    const intLate = await lateAdapter.interrupt({ session_id: pendingDispatch.session_id });
    assert.equal(intLate.interrupted, true);
    assert.equal(intLate.session_id, 'session-late-alias-1');
    await lateAdapter.dispose();

    await adapter.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Kimi adapter reads updated_at SQLite + wire.jsonl, redacts title pre-truncation, binds --prompt=, and enforces locks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-kimi-'));
  try {
    const kimiDir = path.join(tmp, '.kimi-code');
    const sid = '33333333-3333-4333-8333-333333333333';
    fs.mkdirSync(path.join(kimiDir, 'database'), { recursive: true });
    fs.mkdirSync(path.join(kimiDir, 'locks', 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(kimiDir, 'sessions', 'proj-1', sid, 'agents', 'main'), { recursive: true });

    const synthSecret = 'sk' + '-proj-ABCDEFGHIJKLMNOPQRSTUVWX';
    const dirtyTitle = `${'x'.repeat(110)} ${synthSecret}`;
    const db = new DatabaseSync(path.join(kimiDir, 'database', 'session-index-v5.sqlite'));
    db.exec(`
      CREATE TABLE session_summary (
        id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER, archived INTEGER,
        parent_id TEXT, project_id TEXT, cwd TEXT, title TEXT, client_kind TEXT
      );
    `);
    db.prepare('INSERT INTO session_summary VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?)').run(
      sid,
      Date.now() - 1000,
      Date.now(),
      'proj-1',
      '/tmp/kimi-proj',
      dirtyTitle,
      'cli',
    );
    db.close();

    const wirePath = path.join(kimiDir, 'sessions', 'proj-1', sid, 'agents', 'main', 'wire.jsonl');
    fs.writeFileSync(
      wirePath,
      [
        JSON.stringify({ type: 'context.append_message', time: Date.now(), message: { role: 'user', content: 'ping kimi' } }),
        JSON.stringify({ type: 'context.append_message', time: Date.now(), message: { role: 'user', origin: { kind: 'injection' }, content: 'hidden injection' } }),
        JSON.stringify({ type: 'context.append_loop_event', time: Date.now(), event: { type: 'content.part', part: { type: 'text', text: 'pong\u2028kimi' } } }),
        JSON.stringify({ type: 'turn.ended', reason: 'completed' }),
      ].join('\n') + '\n',
      'utf8',
    );

    const spawns = [];
    const adapter = createKimiAdapter({
      kimiBin: 'kimi',
      dataDir: kimiDir,
      cancelTimeoutMs: 200,
      spawnImpl: (cmd, args) => {
        const c = makeFakeCliChild({
          pid: 52010 + spawns.length,
          autoExitCode: 0,
          stdoutLines: [
            JSON.stringify({ role: 'meta', type: 'system.version', version: '2.10.1' }),
            JSON.stringify({ role: 'assistant', content: 'kimi stream ok' }),
            JSON.stringify({
              role: 'meta',
              type: 'session.resume_hint',
              session_id: '44444444-4444-4444-8444-444444444444',
              content: 'To resume this session: kimi -r 44444444-4444-4444-8444-444444444444',
            }),
          ],
        });
        spawns.push({ cmd, args, child: c });
        return c;
      },
    });

    const listed = await adapter.list({ cwd: '/tmp/kimi-proj' });
    assert.equal(listed.count, 1);
    assert.doesNotMatch(listed.sessions[0].title, /sk-proj-/);

    const readRes = await adapter.read({ session_id: sid, include_git_stat: false });
    assert.equal(readRes.state, 'idle');
    assert.match(readRes.transcript, /ping kimi/);
    assert.match(readRes.transcript, /pong\u2028kimi/);
    assert.doesNotMatch(readRes.transcript, /hidden injection/);
    assert.equal(readRes.session.last_turn_reason, 'completed');

    // Leading-dash prompt uses `--prompt=<text>`, omits incompatible `--auto`/`--yolo`, and enforces argv cap (64 KiB)
    await assert.rejects(() => adapter.send({ prompt: 'a'.repeat(MAX_ARGV_PROMPT_BYTES + 1) }), /byte cap/);
    const sent = await adapter.send({ prompt: '--dangerous-flag', model: 'kimi-k2', wait_sec: 5 });
    assert.equal(sent.session_id, '44444444-4444-4444-8444-444444444444');
    assert.equal(sent.state, 'completed');
    assert.equal(sent.result, 'kimi stream ok');
    assert.ok(spawns[0].args.includes('--prompt=--dangerous-flag'));
    assert.ok(spawns[0].args.includes('--model'));
    assert.equal(spawns[0].args.includes('--auto'), false);
    assert.equal(spawns[0].args.includes('--yolo'), false);

    // External live PID lock fails closed on send and steer
    const lockPath = path.join(kimiDir, 'locks', 'sessions', `${sid}.lock`);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, clientDisplayName: 'Kimi CLI' }), 'utf8');
    await assert.rejects(() => adapter.send({ session_id: sid, prompt: 'blocked' }), /locked by external process/);
    const extSteer = await adapter.steer({ session_id: sid, prompt: 'blocked' });
    assert.equal(extSteer.ok, false);
    assert.equal(extSteer.mode, 'kimi_external_locked');

    // Symlinked and malformed Kimi lock files fail closed
    const outsideLock = path.join(tmp, 'outside.lock');
    fs.writeFileSync(outsideLock, JSON.stringify({ pid: process.pid }), 'utf8');
    fs.unlinkSync(lockPath);
    fs.symlinkSync(outsideLock, lockPath);
    const readAfterSym = await adapter.read({ session_id: sid, include_git_stat: false });
    assert.equal(readAfterSym.state, 'running_external');
    assert.match(readAfterSym.lock_probe_error, /Refused symlink/);
    await assert.rejects(() => adapter.send({ session_id: sid, prompt: 'blocked-sym' }), /lock check failed/);

    fs.unlinkSync(lockPath);
    fs.writeFileSync(lockPath, '{"pid":', 'utf8');
    const badWait = await adapter.wait({ session_id: sid, timeout_sec: 5 });
    assert.equal(badWait.state, 'lock_unverified');
    assert.match(badWait.lock_probe_error, /Unparsable/);
    fs.unlinkSync(lockPath);

    await adapter.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
