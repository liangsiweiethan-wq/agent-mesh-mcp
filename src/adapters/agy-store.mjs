import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { scrubText } from '../guards.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONV_ID_RE = /^[A-Za-z0-9_-]{4,120}$/;
const MAX_TAIL_BYTES = 2 * 1024 * 1024;

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function resolveProjectIdForCwd(cwd, appDataDir) {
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
      let uris;
      try {
        uris = JSON.parse(row.workspace_uris);
      } catch {
        continue;
      }
      if (!Array.isArray(uris)) continue;
      for (const uri of uris) {
        if (typeof uri !== 'string' || !uri.startsWith('file://')) continue;
        let ws;
        try {
          ws = safeRealpath(fileURLToPath(uri));
        } catch {
          continue;
        }
        const exact = ws === target;
        const parent = target.startsWith(`${ws}${path.sep}`);
        if (exact || parent) {
          hits.push({ projectId: pid, exact, len: ws.length, latest: String(row.latest || '') });
        }
      }
    }
    hits.sort((a, b) => Number(b.exact) - Number(a.exact) || b.len - a.len || b.latest.localeCompare(a.latest));
    return hits[0]?.projectId || null;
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

export function lookupConversationWorkspace(convId, appDataDir) {
  if (!CONV_ID_RE.test(String(convId || ''))) return null;
  const dbPath = path.join(appDataDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const row = db
      .prepare('SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1')
      .get(convId);
    if (!row?.workspace_uris) return null;
    const uris = JSON.parse(row.workspace_uris);
    if (Array.isArray(uris) && typeof uris[0] === 'string' && uris[0].startsWith('file://')) {
      return fileURLToPath(uris[0]);
    }
    return null;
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

export function readRecentTranscriptSteps(appDataDir, conversationId, { lastN = 8, maxChars = 8000 } = {}) {
  const cid = String(conversationId || '');
  if (!CONV_ID_RE.test(cid)) return { exists: false, step_count: 0, steps: [] };

  const brainRoot = path.join(appDataDir, 'brain');
  const compactPath = path.join(brainRoot, cid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(compactPath)) return { exists: false, step_count: 0, steps: [] };

  try {
    const realBrain = fs.realpathSync(brainRoot);
    const realTarget = fs.realpathSync(compactPath);
    if (!realTarget.startsWith(`${realBrain}${path.sep}`)) {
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
      content: scrubText(content, { maxChars: 2200 }),
    });
  }

  const tail = parsed.slice(-lastN);
  while (JSON.stringify(tail).length > maxChars && tail.length > 1) {
    tail.shift();
  }
  return { exists: true, step_count: maxStep || lines.length, steps: tail };
}
