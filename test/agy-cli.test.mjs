import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createAgyDesktopAdapter, discoverAntigravityCliDaemons } from '../src/adapters/agy-desktop.mjs';
import { loadConfig } from '../src/config.mjs';

function seedSummaryDb(dir, rows) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      project_id TEXT,
      parent_conversation_id TEXT,
      not_fully_idle INTEGER
    );
  `);
  const stmt = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const r of rows) {
    stmt.run(
      r.id,
      r.title ?? '',
      r.preview ?? '',
      r.step_count ?? 1,
      r.last_modified_time ?? '2026-12-17 10:00:00.000000+00:00',
      JSON.stringify(r.workspaces ? r.workspaces.map((w) => pathToFileURL(w).href) : []),
      r.status ?? 'CASCADE_RUN_STATUS_IDLE',
      r.project_id ?? 'default-cli-project',
      r.parent_conversation_id ?? '',
      r.not_fully_idle ?? 0,
    );
  }
  db.close();
}

function seedTranscript(dir, convId, steps) {
  const logDir = path.join(dir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`,
    'utf8',
  );
}

function makeFakeChild(pid) {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    lastSig: null,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill(sig) {
      this.lastSig = sig;
      setTimeout(() => {
        this.signalCode = sig;
        this.emit('exit', null, sig);
      }, 15);
    },
  });
}

test('discoverAntigravityCliDaemons scans cli_*.json via O_NOFOLLOW and rejects symlinked daemon dir, files, dead PIDs, and hub files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-cli-disc-'));
  try {
    const daemonDir = path.join(tmp, 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });

    fs.writeFileSync(path.join(daemonDir, 'cli_52001.json'), JSON.stringify({ pid: 101, httpPort: 52001, csrfToken: 'tok-1', subclientType: 'cli' }), 'utf8');
    fs.writeFileSync(path.join(daemonDir, 'cli_52002.json'), JSON.stringify({ pid: 102, httpPort: 52002, csrfToken: 'tok-2', subclientType: 'cli' }), 'utf8');
    fs.writeFileSync(path.join(daemonDir, 'cli_dead.json'), JSON.stringify({ pid: 999, httpPort: 52003, csrfToken: 'tok-3' }), 'utf8');
    fs.writeFileSync(path.join(daemonDir, 'hub_52004.json'), JSON.stringify({ pid: 101, httpPort: 52004, csrfToken: 'tok-4' }), 'utf8');
    const outside = path.join(tmp, 'outside.json');
    fs.writeFileSync(outside, JSON.stringify({ pid: 101, httpPort: 52005, csrfToken: 'tok-5' }), 'utf8');
    fs.symlinkSync(outside, path.join(daemonDir, 'cli_sym.json'));

    const found = discoverAntigravityCliDaemons({ cliDataDir: tmp, pidAlive: (pid) => pid === 101 || pid === 102 });
    assert.equal(found.length, 2);
    assert.deepEqual(found.map((s) => s.port).sort(), [52001, 52002]);

    // Symlinked daemon directory itself must be rejected
    const symDataRoot = path.join(tmp, 'sym-cli-root');
    fs.mkdirSync(symDataRoot, { recursive: true });
    fs.symlinkSync(daemonDir, path.join(symDataRoot, 'daemon'));
    assert.deepEqual(discoverAntigravityCliDaemons({ cliDataDir: symDataRoot, pidAlive: () => true }), []);

    assert.deepEqual(discoverAntigravityCliDaemons({ cliDataDir: path.join(tmp, 'missing'), pidAlive: () => true }), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agy adapter merges Desktop + CLI, aggregates live multi-daemon state/metadata accurately, and overrides stale SQLite RUNNING', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-dual-'));
  try {
    const desktopDir = path.join(tmp, 'desktop');
    const cliDir = path.join(tmp, 'cli');
    const repoOther = path.join(tmp, 'other-repo');
    const repoTarget = path.join(tmp, 'target-repo');
    fs.mkdirSync(repoOther, { recursive: true });
    fs.mkdirSync(repoTarget, { recursive: true });

    seedSummaryDb(desktopDir, [
      {
        id: 'desk-1',
        title: 'Desktop Other Repo',
        last_modified_time: '2026-12-17 10:30:00+00:00',
        workspaces: [repoOther],
        project_id: '11111111-2222-4333-8444-555555555555',
      },
    ]);
    // Seed cli-active as IDLE in SQLite so live multi-daemon aggregation MUST drive RUNNING + newer timestamp/title.
    // Seed cli-stale-db as RUNNING in SQLite while live daemons report IDLE so live IDLE MUST win.
    seedSummaryDb(cliDir, [
      {
        id: 'cli-active',
        title: 'Stale DB Title',
        last_modified_time: '2026-12-17 10:25:00+00:00',
        workspaces: [repoTarget],
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        id: 'cli-stale-db',
        title: 'CLI Live Idle',
        last_modified_time: '2026-12-17 10:20:00+00:00',
        workspaces: [repoOther],
        status: 'CASCADE_RUN_STATUS_RUNNING',
        not_fully_idle: 1,
      },
    ]);

    const srvDesktop = { hostname: '127.0.0.1', port: 51000, csrfToken: 'desk-tok' };
    const srvCli1 = { hostname: '127.0.0.1', port: 52001, csrfToken: 'cli-tok-1' };
    const srvCli2 = { hostname: '127.0.0.1', port: 52002, csrfToken: 'cli-tok-2' };

    const adapter = createAgyDesktopAdapter({
      appDataDir: desktopDir,
      cliDataDir: cliDir,
      discoverImpl: () => srvDesktop,
      discoverCliImpl: () => [srvCli1, srvCli2],
      rpcImpl: async (srv, method) => {
        if (method === 'ListConversations' && srv.port === 51000) {
          return {
            conversations: [
              { id: 'desk-1', annotations: { title: 'Desktop Other Repo' }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T10:30:00Z' } },
            ],
          };
        }
        if (method === 'ListConversations' && srv.port === 52001) {
          // Daemon 1 has newer metadata (10:38Z) and IDLE
          return {
            conversations: [
              { id: 'cli-active', annotations: { title: 'Newer Daemon1 Title' }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T10:38:00Z' } },
              { id: 'cli-stale-db', annotations: { title: 'CLI Live Idle' }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T10:22:00Z' } },
            ],
          };
        }
        if (method === 'ListConversations' && srv.port === 52002) {
          // Daemon 2 has older metadata (10:36Z) and RUNNING — must not overwrite newer title while RUNNING still wins
          return {
            conversations: [
              { id: 'cli-active', annotations: { title: 'Older Daemon2 Title' }, state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-17T10:36:00Z' } },
              { id: 'cli-stale-db', annotations: { title: 'CLI Live Idle' }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-17T10:21:00Z' } },
            ],
          };
        }
        return { conversations: [] };
      },
    });

    const all = await adapter.list({ limit: 10 });
    assert.deepEqual(all.sources, ['desktop', 'cli']);
    assert.equal(all.count, 3);
    assert.equal(all.sessions[0].id, 'cli-active');
    assert.equal(all.sessions[0].source, 'cli');
    assert.equal(all.sessions[0].status, 'RUN_STATE_RUNNING');
    assert.equal(all.sessions[0].title, 'Newer Daemon1 Title');
    assert.equal(all.sessions[0].updated_at, '2026-12-17T10:38:00.000Z');
    assert.equal(all.sessions[1].id, 'desk-1');
    assert.equal(all.sessions[2].id, 'cli-stale-db');
    assert.equal(all.sessions[2].status, 'RUN_STATE_IDLE');

    const filtered = await adapter.list({ cwd: repoTarget, limit: 10 });
    assert.equal(filtered.count, 1);
    assert.equal(filtered.sessions[0].id, 'cli-active');
    assert.equal(filtered.sessions[0].status, 'RUN_STATE_RUNNING');
    assert.equal(fs.realpathSync(filtered.sessions[0].cwd), fs.realpathSync(repoTarget));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agy adapter supports CLI-only read, wait, idle resume with full args, running boundaries, and stale-running cleanup', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-cli-only-'));
  try {
    const desktopDir = path.join(tmp, 'desktop-empty');
    const cliDir = path.join(tmp, 'cli');
    const repoCli = path.join(tmp, 'modelops');
    fs.mkdirSync(repoCli, { recursive: true });

    seedSummaryDb(cliDir, [
      {
        id: 'cli-run',
        title: 'Live CLI Session',
        last_modified_time: '2026-12-17 10:40:00+00:00',
        workspaces: [repoCli],
        status: 'CASCADE_RUN_STATUS_RUNNING',
        not_fully_idle: 1,
      },
      {
        id: 'cli-stale',
        title: 'Closed CLI Session',
        last_modified_time: '2026-12-17 09:00:00+00:00',
        workspaces: [repoCli],
        status: 'CASCADE_RUN_STATUS_RUNNING',
        not_fully_idle: 1,
      },
    ]);
    seedTranscript(cliDir, 'cli-run', [
      { step_index: 0, type: 'USER_INPUT', source: 'USER', content: 'check status' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'ASSISTANT', content: 'all green from cli' },
    ]);

    let cliState = 'RUN_STATE_RUNNING';
    let cliAlive = true;
    let waiting = false;
    let waitPolls = 0;
    const spawned = [];
    const spawnCalls = [];

    const adapter = createAgyDesktopAdapter({
      appDataDir: desktopDir,
      cliDataDir: cliDir,
      pollIntervalMs: 10,
      cancelTimeoutMs: 100,
      discoverImpl: () => null,
      discoverCliImpl: () => (cliAlive ? [{ hostname: '127.0.0.1', port: 52878, csrfToken: 'cli-tok' }] : []),
      spawnImpl: (bin, args, opts) => {
        spawnCalls.push({ bin, args: [...args], cwd: opts.cwd });
        const child = makeFakeChild(5000 + spawned.length);
        spawned.push(child);
        return child;
      },
      rpcImpl: async (_srv, method, body) => {
        if (method === 'ListConversations') {
          return {
            conversations: [
              { id: 'cli-run', annotations: { title: 'Live CLI Session' }, state: { runState: cliState, updateTime: '2026-12-17T10:40:05Z' } },
            ],
          };
        }
        if (method === 'GetConversation' && body.conversationId === 'cli-run') {
          if (waiting) {
            waitPolls += 1;
            if (waitPolls >= 3) cliState = 'RUN_STATE_IDLE';
          }
          return {
            conversation: {
              id: 'cli-run',
              annotations: { title: 'Live CLI Session' },
              metadata: { projectId: 'default-cli-project' },
              state: { runState: cliState, updateTime: '2026-12-17T10:40:05Z' },
            },
          };
        }
        throw Object.assign(new Error('HTTP 404 not_found'), { httpStatus: 404, rpcCode: 'not_found' });
      },
    });

    // Even while another CLI daemon is alive, stale DB-only cli-stale normalizes to IDLE via live probe
    const liveList = await adapter.list({ cwd: repoCli });
    assert.equal(liveList.sessions.find((s) => s.id === 'cli-run').status, 'RUN_STATE_RUNNING');
    assert.equal(liveList.sessions.find((s) => s.id === 'cli-stale').status, 'RUN_STATE_IDLE');

    const readRes = await adapter.read({ session_id: 'cli-run', include_git_stat: false });
    assert.equal(readRes.source, 'cli');
    assert.equal(readRes.status, 'RUN_STATE_RUNNING');
    assert.equal(readRes.steps[1].content, 'all green from cli');

    await assert.rejects(() => adapter.send({ session_id: 'cli-run', prompt: 'hi' }), /Antigravity CLI conversation cli-run is currently RUN_STATE_RUNNING/);
    const steeredBusy = await adapter.steer({ session_id: 'cli-run', prompt: 'pivot' });
    assert.equal(steeredBusy.ok, false);
    assert.equal(steeredBusy.source, 'cli');
    assert.equal(steeredBusy.mode, 'cli_running_no_midturn_steer');
    const intBusy = await adapter.interrupt({ session_id: 'cli-run' });
    assert.equal(intBusy.interrupted, false);
    assert.equal(intBusy.source, 'cli');

    // Wait polls 3 times until CLI becomes IDLE (proving running check actually blocks early return)
    waiting = true;
    const waited = await adapter.wait({ session_id: 'cli-run', timeout_sec: 5 });
    waiting = false;
    assert.equal(waited.state, 'completed');
    assert.equal(waited.status, 'RUN_STATE_IDLE');
    assert.equal(waited.source, 'cli');
    assert.equal(waitPolls, 3);

    // Once idle, send resumes via exact agy -r <id> --model <m> -p <prompt> args and auto-resolved CLI cwd
    const resumed = await adapter.send({ session_id: 'cli-run', prompt: 'next turn', model: 'gemini-2.5-pro' });
    assert.equal(resumed.source, 'cli');
    assert.equal(resumed.mode, 'cli_resume');
    assert.deepEqual(spawnCalls[0].args, ['-r', 'cli-run', '--model', 'gemini-2.5-pro', '-p', 'next turn']);
    assert.equal(fs.realpathSync(spawnCalls[0].cwd), fs.realpathSync(repoCli));

    const stopped = await adapter.interrupt({ session_id: 'cli-run' });
    assert.equal(stopped.interrupted, true);
    assert.equal(stopped.source, 'cli');

    cliAlive = false;
    const staleList = await adapter.list({ cwd: repoCli });
    assert.deepEqual(staleList.sources, ['cli']);
    assert.equal(staleList.sessions.find((s) => s.id === 'cli-stale').status, 'RUN_STATE_IDLE');

    await assert.rejects(() => adapter.send({ prompt: 'new session' }), /Antigravity\.app is not running/);
    await adapter.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadConfig resolves agyCliDataDir default and supports env override or disable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-cli-cfg-'));
  try {
    const def = loadConfig({ defaultConfigPath: '', env: {}, home: dir });
    assert.equal(def.agyCliDataDir, path.join(dir, '.gemini', 'antigravity-cli'));

    const custom = loadConfig({ defaultConfigPath: '', env: { AGENT_MESH_AGY_CLI_DATA_DIR: '~/custom-cli' }, home: dir });
    assert.equal(custom.agyCliDataDir, path.join(dir, 'custom-cli'));

    const disabled = loadConfig({ defaultConfigPath: '', env: { AGENT_MESH_AGY_CLI_DATA_DIR: '' }, home: dir });
    assert.equal(disabled.agyCliDataDir, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
