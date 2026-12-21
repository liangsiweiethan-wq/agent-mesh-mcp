import fs from 'node:fs';
import path from 'node:path';
import {
  formatMessagesPreview,
  matchesCwdFilter,
  openReadOnlySqlite,
  parseJsonLine,
  pidAlive,
  readBoundedTail,
  readSmallRegularFileUtf8,
  resolveSafeRealpath,
  scrubThenTruncate,
  splitLfLines,
  summarizeContentBlocks,
  toIsoOrNull,
} from './cli-utils.mjs';

function kimiIndexPath(dataDir) {
  return path.join(dataDir, 'database', 'session-index-v5.sqlite');
}

export function checkKimiLock(dataDir, sessionId) {
  const locksRoot = path.join(dataDir, 'locks', 'sessions');
  const lockPath = path.join(locksRoot, `${sessionId}.lock`);
  let rawStat;
  try {
    rawStat = fs.lstatSync(lockPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { locked: false, pid: null, client: null };
    }
    return { locked: true, pid: null, client: null, probeError: err?.message || 'Unreadable Kimi lock file' };
  }
  if (rawStat.isSymbolicLink() || !rawStat.isFile()) {
    return { locked: true, pid: null, client: null, probeError: 'Refused symlink or non-regular Kimi lock file' };
  }
  const safe = resolveSafeRealpath(locksRoot, lockPath);
  if (!safe) {
    return { locked: true, pid: null, client: null, probeError: 'Kimi lock file resolves outside locks directory' };
  }
  try {
    const raw = readSmallRegularFileUtf8(safe, { maxBytes: 8192 });
    const parsed = parseJsonLine(raw);
    const pid = Number(parsed?.pid);
    if (!parsed || !Number.isInteger(pid) || pid <= 0) {
      return { locked: true, pid: null, client: null, probeError: 'Unparsable Kimi lock metadata' };
    }
    if (pidAlive(pid)) {
      return {
        locked: true,
        pid,
        client: parsed.clientDisplayName || parsed.clientIdentity || null,
      };
    }
    return { locked: false, pid: null, client: null };
  } catch (err) {
    if (err?.code === 'ENOENT') return { locked: false, pid: null, client: null };
    return { locked: true, pid: null, client: null, probeError: err?.message || 'Unreadable Kimi lock file' };
  }
}

function locateWireFile(dataDir, projectId, sessionId) {
  const sessionsRoot = path.join(dataDir, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return null;
  if (projectId) {
    const direct = path.join(sessionsRoot, projectId, sessionId, 'agents', 'main', 'wire.jsonl');
    const safe = resolveSafeRealpath(sessionsRoot, direct);
    if (safe) return { sessionsRoot, wirePath: safe };
  }
  let wdEntries;
  try {
    wdEntries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const wd of wdEntries) {
    if (!wd.isDirectory() || wd.isSymbolicLink() || wd.name.startsWith('.')) continue;
    const candidate = path.join(sessionsRoot, wd.name, sessionId, 'agents', 'main', 'wire.jsonl');
    const safe = resolveSafeRealpath(sessionsRoot, candidate);
    if (safe) return { sessionsRoot, wirePath: safe };
  }
  return null;
}

export function listKimiSessions({ dataDir, cwd, limit = 15, includeArchived = false, scrubOpts = {}, DatabaseSync } = {}) {
  const dbPath = kimiIndexPath(dataDir);
  const db = openReadOnlySqlite(dbPath, { rootDir: dataDir, DatabaseSync });
  if (!db) {
    return { target: 'kimicode', count: 0, sessions: [], note: `Kimi session index not found at ${dbPath}` };
  }
  try {
    const fetchLimit = cwd ? Math.min(limit * 10, 500) : limit;
    const sql = includeArchived
      ? `SELECT id, created_at, updated_at, archived, parent_id, project_id, cwd, title, client_kind
         FROM session_summary
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`
      : `SELECT id, created_at, updated_at, archived, parent_id, project_id, cwd, title, client_kind
         FROM session_summary
         WHERE archived = 0
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`;
    const rows = db.prepare(sql).all(fetchLimit);
    const sessions = [];
    for (const row of rows) {
      if (!matchesCwdFilter(row.cwd, cwd)) continue;
      const lock = checkKimiLock(dataDir, row.id);
      sessions.push({
        id: row.id,
        title: row.title ? scrubThenTruncate(row.title, { scrubOpts, maxChars: 120 }) : '(untitled)',
        status: lock.locked ? 'running' : 'idle',
        ...(lock.locked && lock.pid ? { active_pid: lock.pid } : {}),
        ...(lock.probeError ? { lock_probe_error: lock.probeError } : {}),
        cwd: row.cwd || null,
        archived: Boolean(row.archived),
        project_id: row.project_id || null,
        updated_at: toIsoOrNull(row.updated_at),
      });
      if (sessions.length >= limit) break;
    }
    return { target: 'kimicode', count: sessions.length, sessions };
  } finally {
    db.close();
  }
}

export function getKimiSessionMeta({ dataDir, session_id, DatabaseSync } = {}) {
  const dbPath = kimiIndexPath(dataDir);
  const db = openReadOnlySqlite(dbPath, { rootDir: dataDir, DatabaseSync });
  let session = null;
  if (db) {
    try {
      session = db
        .prepare(
          `SELECT id, created_at, updated_at, archived, parent_id, project_id, cwd, title, client_kind
           FROM session_summary
           WHERE id = ?`,
        )
        .get(session_id) || null;
    } finally {
      db.close();
    }
  }
  if (session) {
    return { exists: true, id: session.id, cwd: session.cwd || null, project_id: session.project_id || null };
  }
  const located = locateWireFile(dataDir, null, session_id);
  return located ? { exists: true, id: session_id, cwd: null, project_id: null } : null;
}

export function readKimiSession({ dataDir, session_id, lastN = 8, maxChars = 8000, scrubOpts = {}, DatabaseSync } = {}) {
  const dbPath = kimiIndexPath(dataDir);
  const db = openReadOnlySqlite(dbPath, { rootDir: dataDir, DatabaseSync });
  let session = null;
  if (db) {
    try {
      session = db
        .prepare(
          `SELECT id, created_at, updated_at, archived, parent_id, project_id, cwd, title, client_kind
           FROM session_summary
           WHERE id = ?`,
        )
        .get(session_id) || null;
    } finally {
      db.close();
    }
  }

  const located = locateWireFile(dataDir, session?.project_id || null, session_id);
  const lock = checkKimiLock(dataDir, session_id);
  if (!session && !located) {
    return { exists: false, session: null, lock, messages: [], transcript: '' };
  }

  const messages = [];
  let lastTurnReason = null;
  if (located) {
    const tail = readBoundedTail(located.wirePath, { rootDir: located.sessionsRoot, maxBytes: 2 * 1024 * 1024 });
    const lines = splitLfLines(tail.text);
    for (const line of lines) {
      const rec = parseJsonLine(line);
      if (!rec) continue;
      if (rec.type === 'context.append_message' && rec.message) {
        if (rec.message.origin?.kind === 'injection') continue;
        const txt = summarizeContentBlocks(rec.message.content).trim();
        if (!txt) continue;
        messages.push({ role: rec.message.role || 'message', timestamp: toIsoOrNull(rec.time), text: txt });
      } else if (rec.type === 'context.append_loop_event' && rec.event) {
        const ev = rec.event;
        if (ev.type === 'content.part' && ev.part?.type === 'text' && typeof ev.part.text === 'string' && ev.part.text.trim()) {
          messages.push({ role: 'assistant', timestamp: toIsoOrNull(rec.time), text: ev.part.text });
        } else if (ev.type === 'tool.call') {
          messages.push({ role: 'tool', timestamp: toIsoOrNull(rec.time), text: `[tool:${ev.name || 'call'}]` });
        }
      } else if (rec.type === 'turn.ended' && rec.reason) {
        lastTurnReason = String(rec.reason);
      }
    }
  }

  const recent = messages.slice(-lastN);
  return {
    exists: true,
    session: session
      ? {
          id: session.id,
          title: session.title ? scrubThenTruncate(session.title, { scrubOpts, maxChars: 120 }) : '(untitled)',
          cwd: session.cwd || null,
          archived: Boolean(session.archived),
          project_id: session.project_id || null,
          updated_at: toIsoOrNull(session.updated_at),
          ...(lastTurnReason ? { last_turn_reason: lastTurnReason } : {}),
        }
      : { id: session_id, cwd: null, ...(lastTurnReason ? { last_turn_reason: lastTurnReason } : {}) },
    lock,
    messages: recent,
    transcript: formatMessagesPreview(recent, { maxChars, scrubOpts }),
  };
}
