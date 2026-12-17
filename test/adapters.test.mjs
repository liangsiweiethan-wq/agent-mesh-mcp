import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createAgyDesktopAdapter, discoverAntigravityDesktop } from '../src/adapters/agy-desktop.mjs';
import { lookupConversationWorkspace, readRecentTranscriptSteps, resolveProjectIdForCwd } from '../src/adapters/agy-store.mjs';
import { createClaudeCcdtAdapter } from '../src/adapters/claude-ccdt.mjs';
import { createCodexDaemonAdapter } from '../src/adapters/codex-daemon.mjs';

test('claude ccdt adapter omits --server when empty and handles all 7 operations', async () => {
  const calls = [];
  const adapter = createClaudeCcdtAdapter({
    defaultServer: '',
    execFileImpl: async (_bin, args) => {
      calls.push(args);
      if (args[0] === 'sessions') {
        return { stdout: JSON.stringify([{ id: 'sess-1', title: 'Review', state: 'running', cwd: '/tmp/proj' }]), stderr: '' };
      }
      if (args[0] === '-p') {
        return { stdout: JSON.stringify({ session_id: 'sess-1', state: 'running' }), stderr: '' };
      }
      if (args[0] === 'tell') return { stdout: 'injected', stderr: '' };
      if (args[0] === 'stop') return { stdout: 'stopped', stderr: '' };
      if (args[0] === 'wait') {
        throw Object.assign(new Error('awaiting'), {
          code: 2,
          stdout: JSON.stringify({ session_id: 'sess-1', state: 'awaiting_approval' }),
          stderr: '',
        });
      }
      if (args[0] === 'approve') return { stdout: 'approved', stderr: '' };
      return { stdout: '{}', stderr: '' };
    },
  });

  const listed = await adapter.list({});
  assert.equal(listed.count, 1);
  assert.equal(listed.server, undefined);
  assert.equal(calls[0][0], 'sessions');

  const sent = await adapter.send({ prompt: 'check diff' });
  assert.equal(sent.session_id, 'sess-1');

  const steered = await adapter.steer({ session_id: 'sess-1', prompt: 'focus on auth' });
  assert.equal(steered.mode, 'ccdt_tell');

  const waited = await adapter.wait({ session_id: 'sess-1', timeout_sec: 10 });
  assert.equal(waited.state, 'awaiting_approval');
  assert.equal(waited.exit_code, 2);

  const ans = await adapter.answer({ session_id: 'sess-1', action: 'approve', mode: 'acceptEdits' });
  assert.equal(ans.ok, true);

  const stopped = await adapter.interrupt({ session_id: 'sess-1' });
  assert.equal(stopped.interrupted, true);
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

test('agy desktop adapter reports UI mid-turn boundary and disposes tracked CLI children', async () => {
  const killedSignals = [];
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 99999,
    killed: false,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill(sig) {
      killedSignals.push(sig);
      this.killed = true;
    },
  });

  const adapter = createAgyDesktopAdapter({
    discoverImpl: () => ({ hostname: '127.0.0.1', port: 44444, csrfToken: 'tok-secret' }),
    spawnImpl: () => fakeChild,
    rpcImpl: async (_srv, method, body) => {
      if (method === 'GetConversation') {
        return {
          conversation: {
            id: body.conversationId,
            state: { runState: body.conversationId === 'conv-idle' ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' },
          },
        };
      }
      if (method === 'CreateConversation') {
        return { conversation: { id: 'conv-new', state: { runState: 'RUN_STATE_RUNNING' } } };
      }
      return { conversations: [] };
    },
  });

  const steered = await adapter.steer({ session_id: 'conv-busy', prompt: 'stop and change' });
  assert.equal(steered.ok, false);
  assert.equal(steered.mode, 'desktop_running_no_midturn_steer');

  const resumed = await adapter.send({ session_id: 'conv-idle', prompt: 'follow up' });
  assert.equal(resumed.mode, 'headed_cli_resume');
  adapter.dispose();
  assert.deepEqual(killedSignals, ['SIGTERM']);
});
