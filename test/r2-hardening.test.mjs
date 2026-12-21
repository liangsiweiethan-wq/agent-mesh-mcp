import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createManagedJobStore } from '../src/adapters/cli-job-runner.mjs';
import { openReadOnlySqlite, readBoundedTail, readFirstLine, readSmallRegularFileUtf8 } from '../src/adapters/cli-utils.mjs';
import { createDshAdapter } from '../src/adapters/dsh-adapter.mjs';
import { listDshSessions, parseLinuxProcLocks, probeLinuxZeroByteLock } from '../src/adapters/dsh-store.mjs';
import { createKimiAdapter } from '../src/adapters/kimi-adapter.mjs';
import { createZcodeAdapter } from '../src/adapters/zcode-adapter.mjs';
import { createAgentMeshServer } from '../src/server.mjs';

function makeSilentChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.signals = [];
  child.kill = (sig) => {
    child.signals.push(sig);
    child.signalCode = sig;
    setImmediate(() => child.emit('exit', null, sig));
    return true;
  };
  setImmediate(() => child.emit('spawn'));
  return child;
}

test('P1-1: steer/send on unresolved pending job_<hex> handle never SIGTERMs or spawns with job_* argv (dsh, kimi, zcode)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-p1-'));
  try {
    const cases = [
      {
        name: 'dsh',
        make: (spawnImpl) => createDshAdapter({ dshBin: 'dsh', dataDir: path.join(tmp, 'dsh'), rpcTimeoutMs: 40, cancelTimeoutMs: 100, spawnImpl }),
        resumeFlag: '--session-id',
      },
      {
        name: 'kimi',
        make: (spawnImpl) => createKimiAdapter({ kimiBin: 'kimi', dataDir: path.join(tmp, 'kimi'), rpcTimeoutMs: 40, cancelTimeoutMs: 100, spawnImpl }),
        resumeFlag: '--session',
      },
      {
        name: 'zcode',
        make: (spawnImpl) => createZcodeAdapter({ zcodeBin: 'zcode', dataDir: path.join(tmp, 'zcode'), rpcTimeoutMs: 40, cancelTimeoutMs: 100, spawnImpl }),
        resumeFlag: '--resume',
      },
    ];

    for (const tc of cases) {
      const spawns = [];
      const adapter = tc.make((cmd, args) => {
        const c = makeSilentChild(61000 + spawns.length);
        spawns.push({ cmd, args, child: c });
        return c;
      });

      const first = await adapter.send({ prompt: 'slow start', wait_sec: 0 });
      assert.equal(first.pending_session_id, true, `${tc.name} should return pending handle`);
      assert.match(first.session_id, /^job_[0-9a-f]{12}$/);

      // Steer while still unresolved: must fail without signaling child #0 and without spawning child #1
      await assert.rejects(() => adapter.steer({ session_id: first.session_id, prompt: 'redirect' }), /did not emit a real session_id/);
      assert.deepEqual(spawns[0].child.signals, [], `${tc.name} must not SIGTERM pending child`);
      assert.equal(spawns.length, 1, `${tc.name} must not spawn with job_* argv`);

      // Send while unresolved: must also refuse without spawning
      await assert.rejects(() => adapter.send({ session_id: first.session_id, prompt: 'follow up' }), /pending a real session_id/);
      assert.equal(spawns.length, 1);

      // Now simulate child emitting real session ID right after steer starts waiting
      const realId = `${tc.name}-real-session-1`;
      setTimeout(() => {
        spawns[0].child.stdout.write(`${JSON.stringify({ type: 'init', session_id: realId })}\n`);
      }, 10);
      const steered = await adapter.steer({ session_id: first.session_id, prompt: 'redirect now' });
      assert.equal(steered.ok, true);
      assert.equal(steered.session_id, realId);
      assert.equal(spawns.length, 2);
      assert.ok(spawns[0].child.signals.includes('SIGTERM'));
      const flagIdx = spawns[1].args.indexOf(tc.resumeFlag);
      assert.ok(flagIdx >= 0 && spawns[1].args[flagIdx + 1] === realId, `${tc.name} must resume real session ID`);

      // Direct send on an unknown/exited job_<hex> handle must refuse without spawning
      await assert.rejects(() => adapter.send({ session_id: 'job_deadbeef0001', prompt: 'nope' }), /never resolved/);
      assert.equal(spawns.length, 2);

      await adapter.dispose();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P2-1: spawnJob registers before spawn await and server canonicalizes alias keys for lock/interrupt serialization', async () => {
  const store = createManagedJobStore({ label: 'race', cancelTimeoutMs: 100 });
  const c1 = new EventEmitter();
  c1.pid = 62001;
  c1.exitCode = null;
  c1.signalCode = null;
  c1.stdout = new PassThrough();
  c1.stderr = new PassThrough();
  c1.kill = () => true;

  // Delay 'spawn' so a second concurrent spawnJob arrives during the pre-spawn await window
  const p1 = store.spawnJob({
    command: 'mock',
    args: [],
    initialSessionId: 'sess-race-1',
    spawnImpl: () => {
      setTimeout(() => c1.emit('spawn'), 25);
      return c1;
    },
  });
  await assert.rejects(
    () =>
      store.spawnJob({
        command: 'mock',
        args: [],
        initialSessionId: 'sess-race-1',
        spawnImpl: () => makeSilentChild(62002),
      }),
    /already running for session sess-race-1/,
  );
  const j1 = await p1;
  assert.equal(j1.pid, 62001);
  c1.exitCode = 0;
  c1.emit('exit', 0, null);
  await store.dispose();

  // Server canonicalizes raw alias handle via adapter.resolveId for shared lock + interrupt epoch
  const order = [];
  const fakeAdapter = {
    resolveId: (sid) => (sid === 'job_001122334455' ? 'sess-canonical-1' : sid),
    send: async ({ session_id }) => {
      order.push(`start:${session_id}`);
      await new Promise((r) => setTimeout(r, 25));
      order.push(`end:${session_id}`);
      return { session_id, state: 'running' };
    },
    interrupt: async ({ session_id }) => ({ interrupted: true, session_id }),
    dispose: async () => {},
  };
  const srv = createAgentMeshServer({ caller: 'codex', adapters: { dsh: fakeAdapter } });
  await Promise.all([
    srv.handleToolCall('agent_send', { target: 'dsh', session_id: 'job_001122334455', prompt: 'one' }),
    srv.handleToolCall('agent_send', { target: 'dsh', session_id: 'sess-canonical-1', prompt: 'two' }),
  ]);
  // Both calls must serialize on the same canonical lock (start -> end -> start -> end)
  assert.deepEqual(order, [
    'start:sess-canonical-1',
    'end:sess-canonical-1',
    'start:sess-canonical-1',
    'end:sess-canonical-1',
  ]);
  await srv.disposeAdapters();
});

test('P2-2 & P2-4: DSH send/wait avoids persisted_docs scan during lock polling and reports lock_unverified on probe failure', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-dsh-perf-'));
  try {
    const dshDir = path.join(tmp, '.dsh');
    fs.mkdirSync(dshDir, { recursive: true });
    const dbPath = path.join(dshDir, 'session-index.sqlite');
    const sid = 'session-55555555-5555-4555-8555-555555555555';
    const rw = new DatabaseSync(dbPath);
    rw.exec(`
      CREATE TABLE persisted_sessions (
        id TEXT PRIMARY KEY, version INTEGER, created_at INTEGER, cwd TEXT,
        parent_session TEXT, seed_length INTEGER, delegation_depth INTEGER,
        agent_preset TEXT, revision INTEGER, generation INTEGER
      );
      CREATE VIRTUAL TABLE persisted_docs USING fts5(
        text, session_id UNINDEXED, seq UNINDEXED, type UNINDEXED, time UNINDEXED, surface UNINDEXED, codepoint_length UNINDEXED
      );
    `);
    rw.prepare('INSERT INTO persisted_sessions VALUES (?, 4, ?, ?, NULL, 1, 0, ?, 1, 1)').run(sid, Date.now(), tmp, 'code');
    rw.prepare('INSERT INTO persisted_docs VALUES (?, ?, 1, ?, ?, ?, 10)').run('hello text', sid, 'turn/end', Date.now(), 'current');
    rw.close();

    let docsQueries = 0;
    class CountingDb extends DatabaseSync {
      prepare(sql) {
        if (sql.includes('persisted_docs')) docsQueries += 1;
        return super.prepare(sql);
      }
    }

    // send without cwd must NOT touch persisted_docs
    const adapter1 = createDshAdapter({
      dshBin: 'dsh',
      dataDir: dshDir,
      DatabaseSync: CountingDb,
      spawnImpl: () => {
        const c = makeSilentChild(63001);
        setTimeout(() => { c.exitCode = 0; c.emit('exit', 0, null); }, 10);
        return c;
      },
    });
    await adapter1.send({ session_id: sid, prompt: 'quick', wait_sec: 0 });
    assert.equal(docsQueries, 0, 'send without cwd must query persisted_sessions only');
    await adapter1.dispose();

    // wait on probe error returns distinct lock_unverified without scanning persisted_docs
    const lockDir = path.join(dshDir, 'sessions', 'p', '55555555-5555-4555-8555-555555555555');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'session.lock'), '', 'utf8');
    const adapter2 = createDshAdapter({
      dshBin: 'dsh',
      dataDir: dshDir,
      DatabaseSync: CountingDb,
      lockProbeImpl: async () => ({ locked: true, pid: null, probeError: 'probe failed' }),
    });
    const unverified = await adapter2.wait({ session_id: sid, timeout_sec: 5 });
    assert.equal(unverified.state, 'lock_unverified');
    assert.equal(unverified.lock_probe_error, 'probe failed');
    assert.equal(docsQueries, 0, 'lock_unverified wait must not scan persisted_docs');
    await adapter2.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P2-3 & P2-5 & P1-2: FIFO files are rejected without hanging and Linux lock probe handles btrfs/overlayfs safely', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-fifo-'));
  try {
    const fifoDb = path.join(tmp, 'session-index.sqlite');
    execFileSync('mkfifo', [fifoDb]);
    assert.throws(() => openReadOnlySqlite(fifoDb, { rootDir: tmp }), /Refused non-file/);
    assert.throws(() => listDshSessions({ dataDir: tmp }), /Refused non-file/);
    assert.throws(() => readSmallRegularFileUtf8(fifoDb), /Refused non-regular/);
    assert.deepEqual(readBoundedTail(fifoDb, { rootDir: tmp }), { text: '', truncated: false, size: 0 });
    assert.equal(readFirstLine(fifoDb, { rootDir: tmp }), '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Linux /proc/locks exact maj:min:ino matching: 5678 must NOT match 56789, wrong dev must NOT match
  // Linux makedev(major=0x08, minor=0x01) = (8n << 8n) | 1n = 0x801n
  const dev0801 = (8n << 8n) | 1n;
  const procLocks = [
    '1: FLOCK  ADVISORY  WRITE 99991 08:01:56789 0 EOF',
    '2: FLOCK  ADVISORY  WRITE 99992 08:02:5678 0 EOF',
    '3: POSIX  ADVISORY  WRITE 99993 08:01:5678 0 EOF',
    '4: FLOCK  ADVISORY  WRITE 99994 08:01:5678 0 EOF',
  ].join('\n');

  const noMatch = parseLinuxProcLocks(procLocks, { dev: dev0801, ino: 5678n, excludePid: 99994, pidAliveImpl: () => true });
  assert.equal(noMatch.locked, false);

  const exact = parseLinuxProcLocks(procLocks, { dev: dev0801, ino: 5678n, excludePid: 1, pidAliveImpl: (p) => p === 99994 });
  assert.equal(exact.locked, true);
  assert.equal(exact.pid, 99994);
  assert.deepEqual(exact.pids, [99994]);

  // P1-2: btrfs subvolume anon_dev (45n) mismatches /proc/locks i_sb->s_dev (00:2c = 44n):
  // probeLinuxZeroByteLock must NOT fail open; it falls through to VFS flock -n -E 42 and attributes PID by exact inode.
  let flockCalls = 0;
  const btrfsRes = await probeLinuxZeroByteLock(
    '/tmp/fake-btrfs/session.lock',
    { dev: 45n, ino: 777n },
    {
      readProcLocks: () => '1: FLOCK  ADVISORY  WRITE 4242 00:2c:777 0 EOF\n',
      runFlock: async () => {
        flockCalls += 1;
        throw Object.assign(new Error('locked'), { code: 42 });
      },
      excludePid: 1,
      pidAliveImpl: (p) => p === 4242,
    },
  );
  assert.equal(flockCalls, 1);
  assert.equal(btrfsRes.locked, true);
  assert.equal(btrfsRes.pid, 4242);

  // Overlayfs where neither dev nor ino matches /proc/locks still fails closed when flock returns 42
  const overlayRes = await probeLinuxZeroByteLock(
    '/tmp/fake-overlay/session.lock',
    { dev: 99n, ino: 888n },
    {
      readProcLocks: () => '1: FLOCK  ADVISORY  WRITE 4242 00:2c:777 0 EOF\n',
      runFlock: async () => {
        throw Object.assign(new Error('locked'), { code: 42 });
      },
      excludePid: 1,
      pidAliveImpl: () => true,
    },
  );
  assert.equal(overlayRes.locked, true);
  assert.equal(overlayRes.pid, null);

  // Exact /proc/locks hit short-circuits without invoking flock
  let skippedFlock = 0;
  const fastHit = await probeLinuxZeroByteLock(
    '/tmp/fake-ext4/session.lock',
    { dev: dev0801, ino: 5678n },
    {
      readProcLocks: () => procLocks,
      runFlock: async () => { skippedFlock += 1; },
      excludePid: 1,
      pidAliveImpl: (p) => p === 99994,
    },
  );
  assert.equal(skippedFlock, 0);
  assert.equal(fastHit.locked, true);
  assert.equal(fastHit.pid, 99994);
});
