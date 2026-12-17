import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { callConversationService, createAgyDesktopAdapter, discoverAntigravityDesktop } from '../src/adapters/agy-desktop.mjs';
import { lookupConversationWorkspace, readRecentTranscriptSteps, resolveProjectIdForCwd } from '../src/adapters/agy-store.mjs';
import { createClaudeCcdtAdapter } from '../src/adapters/claude-ccdt.mjs';
import { createCodexDaemonAdapter } from '../src/adapters/codex-daemon.mjs';

test('claude ccdt adapter reads project field, isolates args with --, and parses stop json', async () => {
  const calls = [];
  let stopRunning = true;
  const adapter = createClaudeCcdtAdapter({
    defaultServer: '',
    execFileImpl: async (_bin, args) => {
      calls.push(args);
      if (args[0] === 'sessions') {
        return { stdout: JSON.stringify([{ session_id: 'sess-1', title: 'Review', state: 'running', project: '/tmp/proj' }]), stderr: '' };
      }
      if (args[0] === '-p') {
        return { stdout: JSON.stringify({ session_id: 'sess-1', state: 'running' }), stderr: '' };
      }
      if (args[0] === 'tell') return { stdout: JSON.stringify({ session_id: 'sess-1', sent: true }), stderr: '' };
      if (args[0] === 'stop') {
        return stopRunning
          ? { stdout: JSON.stringify({ session_id: 'sess-1', stopped: true }), stderr: '' }
          : { stdout: '', stderr: 'notRunning' };
      }
      if (args[0] === 'wait') {
        throw Object.assign(new Error('awaiting'), {
          code: 2,
          stdout: JSON.stringify({ session_id: 'sess-1', state: 'awaiting_approval' }),
          stderr: '',
        });
      }
      if (args[0] === 'approve' || args[0] === 'deny' || args[0] === 'answer') return { stdout: 'ok', stderr: '' };
      return { stdout: '{}', stderr: '' };
    },
  });

  const listed = await adapter.list({ cwd: '/tmp/proj' });
  assert.equal(listed.count, 1);
  assert.equal(listed.sessions[0].cwd, '/tmp/proj');
  assert.equal(listed.server, undefined);

  const sent = await adapter.send({ prompt: '--server evil', title: '-dash-title' });
  assert.equal(sent.session_id, 'sess-1');
  const sendCall = calls.find((c) => c[0] === '-p');
  assert.ok(sendCall.includes('--title=-dash-title'));
  assert.equal(sendCall[sendCall.length - 2], '--');
  assert.equal(sendCall[sendCall.length - 1], '--server evil');

  const steered = await adapter.steer({ session_id: 'sess-1', prompt: '--help' });
  assert.equal(steered.mode, 'ccdt_tell');
  assert.deepEqual(calls.find((c) => c[0] === 'tell'), ['tell', '--json', '--', 'sess-1', '--help']);

  const waited = await adapter.wait({ session_id: 'sess-1', timeout_sec: 10 });
  assert.equal(waited.state, 'awaiting_approval');
  assert.equal(waited.exit_code, 2);

  const ans = await adapter.answer({ session_id: 'sess-1', action: 'approve', mode: 'acceptEdits' });
  assert.equal(ans.ok, true);
  assert.deepEqual(calls.find((c) => c[0] === 'approve'), ['approve', '--bg', '--mode', 'acceptEdits', '--', 'sess-1']);

  await adapter.answer({ session_id: 'sess-1', action: 'deny', reason: '--server other' });
  assert.deepEqual(calls.find((c) => c[0] === 'deny'), ['deny', '--bg', '--', 'sess-1', '--server other']);

  await adapter.answer({ session_id: 'sess-1', action: 'answer', answers: ['--help', '--server=other'] });
  assert.deepEqual(calls.find((c) => c[0] === 'answer'), ['answer', '--bg', '--', 'sess-1', '--help', '--server=other']);

  const stopped = await adapter.interrupt({ session_id: 'sess-1' });
  assert.equal(stopped.interrupted, true);

  stopRunning = false;
  const idleStop = await adapter.interrupt({ session_id: 'sess-1' });
  assert.equal(idleStop.interrupted, false);
});

test('codex daemon adapter uses turn/steer when inProgress and falls back to turn/start when idle', async () => {
  const rpcCalls = [];
  let turnStatus = 'inProgress';
  const adapter = createCodexDaemonAdapter({
    rpcSessionImpl: async (_opts, fn) =>
      fn({
        request: async (method, params) => {
          rpcCalls.push({ method, params });
          if (method === 'thread/list') {
            return { data: [{ id: 'th-1', name: 'Main Agent', status: { type: 'active' }, cwd: '/tmp/p' }] };
          }
          if (method === 'thread/read') {
            return { thread: { id: 'th-1', status: { type: turnStatus === 'inProgress' ? 'active' : 'idle' } } };
          }
          if (method === 'thread/turns/list') {
            return { data: [{ id: 'turn-99', status: turnStatus, items: [{ type: 'agentMessage', text: 'working' }] }] };
          }
          if (method === 'turn/steer') return { turnId: params.expectedTurnId };
          if (method === 'turn/start') return { turn: { id: 'turn-100', status: 'inProgress' } };
          if (method === 'turn/interrupt') return {};
          return {};
        },
      }),
  });

  const listed = await adapter.list({});
  assert.equal(listed.sessions[0].id, 'th-1');

  const steered = await adapter.steer({ session_id: 'th-1', prompt: 'pivot now' });
  assert.equal(steered.mode, 'turn_steer');
  assert.equal(steered.turn_id, 'turn-99');
  assert.equal(rpcCalls.find((c) => c.method === 'turn/steer').params.expectedTurnId, 'turn-99');

  const stopped = await adapter.interrupt({ session_id: 'th-1' });
  assert.equal(stopped.interrupted, true);

  turnStatus = 'completed';
  const idleSteer = await adapter.steer({ session_id: 'th-1', prompt: 'next step' });
  assert.equal(idleSteer.mode, 'turn_start_idle');
  assert.equal(idleSteer.turn_id, 'turn-100');
});

test('codex daemon refuses turn/start on active thread without turn_id and waits for expected_turn_id', async () => {
  let polls = 0;
  const adapter = createCodexDaemonAdapter({
    pollIntervalMs: 10,
    rpcSessionImpl: async (_opts, fn) =>
      fn({
        request: async (method) => {
          if (method === 'thread/read') return { thread: { id: 'th-2', status: { type: 'active' } } };
          if (method === 'thread/turns/list') {
            polls += 1;
            if (polls === 1) return { data: [] };
            if (polls === 2) return { data: [{ id: 'turn-old', status: 'completed', items: [] }] };
            return {
              data: [
                { id: 'turn-new', status: 'completed', items: [{ type: 'agentMessage', text: 'fresh' }] },
                { id: 'turn-old', status: 'completed', items: [] },
              ],
            };
          }
          if (method === 'turn/start') throw new Error('must not call turn/start');
          return {};
        },
      }),
  });

  await assert.rejects(() => adapter.steer({ session_id: 'th-2', prompt: 'steer' }), /refusing to start a concurrent turn/);
  const waited = await adapter.wait({ session_id: 'th-2', timeout_sec: 5, expected_turn_id: 'turn-new' });
  assert.equal(waited.state, 'completed');
  assert.ok(polls >= 3, 'Expected wait to keep polling until expected_turn_id appeared');
});

test('agy-store resolves projectId via read-only sqlite and blocks symlinked transcript escape', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-agy-'));
  try {
    const wsDir = path.join(tmp, 'repo-a');
    fs.mkdirSync(wsDir, { recursive: true });
    const projUuid = '11111111-2222-4333-8444-555555555555';
    const db = new DatabaseSync(path.join(tmp, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT,
        project_id TEXT,
        parent_conversation_id TEXT,
        workspace_uris TEXT,
        last_modified_time TEXT
      );
    `);
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(
      'conv-good',
      projUuid,
      '',
      JSON.stringify([pathToFileURL(wsDir).href]),
      '2026-12-17T00:00:00Z',
    );
    db.close();

    assert.equal(resolveProjectIdForCwd(wsDir, tmp), projUuid);
    assert.equal(fs.realpathSync(lookupConversationWorkspace('conv-good', tmp)), fs.realpathSync(wsDir));

    const logDir = path.join(tmp, 'brain', 'conv-good', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER', content: 'hello' }) +
        '\n' +
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', content: 'done' }) +
        '\n',
      'utf8',
    );
    const tr = readRecentTranscriptSteps(tmp, 'conv-good', { lastN: 5 });
    assert.equal(tr.exists, true);
    assert.equal(tr.steps.length, 2);
    assert.equal(tr.steps[1].content, 'done');

    // Symlink escape attempt outside brain/ must be rejected
    const outsideFile = path.join(tmp, 'secret.txt');
    fs.writeFileSync(outsideFile, '{"type":"USER_INPUT","content":"leaked"}\n', 'utf8');
    const escDir = path.join(tmp, 'brain', 'conv-esc', '.system_generated', 'logs');
    fs.mkdirSync(escDir, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(escDir, 'transcript.jsonl'));
    assert.equal(readRecentTranscriptSteps(tmp, 'conv-esc').exists, false);

    // Symlinked daemon hub json must be ignored
    const daemonDir = path.join(tmp, 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    const fakeHub = path.join(tmp, 'fake-hub.json');
    fs.writeFileSync(fakeHub, JSON.stringify({ pid: process.pid, httpPort: 41234, csrfToken: 'tok' }), 'utf8');
    fs.symlinkSync(fakeHub, path.join(daemonDir, 'hub_1.json'));
    assert.equal(discoverAntigravityDesktop({ appDataDir: tmp, pidAlive: () => true, env: {} }), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agy desktop enforces post-dispose spawn block, steer exit-wait, cancelled wait state, and pre-truncation CSRF redaction', async () => {
  const csrf = 'SUPER_SECRET_CSRF_TOKEN_987654321';
  const errServer = http.createServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end(`${'x'.repeat(188)}${csrf}tail`);
  });
  await new Promise((r) => errServer.listen(0, '127.0.0.1', r));
  try {
    const { port } = errServer.address();
    await assert.rejects(
      () => callConversationService({ hostname: '127.0.0.1', port, csrfToken: csrf }, 'GetConversation', {}),
      (err) => {
        assert.doesNotMatch(err.message, /SUPER_SECRET/);
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );
  } finally {
    errServer.close();
  }

  const spawned = [];
  let allowExit = true;
  const makeChild = (pid) => {
    const child = Object.assign(new EventEmitter(), {
      pid,
      killed: false,
      exitCode: null,
      signalCode: null,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill(sig) {
        this.killed = true;
        this.lastSig = sig;
        if (allowExit) {
          setTimeout(() => {
            this.signalCode = sig;
            this.emit('exit', null, sig);
          }, 25);
        }
      },
    });
    spawned.push(child);
    return child;
  };

  const adapter = createAgyDesktopAdapter({
    cancelTimeoutMs: 120,
    pollIntervalMs: 10,
    discoverImpl: () => ({ hostname: '127.0.0.1', port: 44444, csrfToken: 'tok-secret' }),
    spawnImpl: () => makeChild(1000 + spawned.length),
    rpcImpl: async (_srv, method, body) => {
      if (method === 'GetConversation') {
        return {
          conversation: {
            id: body.conversationId,
            state: { runState: body.conversationId === 'conv-busy' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' },
          },
        };
      }
      return { conversations: [] };
    },
  });

  const busySteer = await adapter.steer({ session_id: 'conv-busy', prompt: 'stop and change' });
  assert.equal(busySteer.ok, false);
  assert.equal(busySteer.mode, 'desktop_running_no_midturn_steer');

  await adapter.send({ session_id: 'conv-idle', prompt: 'run 1' });
  assert.equal(spawned.length, 1);

  // Steer waits for old child exit before spawning replacement
  const steered = await adapter.steer({ session_id: 'conv-idle', prompt: 'run 2' });
  assert.equal(steered.mode, 'cli_cancel_and_resume');
  assert.equal(spawned.length, 2);
  assert.equal(spawned[0].signalCode, 'SIGTERM');

  // Interrupt + wait preserves cancelled state
  await adapter.interrupt({ session_id: 'conv-idle' });
  await new Promise((r) => setTimeout(r, 40));
  const waited = await adapter.wait({ session_id: 'conv-idle', timeout_sec: 5 });
  assert.equal(waited.state, 'cancelled');

  // Stuck child refusal on steer
  allowExit = false;
  await adapter.send({ session_id: 'conv-stuck', prompt: 'stuck run' });
  await assert.rejects(() => adapter.steer({ session_id: 'conv-stuck', prompt: 'replace' }), /refusing concurrent resume/);

  // Post-dispose refuses to spawn new processes
  adapter.dispose();
  assert.equal(spawned[2].lastSig, 'SIGTERM');
  await assert.rejects(() => adapter.send({ session_id: 'conv-idle', prompt: 'late' }), /shutting down/);
});
