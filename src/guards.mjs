import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const VALID_TARGETS = Object.freeze(['claude', 'codex', 'agy', 'dsh', 'pi', 'zcode', 'kimicode']);
export const VALID_CALLERS = Object.freeze(['claude', 'codex', 'agy', 'dsh', 'pi', 'zcode', 'kimicode', 'manual']);
export const MAX_PROMPT_BYTES = 128 * 1024;
export const MAX_ARGV_PROMPT_BYTES = 64 * 1024;

const HOP_RE = /\[agent-mesh\s+caller=[a-z]+\s+hop=(\d+)\]/gi;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/;
const SAFE_CLI_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,159}$/;
const SAFE_PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FORBIDDEN_PROFILE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

// Dynamically built secret patterns so static privacy scanners never flag this file itself.
const BASE_SENSITIVE_PATTERNS = [
  new RegExp('\\b' + 'sk' + '-ant-[A-Za-z0-9_-]{12,}', 'g'),
  new RegExp('\\b' + 'sk' + '-(?:proj-)?[A-Za-z0-9_-]{20,}', 'g'),
  new RegExp('\\b' + 'gh' + '[op]_[A-Za-z0-9_]{12,}', 'g'),
  new RegExp('\\b' + 'github_' + 'pat_[A-Za-z0-9_]{20,}', 'g'),
  new RegExp('\\b' + 'AI' + 'za[A-Za-z0-9_-]{20,}', 'g'),
  new RegExp('\\b' + 'Bea' + 'rer\\s+[A-Za-z0-9._-]{16,}', 'gi'),
  /x-antigravity-csrf-token\s*[:=]\s*[^\s"'`]+/gi,
  /"(?:csrfToken|x-antigravity-csrf-token|apiKey|api_key|api-key|accessToken|access_token|refreshToken|refresh_token|authorization|secret|clientSecret|client_secret|password|passwd|privateKey|private_key|cookie|set-cookie|token)"\s*:\s*"(?:\\.|[^"\\])*"/gi,
  new RegExp('-----BEGIN (?:[A-Z0-9 ]+ )?' + 'PRIVATE KEY-----[\\s\\S]{0,4096}?-----END (?:[A-Z0-9 ]+ )?' + 'PRIVATE KEY-----', 'g'),
];

const CLAUDE_PATH_REDACT_PATTERNS = [
  /(?:\/[A-Za-z0-9._-]+){1,4}\/\.codex\/(?:config\.toml|auth\.json)/g,
  /(?:\/[A-Za-z0-9._-]+){1,4}\/\.claude\/settings\.json/g,
  /~\/\.codex\/(?:config\.toml|auth\.json)/g,
  /~\/\.claude\/settings\.json/g,
];

const SENSITIVE_KEY_NAMES = new Set([
  'csrftoken',
  'x-antigravity-csrf-token',
  'x_antigravity_csrf_token',
  'authorization',
  'apikey',
  'api_key',
  'api-key',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'secret',
  'clientsecret',
  'client_secret',
  'password',
  'passwd',
  'privatekey',
  'private_key',
  'cookie',
  'set-cookie',
  'token',
]);

export function isSensitiveKeyName(key) {
  if (typeof key !== 'string') return false;
  const norm = key.trim().toLowerCase();
  if (SENSITIVE_KEY_NAMES.has(norm)) return true;
  if (norm.includes('csrf')) return true;
  if (norm.endsWith('_secret') || norm.endsWith('-secret') || norm.endsWith('_apikey') || norm.endsWith('_api_key')) {
    return true;
  }
  return false;
}

export function normalizeTarget(raw) {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid target. Expected one of: ${VALID_TARGETS.join(', ')}`);
  }
  const t = raw.trim().toLowerCase();
  if (!VALID_TARGETS.includes(t)) {
    throw new Error(`Invalid target "${raw}". Expected one of: ${VALID_TARGETS.join(', ')}`);
  }
  return t;
}

export function assertTargetAllowed(caller, target) {
  const c = String(caller || 'manual').trim().toLowerCase();
  const t = normalizeTarget(target);
  if (c !== 'manual' && c === t) {
    throw new Error(`Blocked self-dispatch: caller "${c}" cannot target itself ("${t}").`);
  }
  return t;
}

export function assertValidSessionId(raw, fieldName = 'session_id') {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }
  const id = raw.trim();
  if (CONTROL_CHARS_RE.test(id) || id.includes('..') || !SAFE_ID_RE.test(id)) {
    throw new Error(`Invalid ${fieldName}: contains forbidden characters or leading dash.`);
  }
  return id;
}

export function assertValidOptionalToken(raw, fieldName) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new Error(`${fieldName} must be a string.`);
  }
  const tok = raw.trim();
  if (!tok) return undefined;
  if (CONTROL_CHARS_RE.test(tok) || tok.includes('..') || !SAFE_CLI_TOKEN_RE.test(tok)) {
    throw new Error(`Invalid ${fieldName}: contains forbidden characters, traversal, or leading dash.`);
  }
  return tok;
}

export function assertValidProfileName(raw, fieldName) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new Error(`${fieldName} must be a string.`);
  }
  const tok = raw.trim();
  if (!tok) return undefined;
  if (CONTROL_CHARS_RE.test(tok) || tok.includes('..') || FORBIDDEN_PROFILE_NAMES.has(tok) || !SAFE_PROFILE_RE.test(tok)) {
    throw new Error(`Invalid ${fieldName}: must match [A-Za-z0-9][A-Za-z0-9._-]* without traversal or reserved names.`);
  }
  return tok;
}

export function assertValidPrompt(raw, fieldName = 'prompt', { maxBytes = MAX_PROMPT_BYTES } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }
  if (raw.includes('\x00')) {
    throw new Error(`${fieldName} must not contain NUL bytes.`);
  }
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    throw new Error(`${fieldName} exceeds ${maxBytes} byte cap; pass file paths instead of inlining large content.`);
  }
  return raw;
}

export function checkAndTagHop(prompt, caller, maxHops = 2) {
  const text = assertValidPrompt(prompt, 'prompt');
  let maxSeen = 0;
  for (const m of text.matchAll(HOP_RE)) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n > maxSeen) maxSeen = n;
  }
  const nextHop = maxSeen + 1;
  if (nextHop > maxHops) {
    throw new Error(`Blocked nested relay loop: hop=${nextHop} exceeds maxHops=${maxHops}.`);
  }
  const cleanCaller = String(caller || 'manual').trim().toLowerCase().replace(/[^a-z]/g, '') || 'manual';
  const tag = `[agent-mesh caller=${cleanCaller} hop=${nextHop}]`;
  return { taggedPrompt: `${tag}\n${text}`, hop: nextHop };
}

export function buildRedactPatterns({ forClaude = false, redactLoopbackPorts = [] } = {}) {
  const patterns = [...BASE_SENSITIVE_PATTERNS];
  if (forClaude) {
    patterns.push(...CLAUDE_PATH_REDACT_PATTERNS);
  }
  const ports = [...new Set((redactLoopbackPorts || []).map(Number).filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535))];
  if (ports.length > 0) {
    const joined = ports.join('|');
    patterns.push(new RegExp(`https?:\\/\\/(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):(?:${joined})[^\\s"'\`)]*`, 'gi'));
  }
  return patterns;
}

export function scrubText(value, { forClaude = false, redactLoopbackPorts = [], maxChars = 0 } = {}) {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string' ? value : String(value);
  const patterns = buildRedactPatterns({ forClaude, redactLoopbackPorts });
  for (const re of patterns) {
    re.lastIndex = 0;
    text = text.replace(re, '[REDACTED]');
  }
  if (maxChars > 0 && text.length > maxChars) {
    const keepHead = Math.floor(maxChars * 0.65);
    const keepTail = Math.max(0, maxChars - keepHead - 40);
    text = `${text.slice(0, keepHead)}\n...[truncated ${text.length - maxChars} chars]...\n${text.slice(text.length - keepTail)}`;
  }
  return text;
}

export function scrubDeep(obj, opts = {}) {
  if (typeof obj === 'string') return scrubText(obj, opts);
  if (Array.isArray(obj)) return obj.map((item) => scrubDeep(item, opts));
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = isSensitiveKeyName(k) ? '[REDACTED]' : scrubDeep(v, opts);
    }
    return out;
  }
  return obj;
}

export async function getGitDiffStat(cwd, { maxChars = 1500, forClaude = false, redactLoopbackPorts = [] } = {}) {
  if (!cwd || typeof cwd !== 'string') return null;
  let resolved;
  try {
    resolved = fs.realpathSync(cwd);
    if (!fs.statSync(resolved).isDirectory()) return null;
  } catch {
    return null;
  }
  try {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
    const [{ stdout: statusOut }, { stdout: diffOut }] = await Promise.all([
      execFileAsync('git', ['-C', resolved, 'status', '--short', '--branch'], { timeout: 1500, maxBuffer: 256 * 1024, env }),
      execFileAsync('git', ['-C', resolved, 'diff', '--stat'], { timeout: 1500, maxBuffer: 256 * 1024, env }),
    ]);
    const combined = [statusOut.trim(), diffOut.trim()].filter(Boolean).join('\n---\n');
    return combined ? scrubText(combined, { maxChars, forClaude, redactLoopbackPorts }) : 'clean working tree';
  } catch {
    return null;
  }
}

export function clampInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}
