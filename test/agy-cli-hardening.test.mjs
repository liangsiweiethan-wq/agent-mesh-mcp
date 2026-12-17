import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createAgyDesktopAdapter } from '../src/adapters/agy-desktop.mjs';
import { matchesCwdFilter } from '../src/adapters/agy-store.mjs';
import { createAgentMeshServer } from '../src/server.mjs';

function seedDb(dir, rows) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, status TEXT, project_id TEXT, parent_conversation_id TEXT, not_fully_idle INTEGER);`);
  const stmt = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const r of rows) {
    stmt.run(r.id, r.title ?? '', r.preview ?? '', r.step_count ?? 1, r.last_modified_time ?? '2026-12-17 10:00:00+00:00', JSON.stringify(r.workspaces ? r.workspaces.map((w) => pathToFileURL(w).href) : []), r.status ?? 'CASCADE_RUN_STATUS_IDLE', r.project_id ?? 'default-cli-project', r.parent_conversation_id ?? '', r.not_fully_idle ?? 0);
  }
  db.close();
}

function makeChild(pid, { exitDelayMs = 15, killErr = null, failAsync = null } = {}) {
  const child = Object.assign(new EventEmitter(), {
    pid: failAsync ? undefined : pid, exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill(sig) {
      if (killErr) throw killErr;
      setTimeout(() => { this.signalCode = sig; this.emit('exit', null, sig); }, exitDelayMs);
    },
  });
  if (failAsync) process.nextTick(() => child.emit('error', failAsync));
  return child;
}

test('P1-1: CLI live query failures fail closed on send/steer/wait and mark read as status_uncertain', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-p1-1-'));
  try {
    const cliDir = path.join(tmp, 'cli');
    seedDb(cliDir, [
      { id: 'cli-idle-cache', title: 'Cached Idle', status: 'CASCADE_RUN_STATUS_IDLE' },
      { id: 'cli-run-cache', title: 'Cached Running', status: 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle: 1 },
    ]);
    const srv1 = { hostname: '127.0.0.1', port: 53001, csrfToken: 't1' };
    const srv2 = { hostname: '127.0.0.1', port: 53002, csrfToken: 't2' };
    let mode = 'both-timeout';
    let spawnedCount = 0;

    const adapter = createAgyDesktopAdapter({
      appDataDir: path.join(tmp, 'desktop-empty'),
      cliDataDir: cliDir,
      pollIntervalMs: 1500,
      discoverImpl: () => null,
      discoverCliImpl: () => [srv1, srv2],
      spawnImpl: () => makeChild(6000 + ++spawnedCount),
      rpcImpl: async (srv, method, body) => {
        if (method === 'GetConversation') {
          if (mode === 'both-timeout') {
            throw Object.assign(new Error('ConversationService.GetConversation timed out (1000ms)'), { isTimeout: true });
          }
          if (mode === 'one-timeout-one-idle') {
            if (srv.port === 53001) throw Object.assign(new Error('timed out'), { isTimeout: true });
            return { conversation: { id: body.conversationId, state: { runState: 'RUN_STATE_IDLE' } } };
          }
        }
        throw new Error('unexpected');
      },
    });

    const readRes = await adapter.read({ session_id: 'cli-idle-cache', include_git_stat: false });
    assert.equal(readRes.status_uncertain, true);
    assert.equal(readRes.status_warnings.length, 2);
    await assert.rejects(() => adapter.send({ session_id: 'cli-idle-cache', prompt: 'go' }), /refusing concurrent resume/);
    await assert.rejects(() => adapter.steer({ session_id: 'cli-idle-cache', prompt: 'go' }), /refusing concurrent resume/);

    // Fake-clock verify wait() under both-timeout NEVER returns completed and respects 5s ceiling
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const t0 = Date.now();
    let settled = false;
    const waitP = adapter.wait({ session_id: 'cli-idle-cache', timeout_sec: 5 }).finally(() => { settled = true; });
    for (let i = 0; i < 20 && !settled; i += 1) {
      await Promise.resolve();
      await Promise.resolve();
      if (!settled) t.mock.timers.tick(500);
    }
    const waited = await waitP;
    assert.equal(waited.state, 'running_timeout');
    assert.equal(waited.status_uncertain, true);
    assert.ok(Date.now() - t0 <= 5500, `Expected bounded wait, got ${Date.now() - t0}ms`);
    t.mock.timers.reset();

    mode = 'one-timeout-one-idle';
    await assert.rejects(() => adapter.send({ session_id: 'cli-run-cache', prompt: 'go' }), /RUN_STATE_RUNNING|refusing concurrent resume/);
    await assert.rejects(() => adapter.send({ session_id: 'cli-idle-cache', prompt: 'go' }), /refusing concurrent resume/);
    assert.equal(spawnedCount, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-2: dual-source same-ID enforces running protection, rejects ambiguous writes, and verifies returned ID strictly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-p1-2-'));
  try {
    const desktopDir = path.join(tmp, 'desktop');
    const cliDir = path.join(tmp, 'cli');
    seedDb(desktopDir, [{ id: 'shared-1', title: 'Desk Copy', status: 'CASCADE_RUN_STATUS_IDLE' }]);
    seedDb(cliDir, [{ id: 'shared-1', title: 'CLI Copy', status: 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle: 1 }]);

    let cliRunState = 'RUN_STATE_RUNNING';
    let desktopReplyMode = 'normal';
    const adapter = createAgyDesktopAdapter({
      appDataDir: desktopDir,
      cliDataDir: cliDir,
      discoverImpl: () => ({ hostname: '127.0.0.1', port: 51001, csrfToken: 'd' }),
      discoverCliImpl: () => [{ hostname: '127.0.0.1', port: 52001, csrfToken: 'c' }],
      rpcImpl: async (srv, method, body) => {
        if (method === 'ListConversations') {
          return srv.port === 51001
            ? { conversations: [{ id: 'shared-1', state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T10:00:00Z' } }] }
            : { conversations: [{ id: 'shared-1', state: { runState: cliRunState, updateTime: '2026-12-17T10:05:00Z' } }] };
        }
        if (method === 'GetConversation') {
          if (srv.port === 51001) {
            if (desktopReplyMode === 'empty') return {};
            if (desktopReplyMode === 'mismatch') return { conversation: { id: 'wrong-id', state: { runState: 'RUN_STATE_IDLE' } } };
            return { conversation: { id: body.conversationId, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T10:00:00Z' } } };
          }
          if (body.conversationId === 'shared-1') {
            return { conversation: { id: 'shared-1', state: { runState: cliRunState, updateTime: '2026-12-17T10:05:00Z' } } };
          }
          throw Object.assign(new Error('HTTP 404 not_found'), { httpStatus: 404, rpcCode: 'not_found' });
        }
        return {};
      },
    });

    const listed = await adapter.list({ limit: 10 });
    assert.equal(listed.sessions[0].status, 'RUN_STATE_RUNNING');
    assert.deepEqual(listed.sessions[0].matched_sources.sort(), ['cli', 'desktop']);
    await assert.rejects(() => adapter.send({ session_id: 'shared-1', prompt: 'hi' }), /RUN_STATE_RUNNING/);
    const steered = await adapter.steer({ session_id: 'shared-1', prompt: 'hi' });
    assert.equal(steered.ok, false);
    assert.equal(steered.source, 'cli');

    cliRunState = 'RUN_STATE_IDLE';
    await assert.rejects(() => adapter.send({ session_id: 'shared-1', prompt: 'hi' }), /exists in both Antigravity Desktop and CLI/);
    await assert.rejects(() => adapter.steer({ session_id: 'shared-1', prompt: 'hi' }), /exists in both Antigravity Desktop and CLI/);

    desktopReplyMode = 'empty';
    const readEmpty = await adapter.read({ session_id: 'shared-1', include_git_stat: false });
    assert.equal(readEmpty.source, 'cli');
    desktopReplyMode = 'mismatch';
    await assert.rejects(() => adapter.read({ session_id: 'only-desk-bad', include_git_stat: false }), /mismatched conversation id/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-3 & P1-4: interrupt aborts in-flight steer without respawn, surfaces EPERM, and scrubs SQLite preview before truncation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-p1-34-'));
  try {
    const cliDir = path.join(tmp, 'cli');
    const secretVal = 'SuperSecretPassValue9876543210';
    const preview = `${'a'.repeat(40)}{"password":"${secretVal}"}`;
    assert.ok(preview.indexOf(secretVal) + secretVal.length > 75 && preview.length > 80);
    seedDb(cliDir, [{ id: 'cli-secret', title: '', preview, status: 'CASCADE_RUN_STATUS_IDLE' }]);

    const spawned = [];
    let killErr = null;
    const adapter = createAgyDesktopAdapter({
      appDataDir: path.join(tmp, 'desktop-empty'),
      cliDataDir: cliDir,
      cancelTimeoutMs: 200,
      discoverImpl: () => null,
      discoverCliImpl: () => [],
      spawnImpl: () => {
        const c = makeChild(7000 + spawned.length, { exitDelayMs: 50, killErr });
        spawned.push(c);
        return c;
      },
    });
    const server = createAgentMeshServer({ caller: 'claude', defaultConfigPath: '', adapters: { claude: {}, codex: {}, agy: adapter } });

    const listOut = await server.handleToolCall('agent_list', { target: 'agy' });
    assert.doesNotMatch(JSON.stringify(listOut), new RegExp(secretVal));
    assert.match(listOut.sessions[0].title, /\[REDACTED\]/);

    await server.handleToolCall('agent_send', { target: 'agy', session_id: 'cli-secret', prompt: 'turn 1' });
    assert.equal(spawned.length, 1);

    const steerPromise = server.handleToolCall('agent_steer', { target: 'agy', session_id: 'cli-secret', prompt: 'turn 2' });
    await new Promise((r) => setTimeout(r, 10));
    const intRes = await server.handleToolCall('agent_interrupt', { target: 'agy', session_id: 'cli-secret' });
    assert.equal(intRes.interrupted, true);
    await assert.rejects(() => steerPromise, /Steer aborted because conversation cli-secret was interrupted/);
    assert.equal(spawned.length, 1);

    killErr = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    await adapter.send({ session_id: 'cli-secret', prompt: 'turn 3' });
    await assert.rejects(() => adapter.interrupt({ session_id: 'cli-secret' }), /Failed to interrupt.*operation not permitted/);
    killErr = null;
    await adapter.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P2-3, P2-4 & P2-5: multi-workspace cwd match, root /, pagination, empty offline CLI, partial errors, and late Desktop', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-p2-345-'));
  try {
    assert.equal(matchesCwdFilter(path.join(os.tmpdir(), 'repo-root-check'), '/'), true);
    const desktopDir = path.join(tmp, 'desktop');
    const cliDir = path.join(tmp, 'cli');
    const parentWs = path.join(tmp, 'parent');
    const ws1 = path.join(parentWs, 'ws1');
    const ws2 = path.join(parentWs, 'ws2');
    const wsEmpty = path.join(tmp, 'no-match');
    fs.mkdirSync(ws1, { recursive: true });
    fs.mkdirSync(ws2, { recursive: true });
    fs.mkdirSync(wsEmpty, { recursive: true });

    const pid = '11111111-2222-4333-8444-555555555555';
    seedDb(desktopDir, [
      { id: 'd-parent', title: 'Parent', workspaces: [parentWs], project_id: pid },
      { id: 'd-1', title: 'D1', workspaces: [ws1], project_id: pid },
      { id: 'd-2', title: 'D2', workspaces: [ws1], project_id: pid },
      { id: 'd-4', title: 'D4 Match', workspaces: [ws2], project_id: pid },
    ]);
    seedDb(cliDir, [{ id: 'cli-multi', title: 'Multi WS', workspaces: [ws1, ws2], status: 'CASCADE_RUN_STATUS_IDLE' }]);

    let desktopFails = false;
    let desktopOnlineAfter = 0;
    let desktopDiscoverCalls = 0;
    const adapter = createAgyDesktopAdapter({
      appDataDir: desktopDir,
      cliDataDir: cliDir,
      discoverImpl: () => (++desktopDiscoverCalls > desktopOnlineAfter ? { hostname: '127.0.0.1', port: 51100, csrfToken: 'd' } : null),
      discoverCliImpl: () => [{ hostname: '127.0.0.1', port: 52100, csrfToken: 'c' }],
      rpcImpl: async (srv, method, body) => {
        if (method === 'ListConversations' && srv.port === 51100) {
          if (desktopFails) throw new Error('Desktop RPC 500');
          if (!body.pageToken) {
            return {
              conversations: [
                { id: 'd-parent', state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T10:04:00Z' } },
                { id: 'd-1', state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T10:03:00Z' } },
              ],
              nextPageToken: 'page-2',
            };
          }
          return {
            conversations: [
              { id: 'd-2', state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T10:02:00Z' } },
              { id: 'd-4', state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T10:01:00Z' } },
            ],
          };
        }
        if (method === 'ListConversations' && srv.port === 52100) {
          return { conversations: [{ id: 'cli-multi', annotations: { title: 'Multi WS' }, state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-17T10:05:00Z' } }] };
        }
        if (method === 'GetConversation' && srv.port === 51100 && body.conversationId === 'late-desk') {
          return { conversation: { id: 'late-desk', annotations: { title: 'Late Online' }, state: { runState: 'RUN_STATE_IDLE' } } };
        }
        throw Object.assign(new Error('not_found'), { httpStatus: 404, rpcCode: 'not_found' });
      },
    });

    const ws2List = await adapter.list({ cwd: ws2, limit: 2 });
    assert.equal(ws2List.count, 2);
    assert.equal(ws2List.sessions[0].id, 'cli-multi');
    assert.equal(ws2List.sessions[0].status, 'RUN_STATE_RUNNING');
    assert.equal(fs.realpathSync(ws2List.sessions[0].cwd), fs.realpathSync(ws2));
    assert.equal(ws2List.sessions[1].id, 'd-4');

    desktopFails = true;
    const partial = await adapter.list({ cwd: ws2, limit: 5 });
    assert.equal(partial.count, 1);
    assert.equal(partial.partial_errors[0].source, 'desktop');

    desktopFails = false;
    desktopDiscoverCalls = 0;
    desktopOnlineAfter = 1;
    const lateRead = await adapter.read({ session_id: 'late-desk', include_git_stat: false });
    assert.equal(lateRead.source, 'desktop');
    assert.equal(lateRead.title, 'Late Online');

    const offlineOnly = createAgyDesktopAdapter({
      appDataDir: path.join(tmp, 'no-desk'),
      cliDataDir: cliDir,
      discoverImpl: () => null,
      discoverCliImpl: () => [],
    });
    const emptyRes = await offlineOnly.list({ cwd: wsEmpty, limit: 5 });
    assert.equal(emptyRes.count, 0);
    assert.deepEqual(emptyRes.sources, ['cli']);

    const allFail = createAgyDesktopAdapter({
      appDataDir: path.join(tmp, 'no-desk'),
      cliDataDir: path.join(tmp, 'no-cli-db'),
      discoverImpl: () => null,
      discoverCliImpl: () => [{ hostname: '127.0.0.1', port: 52999, csrfToken: 'c' }],
      rpcImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    await assert.rejects(() => allFail.list({}), /Failed to list Antigravity sessions/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P2-6, P2-7 & P2-8: wait snapshot consistency, exited job cleanup, async ENOENT idempotency, and steer cwd/model', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-p2-678-'));
  try {
    const cliDir = path.join(tmp, 'cli');
    const customCwd = path.join(tmp, 'custom-ws');
    fs.mkdirSync(customCwd, { recursive: true });
    seedDb(cliDir, [{ id: 'cli-job', title: 'Job Test', workspaces: [customCwd], status: 'CASCADE_RUN_STATUS_IDLE' }]);

    let rpcSeq = 0;
    const seenTimeouts = [];
    let liveState = 'RUN_STATE_IDLE';
    const spawnCalls = [];
    let nextSpawnFailsEnoent = true;

    const adapter = createAgyDesktopAdapter({
      appDataDir: path.join(tmp, 'no-desk'),
      cliDataDir: cliDir,
      pollIntervalMs: 10,
      cancelTimeoutMs: 100,
      discoverImpl: () => null,
      discoverCliImpl: () => [{ hostname: '127.0.0.1', port: 52200, csrfToken: 'c' }],
      spawnImpl: (bin, args, opts) => {
        spawnCalls.push({ bin, args: [...args], cwd: opts.cwd });
        if (nextSpawnFailsEnoent) {
          nextSpawnFailsEnoent = false;
          return makeChild(0, { failAsync: Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' }) });
        }
        return makeChild(8000 + spawnCalls.length, { exitDelayMs: 10 });
      },
      rpcImpl: async (_srv, method, body, opts) => {
        if (method === 'GetConversation' && body.conversationId === 'cli-job') {
          rpcSeq += 1;
          if (opts?.timeoutMs !== undefined) seenTimeouts.push(opts.timeoutMs);
          if (liveState === 'FLIP_AFTER_IDLE') {
            liveState = 'RUN_STATE_RUNNING';
            return { conversation: { id: 'cli-job', state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T10:10:00Z' } } };
          }
          if (liveState === 'EXT_TURN_SEQ') {
            liveState = 'RUN_STATE_IDLE';
            return { conversation: { id: 'cli-job', state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-17T10:15:00Z' } } };
          }
          return { conversation: { id: 'cli-job', state: { runState: liveState, updateTime: '2026-12-17T10:10:00Z' } } };
        }
        throw Object.assign(new Error('not_found'), { httpStatus: 404, rpcCode: 'not_found' });
      },
    });

    const server = createAgentMeshServer({ caller: 'claude', defaultConfigPath: '', adapters: { claude: {}, codex: {}, agy: adapter } });

    await assert.rejects(
      () => server.handleToolCall('agent_send', { target: 'agy', session_id: 'cli-job', prompt: 'run 1', cwd: customCwd, model: 'gemini-pro', idempotency_key: 'k-enoent' }),
      /ENOENT/,
    );
    const retryOk = await server.handleToolCall('agent_send', { target: 'agy', session_id: 'cli-job', prompt: 'run 1', cwd: customCwd, model: 'gemini-pro', idempotency_key: 'k-enoent' });
    assert.equal(retryOk.state, 'running');
    assert.equal(retryOk.deduplicated, undefined);

    const steered = await adapter.steer({ session_id: 'cli-job', prompt: 'run 2' });
    assert.equal(steered.mode, 'cli_cancel_and_resume');
    const lastSpawn = spawnCalls[spawnCalls.length - 1];
    assert.equal(fs.realpathSync(lastSpawn.cwd), fs.realpathSync(customCwd));
    assert.ok(lastSpawn.args.includes('--model') && lastSpawn.args.includes('gemini-pro'));

    await adapter.interrupt({ session_id: 'cli-job' });
    await new Promise((r) => setTimeout(r, 30));
    liveState = 'EXT_TURN_SEQ';
    const afterExternal = await adapter.wait({ session_id: 'cli-job', timeout_sec: 5 });
    assert.equal(afterExternal.state, 'completed');

    rpcSeq = 0;
    liveState = 'FLIP_AFTER_IDLE';
    const consistent = await adapter.wait({ session_id: 'cli-job', timeout_sec: 5 });
    assert.equal(consistent.state, 'completed');
    assert.equal(consistent.status, 'RUN_STATE_IDLE');
    assert.equal(rpcSeq, 1);
    assert.ok(seenTimeouts.some((t) => t > 0 && t <= 5000));
    await adapter.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
