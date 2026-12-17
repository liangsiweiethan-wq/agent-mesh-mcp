import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { isNotFoundRpcError } from '../src/adapters/agy-client.mjs';
import { createAgyDesktopAdapter } from '../src/adapters/agy-desktop.mjs';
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

function makeChild(pid, { exitDelayMs = 20, killErr = null } = {}) {
  return Object.assign(new EventEmitter(), {
    pid, exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill(sig) {
      if (killErr) throw killErr;
      setTimeout(() => { this.signalCode = sig; this.emit('exit', null, sig); }, exitDelayMs);
    },
  });
}

test('R2 P1-1: structured RPC errors beat message regex, cross-source CLI timeout blocks Desktop resume, and missing runState fails closed', async (t) => {
  assert.equal(isNotFoundRpcError(Object.assign(new Error('storage backend not found'), { httpStatus: 500, rpcCode: 'internal' })), false);
  assert.equal(isNotFoundRpcError(Object.assign(new Error('storage backend not found'), { httpStatus: 500 })), false);
  assert.equal(isNotFoundRpcError(new Error('storage backend not found')), false);
  assert.equal(isNotFoundRpcError(Object.assign(new Error('missing'), { httpStatus: 404, rpcCode: 'not_found' })), true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-r2-p11-'));
  try {
    const desktopDir = path.join(tmp, 'desktop');
    const cliDir = path.join(tmp, 'cli');
    seedDb(cliDir, [{ id: 'cli-err', title: 'Running', status: 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle: 1 }]);

    let mode = 'http500';
    let spawned = 0;
    const adapter = createAgyDesktopAdapter({
      appDataDir: desktopDir,
      cliDataDir: cliDir,
      pollIntervalMs: 1500,
      discoverImpl: () => (mode === 'cross-source' || mode === 'unknown-state' ? { hostname: '127.0.0.1', port: 51010, csrfToken: 'd' } : null),
      discoverCliImpl: () => (mode === 'unknown-state' ? [] : [{ hostname: '127.0.0.1', port: 52010, csrfToken: 'c' }]),
      spawnImpl: () => makeChild(9000 + ++spawned),
      rpcImpl: async (srv, method, body) => {
        if (method !== 'GetConversation') return {};
        if (mode === 'http500') {
          throw Object.assign(new Error('ConversationService.GetConversation HTTP 500: storage backend not found'), { httpStatus: 500, rpcCode: 'internal' });
        }
        if (mode === 'cross-source') {
          if (srv.port === 52010) throw Object.assign(new Error('timed out'), { isTimeout: true });
          return { conversation: { id: body.conversationId, state: { runState: 'RUN_STATE_IDLE' } } };
        }
        return { conversation: { id: body.conversationId, state: {} } };
      },
    });

    // Path 1: HTTP 500 internal error mentioning "not found" must NOT treat running SQLite session as idle
    await assert.rejects(() => adapter.send({ session_id: 'cli-err', prompt: 'go' }), /RUN_STATE_RUNNING|refusing concurrent resume/);

    // Path 2: Desktop IDLE + CLI timeout with no local CLI summary row must fail closed
    mode = 'cross-source';
    await assert.rejects(() => adapter.send({ session_id: 'no-cli-row', prompt: 'go' }), /refusing concurrent resume/);

    // Path 3: Missing runState must NOT complete wait or permit send
    mode = 'unknown-state';
    const r = await adapter.read({ session_id: 'missing-state', include_git_stat: false });
    assert.equal(r.status, 'UNKNOWN');
    assert.equal(r.status_uncertain, true);
    await assert.rejects(() => adapter.send({ session_id: 'missing-state', prompt: 'go' }), /refusing concurrent resume/);

    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    let done = false;
    const wp = adapter.wait({ session_id: 'missing-state', timeout_sec: 5 }).finally(() => { done = true; });
    for (let i = 0; i < 15 && !done; i += 1) {
      await Promise.resolve();
      await Promise.resolve();
      if (!done) t.mock.timers.tick(500);
    }
    const waited = await wp;
    assert.equal(waited.state, 'running_timeout');
    assert.equal(waited.status, 'UNKNOWN');
    assert.equal(waited.status_uncertain, true);
    assert.equal(spawned, 0);
    t.mock.timers.reset();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R2 P1-2 & P1-3: managed steer re-validates dual-source state and interrupt aborts queued second steer', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-r2-p123-'));
  try {
    const desktopDir = path.join(tmp, 'desktop');
    const cliDir = path.join(tmp, 'cli');
    seedDb(cliDir, [
      { id: 'cli-dual', title: 'CLI', status: 'CASCADE_RUN_STATUS_IDLE' },
      { id: 'cli-queue', title: 'Queue', status: 'CASCADE_RUN_STATUS_IDLE' },
    ]);

    let desktopHasDual = false;
    let desktopDualState = 'RUN_STATE_RUNNING';
    let getConvCalls = 0;
    const spawned = [];

    const adapter = createAgyDesktopAdapter({
      appDataDir: desktopDir,
      cliDataDir: cliDir,
      cancelTimeoutMs: 200,
      discoverImpl: () => (desktopHasDual ? { hostname: '127.0.0.1', port: 51020, csrfToken: 'd' } : null),
      discoverCliImpl: () => [{ hostname: '127.0.0.1', port: 52020, csrfToken: 'c' }],
      spawnImpl: () => {
        const c = makeChild(9100 + spawned.length, { exitDelayMs: 60 });
        spawned.push(c);
        return c;
      },
      rpcImpl: async (srv, method, body) => {
        if (method !== 'GetConversation') return {};
        getConvCalls += 1;
        if (srv.port === 51020) {
          if (desktopHasDual && body.conversationId === 'cli-dual') {
            return { conversation: { id: 'cli-dual', state: { runState: desktopDualState } } };
          }
          throw Object.assign(new Error('not found'), { httpStatus: 404, rpcCode: 'not_found' });
        }
        return { conversation: { id: body.conversationId, state: { runState: 'RUN_STATE_IDLE' } } };
      },
    });

    // R2 P1-2: start managed CLI job, then Desktop appears with same ID running -> steer must re-query and block
    await adapter.send({ session_id: 'cli-dual', prompt: 'turn 1' });
    assert.equal(spawned.length, 1);
    desktopHasDual = true;
    const callsBeforeSteer = getConvCalls;
    const blocked = await adapter.steer({ session_id: 'cli-dual', prompt: 'turn 2' });
    assert.ok(getConvCalls > callsBeforeSteer, 'steer must re-query live state after stopping previous child');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.source, 'desktop');
    assert.equal(spawned.length, 1);

    // Even if Desktop turns IDLE, dual-source ambiguity refuses steer
    desktopDualState = 'RUN_STATE_IDLE';
    await assert.rejects(() => adapter.steer({ session_id: 'cli-dual', prompt: 'turn 3' }), /exists in both Antigravity Desktop and CLI/);
    assert.equal(spawned.length, 1);

    // R2 P1-3: queued second steer submitted BEFORE interrupt must ALSO abort after interrupt
    desktopHasDual = false;
    const server = createAgentMeshServer({ caller: 'claude', defaultConfigPath: '', adapters: { claude: {}, codex: {}, agy: adapter } });
    await server.handleToolCall('agent_send', { target: 'agy', session_id: 'cli-queue', prompt: 'initial' });
    const countAfterInit = spawned.length;

    const steer1 = server.handleToolCall('agent_steer', { target: 'agy', session_id: 'cli-queue', prompt: 'steer 1' });
    const steer2 = server.handleToolCall('agent_steer', { target: 'agy', session_id: 'cli-queue', prompt: 'steer 2' });
    await new Promise((r) => setTimeout(r, 15));
    const intr = await server.handleToolCall('agent_interrupt', { target: 'agy', session_id: 'cli-queue' });
    assert.equal(intr.interrupted, true);

    await assert.rejects(() => steer1, /Steer aborted/);
    await assert.rejects(() => steer2, /agent_steer aborted because agy session cli-queue was interrupted while queued/);
    assert.equal(spawned.length, countAfterInit, 'Neither in-flight nor queued steer may spawn after interrupt');

    // Post-interrupt fresh steer succeeds cleanly
    const steer3 = await server.handleToolCall('agent_steer', { target: 'agy', session_id: 'cli-queue', prompt: 'steer 3' });
    assert.equal(steer3.ok, true);
    assert.equal(spawned.length, countAfterInit + 1);
    await adapter.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R2 P2-1..P2-6: late Desktop timeout budget, list rpcTimeoutMs, stale probe accuracy, newer SQLite metadata, corrupt DB, and EPERM cancel', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-r2-p2-'));
  try {
    const cliDir = path.join(tmp, 'cli');
    const rows = [];
    for (let i = 1; i <= 16; i += 1) {
      rows.push({
        id: `stale-${String(i).padStart(2, '0')}`,
        title: `Stale ${i}`,
        last_modified_time: `2026-12-17 09:${String(i).padStart(2, '0')}:00+00:00`,
        status: 'CASCADE_RUN_STATUS_RUNNING',
        not_fully_idle: 1,
      });
    }
    rows.push({
      id: 'meta-fresh',
      title: 'Fresh DB Title',
      last_modified_time: '2026-12-17 11:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
    });
    seedDb(cliDir, rows);

    // P2-2, P2-3 & P2-4: rpcTimeoutMs propagated, all 16 stale rows probed, newer SQLite metadata wins
    const seenListTimeouts = [];
    const seenProbeTimeouts = [];
    let partialProbeFail = false;
    const listAdapter = createAgyDesktopAdapter({
      appDataDir: path.join(tmp, 'no-desk'),
      cliDataDir: cliDir,
      rpcTimeoutMs: 2345,
      discoverImpl: () => null,
      discoverCliImpl: () => [
        { hostname: '127.0.0.1', port: 52301, csrfToken: 'c1' },
        { hostname: '127.0.0.1', port: 52302, csrfToken: 'c2' },
      ],
      rpcImpl: async (srv, method, body, opts) => {
        if (method === 'ListConversations') {
          seenListTimeouts.push(opts?.timeoutMs);
          return {
            conversations: [
              { id: 'meta-fresh', annotations: { title: 'Stale Live Title' }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T09:00:00Z' } },
            ],
          };
        }
        if (method === 'GetConversation') {
          seenProbeTimeouts.push(opts?.timeoutMs);
          if (partialProbeFail && srv.port === 52301) {
            throw Object.assign(new Error('probe timed out'), { isTimeout: true });
          }
          if (partialProbeFail && srv.port === 52302) {
            return { conversation: { id: body.conversationId, state: { runState: 'RUN_STATE_IDLE' } } };
          }
          throw Object.assign(new Error('not found'), { httpStatus: 404, rpcCode: 'not_found' });
        }
        return {};
      },
    });

    const listed = await listAdapter.list({ limit: 25 });
    assert.ok(seenListTimeouts.every((v) => v === 2345));
    assert.ok(seenProbeTimeouts.length >= 32 && seenProbeTimeouts.every((v) => v === 2345));
    assert.equal(listed.sessions[0].id, 'meta-fresh');
    assert.equal(listed.sessions[0].title, 'Fresh DB Title');
    assert.equal(listed.sessions[0].updated_at, '2026-12-17T11:00:00.000Z');
    assert.equal(listed.sessions.find((s) => s.id === 'stale-16').status, 'RUN_STATE_IDLE');

    // Partial failure during stale probe must preserve RUNNING and flag status_uncertain
    partialProbeFail = true;
    const partialList = await listAdapter.list({ limit: 25 });
    assert.equal(partialList.status_uncertain, true);
    assert.equal(partialList.sessions.find((s) => s.id === 'stale-01').status, 'RUN_STATE_RUNNING');

    // P2-5: corrupt / missing-table SQLite DB with no live daemons must throw instead of silent count:0
    const badCliDir = path.join(tmp, 'bad-cli');
    fs.mkdirSync(badCliDir, { recursive: true });
    const badDb = new DatabaseSync(path.join(badCliDir, 'conversation_summaries.db'));
    badDb.exec('CREATE TABLE unrelated (x TEXT);');
    badDb.close();
    const badAdapter = createAgyDesktopAdapter({
      appDataDir: path.join(tmp, 'no-desk'),
      cliDataDir: badCliDir,
      discoverImpl: () => null,
      discoverCliImpl: () => [],
    });
    await assert.rejects(() => badAdapter.list({}), /Failed to list Antigravity sessions.*conversation_summaries/);

    // P2-6: EPERM during steer terminateChildAndWait must NOT mark cancelRequested=true when child exits 0 later
    let permChild;
    const epermAdapter = createAgyDesktopAdapter({
      appDataDir: path.join(tmp, 'no-desk'),
      cliDataDir: cliDir,
      cancelTimeoutMs: 40,
      pollIntervalMs: 10,
      discoverImpl: () => null,
      discoverCliImpl: () => [],
      spawnImpl: () => {
        permChild = makeChild(9500, { killErr: Object.assign(new Error('EPERM'), { code: 'EPERM' }) });
        return permChild;
      },
    });
    await epermAdapter.send({ session_id: 'meta-fresh', prompt: 'run' });
    await assert.rejects(() => epermAdapter.steer({ session_id: 'meta-fresh', prompt: 'replace' }), /refusing concurrent resume/);
    permChild.exitCode = 0;
    permChild.emit('exit', 0, null);
    const waitedClean = await epermAdapter.wait({ session_id: 'meta-fresh', timeout_sec: 5 });
    assert.equal(waitedClean.state, 'completed');

    // P2-1: late Desktop discovery receives ONLY remaining wait timeout budget (<= 800ms after 4200ms CLI call)
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    let deskCalls = 0;
    let lateDesktopTimeoutSeen = null;
    const budgetAdapter = createAgyDesktopAdapter({
      appDataDir: path.join(tmp, 'no-desk'),
      cliDataDir: path.join(tmp, 'empty-cli'),
      pollIntervalMs: 1500,
      discoverImpl: () => (++deskCalls >= 2 ? { hostname: '127.0.0.1', port: 51400, csrfToken: 'd' } : null),
      discoverCliImpl: () => [{ hostname: '127.0.0.1', port: 52400, csrfToken: 'c' }],
      rpcImpl: async (srv, method, _body, opts) => {
        if (method !== 'GetConversation') return {};
        if (srv.port === 52400) {
          await new Promise((r) => setTimeout(r, 4200));
          throw Object.assign(new Error('not found'), { httpStatus: 404, rpcCode: 'not_found' });
        }
        lateDesktopTimeoutSeen = opts?.timeoutMs;
        await new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timed out'), { isTimeout: true })), opts?.timeoutMs || 5000));
      },
    });
    const t0 = Date.now();
    let done = false;
    const wp = budgetAdapter.wait({ session_id: 'late-slow', timeout_sec: 5 }).finally(() => { done = true; });
    for (let i = 0; i < 40 && !done; i += 1) {
      for (let m = 0; m < 8; m += 1) await Promise.resolve();
      if (!done) t.mock.timers.tick(200);
    }
    const lateRes = await wp;
    assert.equal(lateRes.state, 'running_timeout');
    assert.ok(lateDesktopTimeoutSeen !== null && lateDesktopTimeoutSeen <= 850, `Expected <=850ms remaining timeout, got ${lateDesktopTimeoutSeen}`);
    assert.ok(Date.now() - t0 <= 5500, `Expected <=5500ms total wait, got ${Date.now() - t0}ms`);
    t.mock.timers.reset();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
