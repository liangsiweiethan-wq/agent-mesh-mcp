import path from 'node:path';
import {
  formatMessagesPreview,
  matchesCwdFilter,
  openReadOnlySqlite,
  parseJsonLine,
  pidAlive,
  scrubThenTruncate,
  toIsoOrNull,
} from './cli-utils.mjs';

function zcodeDbPath(dataDir) {
  return path.join(dataDir, 'db', 'db.sqlite');
}

export function getZcodeLivePresence(db, sessionId) {
  if (!db || !sessionId) return [];
  const rows = db
    .prepare('SELECT session_id, owner_id, process_id FROM session_runtime_presence WHERE session_id = ?')
    .all(sessionId);
  return rows
    .filter((r) => pidAlive(r.process_id))
    .map((r) => ({ owner_id: r.owner_id, pid: Number(r.process_id) }));
}

export function checkZcodeLivePresence({ dataDir, session_id, DatabaseSync } = {}) {
  const db = openReadOnlySqlite(zcodeDbPath(dataDir), { rootDir: dataDir, DatabaseSync });
  if (!db) return [];
  try {
    return getZcodeLivePresence(db, session_id);
  } finally {
    db.close();
  }
}

export function listZcodeSessions({ dataDir, cwd, limit = 15, includeArchived = false, scrubOpts = {}, DatabaseSync } = {}) {
  const dbPath = zcodeDbPath(dataDir);
  const db = openReadOnlySqlite(dbPath, { rootDir: dataDir, DatabaseSync });
  if (!db) {
    return { target: 'zcode', count: 0, sessions: [], note: `ZCode database not found at ${dbPath}` };
  }
  try {
    // Only touch the lightweight `session` table here; never scan `message` or `part`.
    const fetchLimit = cwd ? Math.min(limit * 10, 500) : limit;
    const whereSql = includeArchived
      ? 'WHERE time_deleted IS NULL'
      : 'WHERE time_deleted IS NULL AND time_archived IS NULL';
    const rows = db
      .prepare(
        `SELECT id, title, directory, time_created, time_updated, time_archived, last_outcome
         FROM session
         ${whereSql}
         ORDER BY time_updated DESC
         LIMIT ?`,
      )
      .all(fetchLimit);

    const matched = [];
    for (const row of rows) {
      if (!matchesCwdFilter(row.directory, cwd)) continue;
      matched.push(row);
      if (matched.length >= limit) break;
    }

    const activeById = new Map();
    if (matched.length > 0) {
      const placeholders = matched.map(() => '?').join(', ');
      const pRows = db
        .prepare(`SELECT session_id, process_id FROM session_runtime_presence WHERE session_id IN (${placeholders})`)
        .all(...matched.map((r) => r.id));
      for (const p of pRows) {
        if (!pidAlive(p.process_id)) continue;
        const list = activeById.get(p.session_id) || [];
        list.push(Number(p.process_id));
        activeById.set(p.session_id, list);
      }
    }

    const sessions = matched.map((row) => {
      const activePids = activeById.get(row.id) || [];
      return {
        id: row.id,
        title: row.title ? scrubThenTruncate(row.title, { scrubOpts, maxChars: 120 }) : '(untitled)',
        status: activePids.length > 0 ? 'running' : 'idle',
        ...(activePids.length > 0 ? { active_pids: activePids } : {}),
        cwd: row.directory || null,
        archived: row.time_archived !== null && row.time_archived !== undefined,
        ...(row.last_outcome ? { last_outcome: row.last_outcome } : {}),
        updated_at: toIsoOrNull(row.time_updated),
      };
    });

    return { target: 'zcode', count: sessions.length, sessions };
  } finally {
    db.close();
  }
}

export function getZcodeSessionMeta({ dataDir, session_id, DatabaseSync } = {}) {
  const db = openReadOnlySqlite(zcodeDbPath(dataDir), { rootDir: dataDir, DatabaseSync });
  if (!db) return null;
  try {
    const row = db
      .prepare('SELECT id, directory, time_updated FROM session WHERE id = ? AND time_deleted IS NULL')
      .get(session_id);
    return row ? { id: row.id, cwd: row.directory || null, updated_at: toIsoOrNull(row.time_updated) } : null;
  } finally {
    db.close();
  }
}

export function readZcodeSession({ dataDir, session_id, lastN = 8, maxChars = 8000, scrubOpts = {}, DatabaseSync } = {}) {
  const dbPath = zcodeDbPath(dataDir);
  const db = openReadOnlySqlite(dbPath, { rootDir: dataDir, DatabaseSync });
  if (!db) {
    return { exists: false, session: null, livePresence: [], messages: [], transcript: '' };
  }
  try {
    const session = db
      .prepare(
        `SELECT id, title, directory, time_created, time_updated, time_archived, last_outcome
         FROM session
         WHERE id = ? AND time_deleted IS NULL`,
      )
      .get(session_id);
    if (!session) {
      return { exists: false, session: null, livePresence: [], messages: [], transcript: '' };
    }

    const livePresence = getZcodeLivePresence(db, session_id);
    // Strictly indexed via message_session_sequence_idx(session_id, sequence, time_created, id).
    const msgSample = Math.min(lastN * 4, 80);
    const rawMsgs = db
      .prepare(
        `SELECT id, sequence, time_created, time_updated, data
         FROM message
         WHERE session_id = ?
         ORDER BY sequence DESC
         LIMIT ?`,
      )
      .all(session_id, msgSample);

    // Strictly indexed via part_session_message_sequence_idx(session_id, message_id, sequence).
    const partStmt = db.prepare(
      `SELECT id, sequence, data
       FROM part
       WHERE session_id = ? AND message_id = ?
       ORDER BY sequence ASC
       LIMIT 40`,
    );

    const parsedMsgs = [];
    for (const m of rawMsgs) {
      const mData = parseJsonLine(m.data) || {};
      if (mData.metadata?.visibility === 'model-only') continue;
      const parts = partStmt.all(session_id, m.id);
      const texts = [];
      for (const p of parts) {
        const pData = parseJsonLine(p.data);
        if (!pData || pData.synthetic === true) continue;
        if (pData.type === 'text' && typeof pData.text === 'string' && pData.text.trim()) {
          texts.push(pData.text);
        } else if (pData.type === 'tool' || pData.type === 'tool-invocation') {
          texts.push(`[tool:${pData.tool || pData.name || 'call'}]`);
        }
      }
      const joined = texts.join('\n').trim();
      if (!joined) continue;
      parsedMsgs.push({
        seq: m.sequence,
        role: mData.role || 'message',
        timestamp: toIsoOrNull(mData.time?.created || m.time_created),
        text: joined,
      });
      if (parsedMsgs.length >= lastN) break;
    }

    parsedMsgs.reverse();
    return {
      exists: true,
      session: {
        id: session.id,
        title: session.title ? scrubThenTruncate(session.title, { scrubOpts, maxChars: 120 }) : '(untitled)',
        cwd: session.directory || null,
        archived: session.time_archived !== null && session.time_archived !== undefined,
        last_outcome: session.last_outcome || null,
        updated_at: toIsoOrNull(session.time_updated),
      },
      livePresence,
      messages: parsedMsgs,
      transcript: formatMessagesPreview(parsedMsgs, { maxChars, scrubOpts }),
    };
  } finally {
    db.close();
  }
}
