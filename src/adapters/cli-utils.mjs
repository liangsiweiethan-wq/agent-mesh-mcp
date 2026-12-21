import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import { StringDecoder } from 'node:string_decoder';
import { scrubText } from '../guards.mjs';

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;
const SCRIPT_EXT_RE = /\.(?:cjs|js|mjs)$/i;
export const TEMP_JOB_ID_RE = /^job_[0-9a-f]{12}$/;

export function isTempJobId(id) {
  return typeof id === 'string' && TEMP_JOB_ID_RE.test(id);
}

export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function isPathInside(rootReal, candidateReal) {
  if (!rootReal || !candidateReal) return false;
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

export function resolveSafeRealpath(rootDir, targetPath) {
  if (!rootDir || !targetPath) return null;
  try {
    const rootReal = fs.realpathSync(rootDir);
    const targetReal = fs.realpathSync(targetPath);
    return isPathInside(rootReal, targetReal) ? targetReal : null;
  } catch {
    return null;
  }
}

export function openReadOnlySqlite(dbPath, { rootDir = '', DatabaseSync = NodeDatabaseSync } = {}) {
  let realDb;
  let fd = null;
  try {
    fd = fs.openSync(dbPath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refused non-file SQLite database: ${dbPath}`);
    }
    realDb = fs.realpathSync(dbPath);
    if (rootDir) {
      const rootReal = fs.realpathSync(rootDir);
      if (!isPathInside(rootReal, realDb)) {
        throw new Error(`Refused SQLite path outside data root: ${dbPath}`);
      }
    }
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (err?.code === 'ELOOP') throw new Error(`Refused symlink SQLite database: ${dbPath}`);
    throw err;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  const db = new DatabaseSync(realDb, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000; PRAGMA query_only = ON;');
  } catch {
    // Older/mock SQLite implementations may skip pragmas.
  }
  return db;
}

export function readBoundedTail(filePath, { rootDir = '', maxBytes = 2 * 1024 * 1024 } = {}) {
  const safePath = rootDir ? resolveSafeRealpath(rootDir, filePath) : fs.realpathSync(filePath);
  if (!safePath) return { text: '', truncated: false, size: 0 };
  const fd = fs.openSync(safePath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { text: '', truncated: false, size: 0 };
    const size = st.size;
    const readLen = Math.min(size, maxBytes);
    const offset = Math.max(0, size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    let total = 0;
    while (total < readLen) {
      const n = fs.readSync(fd, buf, total, readLen - total, offset + total);
      if (n === 0) break;
      total += n;
    }
    let text = buf.subarray(0, total).toString('utf8');
    const truncated = offset > 0;
    if (truncated) {
      const nl = text.indexOf('\n');
      text = nl === -1 ? '' : text.slice(nl + 1);
    }
    return { text, truncated, size };
  } finally {
    fs.closeSync(fd);
  }
}

export function readSmallRegularFileUtf8(filePath, { maxBytes = 8192 } = {}) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      const err = new Error(`Refused non-regular file: ${filePath}`);
      err.code = 'ENOTFILE';
      throw err;
    }
    if (st.size > maxBytes) {
      const err = new Error(`Refused oversized file (${st.size} > ${maxBytes}): ${filePath}`);
      err.code = 'EFBIG';
      throw err;
    }
    const buf = Buffer.allocUnsafe(st.size);
    let total = 0;
    while (total < st.size) {
      const n = fs.readSync(fd, buf, total, st.size - total, total);
      if (n === 0) break;
      total += n;
    }
    return buf.subarray(0, total).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function readFirstLine(filePath, { rootDir = '', maxBytes = 16384 } = {}) {
  const safePath = rootDir ? resolveSafeRealpath(rootDir, filePath) : fs.realpathSync(filePath);
  if (!safePath) return '';
  const fd = fs.openSync(safePath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return '';
    const buf = Buffer.allocUnsafe(Math.min(st.size, maxBytes));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const raw = buf.subarray(0, n).toString('utf8');
    const nl = raw.indexOf('\n');
    const line = nl === -1 ? raw : raw.slice(0, nl);
    return line.endsWith('\r') ? line.slice(0, -1) : line;
  } finally {
    fs.closeSync(fd);
  }
}

// Strict LF-only splitter so U+2028/U+2029 inside JSON strings never split records.
export function splitLfLines(text) {
  if (!text) return [];
  const raw = text.split('\n');
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const line = raw[i].endsWith('\r') ? raw[i].slice(0, -1) : raw[i];
    if (line.trim()) out.push(line);
  }
  return out;
}

export function createLfLineDecoder(onLine) {
  const utf8 = new StringDecoder('utf8');
  let carry = '';
  return {
    push(chunk) {
      carry += typeof chunk === 'string' ? chunk : utf8.write(chunk);
      let start = 0;
      while (true) {
        const nl = carry.indexOf('\n', start);
        if (nl === -1) break;
        const line = nl > start && carry[nl - 1] === '\r' ? carry.slice(start, nl - 1) : carry.slice(start, nl);
        start = nl + 1;
        if (line.trim()) onLine(line);
      }
      if (start > 0) carry = carry.slice(start);
    },
    flush() {
      carry += utf8.end();
      const rem = carry.endsWith('\r') ? carry.slice(0, -1) : carry;
      carry = '';
      if (rem.trim()) onLine(rem);
    },
  };
}

export function parseJsonLine(line) {
  if (!line || typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function buildCliChildEnv(extraEnv = {}) {
  const env = { ...process.env };
  delete env.CODEX_SHELL;
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v === undefined || v === null) delete env[k];
    else env[k] = String(v);
  }
  return env;
}

export function resolveCommandAndArgs(bin, args = []) {
  const cleanBin = String(bin || '').trim();
  if (SCRIPT_EXT_RE.test(cleanBin)) {
    return { command: process.execPath, args: [cleanBin, ...args] };
  }
  return { command: cleanBin, args: [...args] };
}

export function matchesCwdFilter(sessionCwd, filterCwd) {
  if (!filterCwd || typeof filterCwd !== 'string' || !filterCwd.trim()) return true;
  if (!sessionCwd || typeof sessionCwd !== 'string') return false;
  const normFilter = path.resolve(filterCwd);
  const normSession = path.resolve(sessionCwd);
  return normSession === normFilter || normSession.startsWith(`${normFilter}${path.sep}`);
}

export function summarizeContentBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim()) parts.push(block);
    } else if (block && typeof block === 'object') {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text);
      } else if (block.type === 'toolCall' || block.type === 'tool_use') {
        parts.push(`[tool:${block.name || 'call'}]`);
      } else if (block.type === 'tool_result' && typeof block.content === 'string') {
        parts.push(block.content);
      }
    }
  }
  return parts.join('\n');
}

export function scrubThenTruncate(value, { scrubOpts = {}, maxChars = 0 } = {}) {
  return scrubText(value, { ...scrubOpts, maxChars });
}

export function appendScrubbedTail(existing, chunk, { maxChars = 8000, scrubOpts = {} } = {}) {
  if (!chunk) return existing || '';
  const combined = scrubText(`${existing || ''}${chunk}`, scrubOpts);
  return maxChars > 0 && combined.length > maxChars ? combined.slice(-maxChars) : combined;
}

export function scrubAndTail(value, { maxChars = 24000, scrubOpts = {} } = {}) {
  const scrubbed = scrubText(value || '', scrubOpts);
  return maxChars > 0 && scrubbed.length > maxChars ? scrubbed.slice(-maxChars) : scrubbed;
}

export function toIsoOrNull(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  const str = String(raw);
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : str;
}

export function extractSessionIdFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const candidates = [
    ev.session_id,
    ev.sessionId,
    ev.session?.id,
    ev.data?.session_id,
    ev.data?.sessionId,
    ev.payload?.session_id,
    ev.payload?.sessionId,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return null;
}

export function extractAssistantTextFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return '';
  if (typeof ev.role === 'string' && ev.role !== 'assistant') return '';
  if (typeof ev.delta === 'string') return ev.delta;
  if (typeof ev.text === 'string') return ev.text;
  if (typeof ev.response === 'string') return ev.response;
  if (typeof ev.result === 'string') return ev.result;
  if (typeof ev.content === 'string') return ev.content;
  if (Array.isArray(ev.content)) return summarizeContentBlocks(ev.content);
  if (ev.message?.role === 'assistant') return summarizeContentBlocks(ev.message.content);
  if (ev.part?.type === 'text' && typeof ev.part.text === 'string') return ev.part.text;
  return '';
}

export function formatMessagesPreview(messages, { maxChars = 8000, scrubOpts = {} } = {}) {
  const lines = [];
  for (const m of messages || []) {
    const role = m.role || m.type || 'msg';
    const ts = m.timestamp ? ` ${m.timestamp}` : '';
    const body = scrubThenTruncate(m.text || '', { scrubOpts, maxChars: 0 }).trim();
    if (!body) continue;
    lines.push(`[${role}${ts}] ${body}`);
  }
  return scrubThenTruncate(lines.join('\n\n'), { scrubOpts, maxChars });
}
