import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { scrubText } from '../guards.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const MAX_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_STORED_SCAN_ROWS = 25000;

function isSafeConvId(raw) {
  const s = String(raw || '');
  return CONV_ID_RE.test(s) && !s.includes('..');
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function normalizeTimestamp(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const isoLike = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const parsed = Date.parse(isoLike);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  return trimmed;
}

export function isPathEqualOrInside(child, parent) {
  if (!child || !parent || typeof child !== 'string' || typeof parent !== 'string') return false;
  const c = safeRealpath(child);
  const p = safeRealpath(parent);
  if (c === p) return true;
  const prefix = p.endsWith(path.sep) ? p : `${p}${path.sep}`;
  return c.startsWith(prefix);
}

export function matchesCwdFilter(sessionCwd, filterCwd) {
  if (!filterCwd || typeof filterCwd !== 'string') return true;
  if (!sessionCwd || typeof sessionCwd !== 'string') return false;
  return isPathEqualOrInside(sessionCwd, filterCwd);
}

export function findMatchingWorkspace(workspaces, filterCwd) {
  if (!Array.isArray(workspaces) || workspaces.length === 0) return null;
  if (!filterCwd || typeof filterCwd !== 'string') return workspaces[0] || null;
  const target = safeRealpath(filterCwd);
  let descendant = null;
  for (const ws of workspaces) {
    if (typeof ws !== 'string' || !ws) continue;
    if (safeRealpath(ws) === target) return ws;
    if (!descendant && isPathEqualOrInside(ws, filterCwd)) descendant = ws;
  }
  return descendant;
}

export function hasConversationStore(dataDir) {
  if (!dataDir || typeof dataDir !== 'string') return false;
  return fs.existsSync(path.join(dataDir, 'conversation_summaries.db')) || fs.existsSync(path.join(dataDir, 'brain'));
}

function parseWorkspaceUris(raw) {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const uri of arr) {
      if (typeof uri !== 'string' || !uri.startsWith('file://')) continue;
      try {
        out.push(fileURLToPath(uri));
      } catch {
        // skip malformed file URI
      }
    }
    return out;
  } catch {
    return [];
  }
}

function normalizeStoredRunState(status, notFullyIdle, { assumeIdleIfRunning = false } = {}) {
  const s = String(status || '').trim().toUpperCase();
  const looksRunning = s === 'CASCADE_RUN_STATUS_RUNNING' || s === 'RUN_STATE_RUNNING' || Number(notFullyIdle) === 1;
  if (looksRunning) return assumeIdleIfRunning ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING';
  if (s === 'CASCADE_RUN_STATUS_IDLE' || s === 'RUN_STATE_IDLE') return 'RUN_STATE_IDLE';
  return s || 'RUN_STATE_IDLE';
}

function getSummaryColumns(db) {
  try {
    return new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((r) => String(r.name)));
  } catch {
    return new Set();
  }
}

function buildSummarySelect(cols) {
  const pick = (name, fallback = "''") => (cols.has(name) ? name : `${fallback} AS ${name}`);
  return [
    pick('conversation_id'),
    pick('title'),
    pick('preview'),
    pick('step_count', '0'),
    pick('last_modified_time'),
    pick('workspace_uris'),
    pick('status'),
    pick('project_id'),
    pick('parent_conversation_id'),
    pick('not_fully_idle', '0'),
  ].join(', ');
}

function mapSummaryRow(row, { sourceLabel = 'cli', assumeIdleIfRunning = false, scrubOpts = {} } = {}) {
  const uris = parseWorkspaceUris(row.workspace_uris);
  // Scrub full title/preview BEFORE line-splitting or 80-char truncation so JSON secrets are never split open.
  const safeTitle = scrubText(String(row.title || ''), scrubOpts).trim();
  const safePreview = scrubText(String(row.preview || ''), scrubOpts).trim().split(/\r?\n/)[0]?.slice(0, 80) || '';
  return {
    id: String(row.conversation_id || ''),
    title: safeTitle || safePreview || '(untitled)',
    status: normalizeStoredRunState(row.status, row.not_fully_idle, { assumeIdleIfRunning }),
    source: sourceLabel,
    project_id: String(row.project_id || '').trim() || null,
    cwd: uris[0] || null,
    workspace_paths: uris,
    tags: [],
    step_count: Number(row.step_count) || 0,
    updated_at: normalizeTimestamp(row.last_modified_time),
  };
}

export function readStoredConversationsResult(
  dataDir,
  { cwd = '', limit = 15, sourceLabel = 'cli', assumeIdleIfRunning = false, scrubOpts = {}, includeWorkspaces = false } = {},
) {
  if (!dataDir || typeof dataDir !== 'string') return { available: false, ok: true, items: [], error: null };
  const dbPath = path.join(dataDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) {
    return { available: fs.existsSync(path.join(dataDir, 'brain')), ok: true, items: [], error: null };
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const cols = getSummaryColumns(db);
    if (!cols.has('conversation_id')) {
      return { available: true, ok: false, items: [], error: 'conversation_summaries table missing or unreadable' };
    }
    const whereParent = cols.has('parent_conversation_id')
      ? "WHERE (parent_conversation_id IS NULL OR parent_conversation_id = '')"
      : '';
    const orderBy = cols.has('last_modified_time') ? 'ORDER BY last_modified_time DESC' : '';
    const sql = `SELECT ${buildSummarySelect(cols)} FROM conversation_summaries ${whereParent} ${orderBy}`;
    const stmt = db.prepare(sql);
    const out = [];
    let scanned = 0;
    for (const row of stmt.iterate()) {
      scanned += 1;
      if (scanned > MAX_STORED_SCAN_ROWS) break;
      const item = mapSummaryRow(row, { sourceLabel, assumeIdleIfRunning, scrubOpts });
      if (!isSafeConvId(item.id)) continue;
      if (cwd) {
        const matchedWs = findMatchingWorkspace(item.workspace_paths, cwd);
        if (!matchedWs) continue;
        item.cwd = matchedWs;
      }
      if (includeWorkspaces) {
        out.push(item);
      } else {
        const { workspace_paths: _unused, ...clean } = item;
        out.push(clean);
      }
      if (out.length >= limit) break;
    }
    return { available: true, ok: true, items: out, error: null };
  } catch (err) {
    return { available: true, ok: false, items: [], error: String(err?.message || err) };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function listStoredConversations(dataDir, opts = {}) {
  return readStoredConversationsResult(dataDir, opts).items;
}

export function lookupConversationSummary(
  convId,
  dataDir,
  { sourceLabel = 'cli', assumeIdleIfRunning = false, scrubOpts = {} } = {},
) {
  const cid = String(convId || '');
  if (!dataDir || !isSafeConvId(cid)) return null;
  const dbPath = path.join(dataDir, 'conversation_summaries.db');
  if (fs.existsSync(dbPath)) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
      const cols = getSummaryColumns(db);
      if (cols.has('conversation_id')) {
        const row = db
          .prepare(`SELECT ${buildSummarySelect(cols)} FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`)
          .get(cid);
        if (row) {
          return mapSummaryRow(row, { sourceLabel, assumeIdleIfRunning, scrubOpts });
        }
      }
    } catch {
      // fall through to brain check
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }
  const brainDir = path.join(dataDir, 'brain', cid);
  if (fs.existsSync(brainDir)) {
    return {
      id: cid,
      title: '(untitled)',
      status: 'RUN_STATE_IDLE',
      source: sourceLabel,
      project_id: null,
      cwd: null,
      workspace_paths: [],
      tags: [],
      step_count: 0,
      updated_at: null,
    };
  }
  return null;
}

export function conversationExistsInStore(convId, dataDir) {
  return Boolean(lookupConversationSummary(convId, dataDir));
}

export function resolveProjectMatchForCwd(cwd, appDataDir) {
  if (!cwd || typeof cwd !== 'string') return null;
  const dbPath = path.join(appDataDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return null;
  const target = safeRealpath(cwd);
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const rows = db
      .prepare(
        `SELECT project_id, workspace_uris, MAX(last_modified_time) AS latest
         FROM conversation_summaries
         WHERE project_id != '' AND project_id != 'default-cli-project'
           AND parent_conversation_id = '' AND workspace_uris != ''
         GROUP BY project_id, workspace_uris`,
      )
      .all();
    const hits = [];
    for (const row of rows) {
      const pid = String(row.project_id || '').trim();
      if (!UUID_RE.test(pid)) continue;
      for (const rawWs of parseWorkspaceUris(row.workspace_uris)) {
        const ws = safeRealpath(rawWs);
        const exact = ws === target;
        const parent = !exact && isPathEqualOrInside(target, ws);
        if (exact || parent) {
          hits.push({ projectId: pid, exact, len: ws.length, latest: String(row.latest || '') });
        }
      }
    }
    hits.sort((a, b) => Number(b.exact) - Number(a.exact) || b.len - a.len || b.latest.localeCompare(a.latest));
    return hits[0] ? { projectId: hits[0].projectId, exact: hits[0].exact } : null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function resolveProjectIdForCwd(cwd, appDataDir) {
  return resolveProjectMatchForCwd(cwd, appDataDir)?.projectId || null;
}

export function lookupConversationWorkspaces(convId, appDataDir) {
  if (!appDataDir || !isSafeConvId(convId)) return [];
  const dbPath = path.join(appDataDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const row = db
      .prepare('SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1')
      .get(convId);
    return row?.workspace_uris ? parseWorkspaceUris(row.workspace_uris) : [];
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function lookupConversationWorkspace(convId, appDataDir) {
  return lookupConversationWorkspaces(convId, appDataDir)[0] || null;
}

function readTailUtf8(filePath, maxBytes = MAX_TAIL_BYTES) {
  const st = fs.statSync(filePath);
  if (st.size <= maxBytes) {
    return fs.readFileSync(filePath, 'utf8');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const start = Math.max(0, st.size - maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, start);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const firstNl = text.indexOf('\n');
    return firstNl === -1 ? '' : text.slice(firstNl + 1);
  } finally {
    fs.closeSync(fd);
  }
}

export function readRecentTranscriptSteps(appDataDir, conversationId, { lastN = 8, maxChars = 8000, scrubOpts = {} } = {}) {
  const cid = String(conversationId || '');
  if (!appDataDir || !isSafeConvId(cid)) return { exists: false, step_count: 0, steps: [] };

  const brainRoot = path.join(appDataDir, 'brain');
  const compactPath = path.join(brainRoot, cid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(compactPath)) return { exists: false, step_count: 0, steps: [] };

  try {
    const realBrain = fs.realpathSync(brainRoot);
    const realTarget = fs.realpathSync(compactPath);
    if (!isPathEqualOrInside(realTarget, realBrain) || realTarget === realBrain) {
      return { exists: false, step_count: 0, steps: [] };
    }
  } catch {
    return { exists: false, step_count: 0, steps: [] };
  }

  const lines = readTailUtf8(compactPath).split(/\r?\n/).filter((l) => l.trim());
  const parsed = [];
  let maxStep = 0;
  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== 'object') continue;
    if (typeof rec.step_index === 'number') maxStep = Math.max(maxStep, rec.step_index + 1);
    const type = rec.type || '';
    const source = rec.source || '';
    if (!['USER_INPUT', 'PLANNER_RESPONSE', 'ERROR'].includes(type)) continue;
    const content = typeof rec.content === 'string' ? rec.content.trim() : '';
    const tools = Array.isArray(rec.tool_calls) ? rec.tool_calls.map((t) => t?.name || t).filter(Boolean) : [];
    if (!content && tools.length === 0) continue;
    parsed.push({
      step: rec.step_index ?? parsed.length,
      role: source === 'USER' ? 'user' : type === 'ERROR' ? 'error' : 'assistant',
      type,
      ...(rec.model ? { model: rec.model } : {}),
      ...(tools.length ? { tools: tools.slice(0, 10) } : {}),
      content: scrubText(content, { ...scrubOpts, maxChars: 2200 }),
    });
  }

  const tail = parsed.slice(-lastN);
  while (JSON.stringify(tail).length > maxChars && tail.length > 1) {
    tail.shift();
  }
  return { exists: true, step_count: maxStep || lines.length, steps: tail };
}
