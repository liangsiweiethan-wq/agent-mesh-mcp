import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  formatMessagesPreview,
  matchesCwdFilter,
  openReadOnlySqlite,
  pidAlive,
  readSmallRegularFileUtf8,
  resolveSafeRealpath,
  toIsoOrNull,
} from './cli-utils.mjs';

const execFileAsync = promisify(execFile);

function dshIndexPath(dataDir) {
  return path.join(dataDir, 'session-index.sqlite');
}

function linuxMajorMinor(dev) {
  const d = BigInt(dev);
  const major = ((d >> 8n) & 0xfffn) | ((d >> 32n) & 0xfffff000n);
  const minor = (d & 0xffn) | ((d >> 12n) & 0xffffff00n);
  return { major: Number(major), minor: Number(minor) };
}

export function parseLinuxProcLocks(raw, { dev, ino, matchDev = true, excludePid = process.pid, pidAliveImpl = pidAlive } = {}) {
  if (ino === undefined || ino === null) return { locked: false, pid: null, pids: [] };
  const targetIno = String(ino);
  const checkDev = matchDev && dev !== undefined && dev !== null;
  const devIds = checkDev ? linuxMajorMinor(dev) : null;
  const pids = [];
  let unknownHolder = false;
  for (const line of String(raw || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 6 || parts[1] !== 'FLOCK') continue;
    const devIno = parts[5].split(':');
    if (devIno.length !== 3 || devIno[2] !== targetIno) continue;
    if (devIds) {
      const maj = Number.parseInt(devIno[0], 16);
      const min = Number.parseInt(devIno[1], 16);
      if (maj !== devIds.major || min !== devIds.minor) continue;
    }
    const pid = Number(parts[4]);
    if (pid === excludePid) continue;
    if (Number.isInteger(pid) && pid > 0) {
      if (pidAliveImpl(pid)) pids.push(pid);
    } else {
      unknownHolder = true;
    }
  }
  return { locked: pids.length > 0 || unknownHolder, pid: pids[0] ?? null, pids };
}

export async function probeLinuxZeroByteLock(
  lockPath,
  stat,
  {
    readProcLocks = () => fs.readFileSync('/proc/locks', 'utf8'),
    runFlock = (p) => execFileAsync('flock', ['-n', '-E', '42', p, 'true'], { timeout: 2000, maxBuffer: 16 * 1024 }),
    excludePid = process.pid,
    pidAliveImpl = pidAlive,
  } = {},
) {
  let procRaw = null;
  try {
    procRaw = readProcLocks();
    const exact = parseLinuxProcLocks(procRaw, { dev: stat?.dev, ino: stat?.ino, matchDev: true, excludePid, pidAliveImpl });
    if (exact.locked) return exact;
  } catch {
    // /proc/locks unavailable; fall through to VFS flock probe.
  }
  // Never treat a /proc/locks miss as unlocked (btrfs anon_dev and overlayfs st_dev/st_ino can differ from i_sb->s_dev).
  try {
    await runFlock(lockPath);
    return { locked: false, pid: null };
  } catch (err) {
    if (err?.code === 42) {
      const raw = procRaw ?? (() => { try { return readProcLocks(); } catch { return ''; } })();
      const byIno = parseLinuxProcLocks(raw, { ino: stat?.ino, matchDev: false, excludePid, pidAliveImpl });
      return { locked: true, pid: byIno.pid ?? null, ...(byIno.pids.length ? { pids: byIno.pids } : {}) };
    }
    const msg = String(err?.stderr || err?.message || 'flock probe failed').trim();
    return { locked: true, pid: null, probeError: msg };
  }
}

async function defaultProbeZeroByteLock(lockPath, stat) {
  if (process.platform === 'darwin') {
    const lsofBin = fs.existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
    try {
      const { stdout } = await execFileAsync(lsofBin, ['-w', '-nP', '-t', '--', lockPath], { timeout: 2000, maxBuffer: 64 * 1024 });
      const pids = String(stdout || '')
        .split(/\s+/)
        .map((s) => Number(s.trim()))
        .filter((p) => Number.isInteger(p) && p > 0 && p !== process.pid && pidAlive(p));
      return pids.length > 0 ? { locked: true, pid: pids[0], pids } : { locked: false, pid: null };
    } catch (err) {
      const noMatches = err?.code === 1 && !String(err.stdout || '').trim() && !String(err.stderr || '').trim();
      if (noMatches) return { locked: false, pid: null };
      const msg = String(err?.stderr || err?.message || 'lsof probe failed').trim();
      return { locked: true, pid: null, probeError: msg };
    }
  }
  if (process.platform === 'linux') {
    return probeLinuxZeroByteLock(lockPath, stat);
  }
  return { locked: true, pid: null, probeError: `Unsupported platform (${process.platform}) for DSH lock probe` };
}

export async function findDshLockStatus(dataDir, sessionId, { lockProbeImpl = defaultProbeZeroByteLock } = {}) {
  const sessionsDir = path.join(dataDir, 'sessions');
  if (!sessionsDir || !fs.existsSync(sessionsDir)) return { locked: false, pid: null, lockPath: null };
  const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId;
  let dirs;
  try {
    dirs = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return { locked: false, pid: null, lockPath: null };
  }
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    for (const candidateName of [bare, sessionId]) {
      const lockPath = path.join(sessionsDir, entry.name, candidateName, 'session.lock');
      let rawStat;
      try {
        rawStat = fs.lstatSync(lockPath);
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') continue;
        return { locked: true, pid: null, probeError: err?.message || 'Unreadable session.lock', lockPath };
      }
      if (rawStat.isSymbolicLink() || !rawStat.isFile()) {
        return { locked: true, pid: null, probeError: 'Refused symlink or non-regular session.lock', lockPath };
      }
      const safe = resolveSafeRealpath(sessionsDir, lockPath);
      if (!safe) {
        return { locked: true, pid: null, probeError: 'session.lock resolves outside sessions directory', lockPath };
      }
      try {
        const st = fs.lstatSync(safe, { bigint: true });
        if (!st.isFile()) {
          return { locked: true, pid: null, probeError: 'Refused non-regular session.lock', lockPath: safe };
        }
        if (st.size === 0n) {
          const probed = await lockProbeImpl(safe, st);
          if (probed?.locked) {
            return {
              locked: true,
              pid: probed.pid ?? null,
              ...(probed.probeError ? { probeError: probed.probeError } : {}),
              lockPath: safe,
            };
          }
          continue;
        }
        const rawText = readSmallRegularFileUtf8(safe, { maxBytes: 8192 });
        const parsed = JSON.parse(rawText);
        const pid = Number(parsed?.pid);
        if (!Number.isInteger(pid) || pid <= 0) {
          return { locked: true, pid: null, probeError: 'Malformed session.lock metadata', lockPath: safe };
        }
        if (pidAlive(pid)) {
          return { locked: true, pid, lockPath: safe };
        }
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        return { locked: true, pid: null, probeError: err?.message || 'Unreadable session.lock', lockPath: safe };
      }
    }
  }
  return { locked: false, pid: null, lockPath: null };
}

export function listDshSessions({ dataDir, cwd, limit = 15, DatabaseSync } = {}) {
  const dbPath = dshIndexPath(dataDir);
  const db = openReadOnlySqlite(dbPath, { rootDir: dataDir, DatabaseSync });
  if (!db) {
    return { target: 'dsh', count: 0, sessions: [], note: `DSH session index not found at ${dbPath}` };
  }
  try {
    const fetchLimit = cwd ? Math.min(limit * 10, 500) : limit;
    const rows = db
      .prepare(
        `SELECT id, cwd, created_at, parent_session, agent_preset, generation
         FROM persisted_sessions
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(fetchLimit);
    const sessions = [];
    for (const row of rows) {
      if (!matchesCwdFilter(row.cwd, cwd)) continue;
      sessions.push({
        id: row.id,
        title: row.agent_preset ? `dsh (${row.agent_preset})` : 'dsh session',
        status: 'idle',
        cwd: row.cwd || null,
        agent_preset: row.agent_preset || null,
        parent_session: row.parent_session || null,
        updated_at: toIsoOrNull(row.created_at),
      });
      if (sessions.length >= limit) break;
    }
    return { target: 'dsh', count: sessions.length, sessions };
  } finally {
    db.close();
  }
}

export function getDshSessionMeta({ dataDir, session_id, DatabaseSync } = {}) {
  const dbPath = dshIndexPath(dataDir);
  const db = openReadOnlySqlite(dbPath, { rootDir: dataDir, DatabaseSync });
  if (!db) return null;
  try {
    const row = db
      .prepare(
        `SELECT id, cwd, created_at, parent_session, agent_preset, generation
         FROM persisted_sessions
         WHERE id = ?`,
      )
      .get(session_id);
    if (!row) return null;
    return {
      id: row.id,
      cwd: row.cwd || null,
      agent_preset: row.agent_preset || null,
      parent_session: row.parent_session || null,
      created_at: toIsoOrNull(row.created_at),
    };
  } finally {
    db.close();
  }
}

export function readDshSession({ dataDir, session_id, lastN = 8, maxChars = 8000, scrubOpts = {}, DatabaseSync } = {}) {
  const dbPath = dshIndexPath(dataDir);
  const db = openReadOnlySqlite(dbPath, { rootDir: dataDir, DatabaseSync });
  if (!db) {
    return { exists: false, session: null, messages: [], transcript: '', lock: { locked: false, pid: null } };
  }
  try {
    const session = db
      .prepare(
        `SELECT id, cwd, created_at, parent_session, agent_preset, generation
         FROM persisted_sessions
         WHERE id = ?`,
      )
      .get(session_id);
    if (!session) {
      return { exists: false, session: null, messages: [], transcript: '', lock: { locked: false, pid: null } };
    }
    const sampleSize = Math.min(lastN * 3, 60);
    const rawDocs = db
      .prepare(
        `SELECT seq, type, surface, text, time
         FROM persisted_docs
         WHERE session_id = ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(session_id, sampleSize);

    const preferred = rawDocs.filter((d) => d.surface === 'current' || d.type === 'turn/end' || d.type === 'user/message');
    const selected = (preferred.length > 0 ? preferred : rawDocs).slice(0, lastN).reverse();
    const messages = selected.map((d) => ({
      seq: d.seq,
      role: d.type || 'doc',
      surface: d.surface || null,
      timestamp: toIsoOrNull(d.time),
      text: typeof d.text === 'string' ? d.text : '',
    }));
    return {
      exists: true,
      session: {
        id: session.id,
        cwd: session.cwd || null,
        agent_preset: session.agent_preset || null,
        parent_session: session.parent_session || null,
        created_at: toIsoOrNull(session.created_at),
      },
      messages,
      transcript: formatMessagesPreview(messages, { maxChars, scrubOpts }),
    };
  } finally {
    db.close();
  }
}
