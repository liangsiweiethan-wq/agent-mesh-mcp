#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALWAYS_SKIP_DIRS = new Set(['.git', 'node_modules']);

const LINE_RULES = [
  { rule: 'hardcoded-user-path', re: new RegExp('(?<![A-Za-z0-9_.-])' + ['', 'Users', ''].join('\\/')), detail: 'Hardcoded macOS user path detected' },
  { rule: 'hardcoded-user-path', re: new RegExp('[A-Za-z]:\\\\+' + 'Users' + '\\\\+', 'i'), detail: 'Hardcoded Windows user path detected' },
  { rule: 'hardcoded-user-path', re: new RegExp('(?<![A-Za-z0-9_.-])' + ['', 'home', '[a-z]'].join('\\/')), detail: 'Hardcoded Linux home path detected' },
  { rule: 'secret-token', re: new RegExp('\\b' + 'sk' + '-(?:proj-|ant-)?[A-Za-z0-9]{16,}'), detail: 'Potential API secret key detected' },
  { rule: 'secret-token', re: new RegExp('\\b' + 'gh' + 'o_[A-Za-z0-9_]{12,}'), detail: 'Potential GitHub OAuth token detected' },
  { rule: 'secret-token', re: new RegExp('\\b' + 'gh' + 'p_[A-Za-z0-9_]{12,}'), detail: 'Potential GitHub personal access token detected' },
  { rule: 'secret-token', re: new RegExp('\\b' + 'github_' + 'pat_[A-Za-z0-9_]{20,}'), detail: 'Potential GitHub fine-grained PAT detected' },
  { rule: 'secret-token', re: new RegExp('\\b' + 'AI' + 'za[A-Za-z0-9_-]{20,}'), detail: 'Potential Google API key detected' },
  { rule: 'secret-token', re: new RegExp('\\b' + 'Bea' + 'rer\\s+[A-Za-z0-9._-]{20,}'), detail: 'Potential Bearer authorization token detected' },
  { rule: 'secret-token', re: new RegExp('-----BEGIN (?:[A-Z0-9 ]+ )?' + 'PRIVATE KEY-----'), detail: 'Potential private key block detected' },
  { rule: 'private-tailscale-cidr', re: new RegExp('100\\.64\\.0\\.0/10|\\*\\.ts\\.net'), detail: 'Private Tailscale CIDR/suffix detected' },
];

const UNSAFE_CODE_RULES = [
  { rule: 'unsafe-eval', re: new RegExp('\\b' + 'ev' + 'al\\s*\\('), detail: 'Forbidden dynamic eval call in code' },
  { rule: 'unsafe-eval', re: new RegExp('\\bnew\\s+' + 'Func' + 'tion\\s*\\('), detail: 'Forbidden Function constructor in code' },
  { rule: 'unsafe-dom-sink', re: new RegExp('\\b' + 'inner' + 'HTML\\b'), detail: 'Forbidden DOM HTML sink in code' },
];

const IPV4_RE = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;
const UUID_RE = new RegExp('\\b[0-9a-f]{8}-[0-9a-f]{4}-' + '[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\b', 'gi');
const SYNTHETIC_UUID_PREFIXES = [
  '00000000-', '11111111-', '22222222-', '33333333-', '44444444-',
  '55555555-', '99999999-', 'aaaaaaaa-', 'deadbeef-', 'ffffffff-',
  '258eafa5-', // RFC 6455 WebSocket handshake GUID
];
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g;
const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  'example.com', 'example.org', 'example.net', 'example.edu',
  'localhost', 'localhost.localdomain', 'invalid', 'test', 'users.noreply.github.com',
]);

function isAllowedIpv4(a, b, c, d) {
  if ([a, b, c, d].some((n) => n > 255)) return true;
  if (a === 127 && b === 0 && c === 0 && d === 1) return true;
  if (a === 0 && b === 0 && c === 0 && d === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function isPlaceholderEmailDomain(domain) {
  const lower = String(domain || '').toLowerCase();
  if (PLACEHOLDER_EMAIL_DOMAINS.has(lower)) return true;
  return lower.endsWith('.example.com') || lower.endsWith('.example') || lower.endsWith('.invalid') || lower.endsWith('.localhost');
}

export function hasForbiddenArtifactName(relPosix, { includeLogs = false } = {}) {
  const norm = String(relPosix || '').split('\\').join('/').toLowerCase();
  const base = norm.split('/').pop();
  if (!base) return false;
  if (base === '.env' || (/^\.env\./.test(base) && !/\.(?:example|sample|template)$/.test(base))) return true;
  if (norm === 'config.json') return true;
  if (/(?:^|[._-])transcript(?:_full)?\.jsonl(?:$|[-.])|\.jsonl(?:$|[-.])|\.sqlite\d*(?:$|[-.])/.test(base)) return true;
  if (includeLogs && /\.log(?:$|[-.])/.test(base)) return true;
  if (/\.(?:mjs|js|cjs|ts|json|md|yml|yaml|svg|toml|sh)$/.test(base)) return false;
  return /\.db\d*(?:$|[-.])/.test(base);
}

function loadGitignoreMatchers(repoRoot) {
  const gitignorePath = join(repoRoot, '.gitignore');
  const dirNames = new Set();
  const exactNames = new Set();
  const suffixes = [];
  if (!existsSync(gitignorePath)) return { dirNames, exactNames, suffixes };
  for (const raw of readFileSync(gitignorePath, 'utf8').split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith('#') || t.startsWith('!')) continue;
    if (t.endsWith('/')) {
      const cleaned = t.replace(/^\/+/, '').replace(/\/+$/, '');
      if (cleaned && !cleaned.includes('*')) dirNames.add(cleaned);
    } else if (t.startsWith('*.') && !t.slice(2).includes('*')) suffixes.push(t.slice(1));
    else if (!t.includes('/') && !t.includes('*')) exactNames.add(t);
  }
  return { dirNames, exactNames, suffixes };
}

function isIgnoredEntry(name, isDir, matchers) {
  if (ALWAYS_SKIP_DIRS.has(name)) return true;
  if (isDir && matchers.dirNames.has(name)) return true;
  if (matchers.exactNames.has(name)) return true;
  return !isDir && matchers.suffixes.some((ext) => name.endsWith(ext));
}

const TEXT_EXT_RE = /\.(?:md|txt|json|mjs|js|cjs|ts|yml|yaml|svg|sh|ps1|cmd|bat|ini|cfg|env|toml)$/i;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

function decodeTextBuffer(buf, relPosix, findings) {
  if (!buf.includes(0)) {
    try {
      return UTF8_FATAL.decode(buf);
    } catch {
      // invalid UTF-8
    }
  }
  if (TEXT_EXT_RE.test(relPosix)) {
    findings.push({ rule: 'unexpected-binary-text', file: relPosix, line: 0, detail: 'Text-extension file contains NUL bytes or invalid UTF-8' });
  }
  return null;
}

function scanTextBuffer(buf, relPosix, findings) {
  const decoded = decodeTextBuffer(buf, relPosix, findings);
  if (decoded === null) return false;
  const isCheckedCode = relPosix.startsWith('src/') || relPosix.startsWith('scripts/') || relPosix.startsWith('bin/');
  const lines = decoded.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNum = i + 1;
    for (const { rule, re, detail } of LINE_RULES) {
      if (re.test(line)) findings.push({ rule, file: relPosix, line: lineNum, detail });
    }
    EMAIL_RE.lastIndex = 0;
    for (let m; (m = EMAIL_RE.exec(line)) !== null; ) {
      if (!isPlaceholderEmailDomain(m[1])) {
        findings.push({ rule: 'personal-email', file: relPosix, line: lineNum, detail: `Non-placeholder email domain "@${m[1]}" detected` });
      }
    }
    UUID_RE.lastIndex = 0;
    for (let m; (m = UUID_RE.exec(line)) !== null; ) {
      const lower = m[0].toLowerCase();
      if (!SYNTHETIC_UUID_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
        findings.push({ rule: 'real-uuid', file: relPosix, line: lineNum, detail: 'Potential real UUID detected' });
      }
    }
    IPV4_RE.lastIndex = 0;
    for (let m; (m = IPV4_RE.exec(line)) !== null; ) {
      const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
      if (!isAllowedIpv4(a, b, c, d)) {
        findings.push({ rule: 'ip-address', file: relPosix, line: lineNum, detail: `Disallowed IPv4 literal ${m[0]} detected` });
      }
    }
    if (isCheckedCode) {
      for (const { rule, re, detail } of UNSAFE_CODE_RULES) {
        if (re.test(line)) findings.push({ rule, file: relPosix, line: lineNum, detail });
      }
    }
  }
  return true;
}

function checkTrackedGitArtifacts(repoRoot, findings) {
  const trackedFiles = new Set();
  const trackedDirs = new Set();
  if (!existsSync(join(repoRoot, '.git'))) return { trackedFiles, trackedDirs };
  let output;
  try {
    output = execFileSync('git', ['ls-files', '--stage', '-z'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    findings.push({ rule: 'git-ls-files-failed', file: '.git', line: 0, detail: `Failed to inspect git-tracked files: ${err?.message || err}` });
    return { trackedFiles, trackedDirs };
  }
  for (const record of output.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const [mode] = record.slice(0, tab).split(/\s+/);
    const relPosix = record.slice(tab + 1);
    if (!relPosix) continue;
    trackedFiles.add(relPosix);
    for (let idx = relPosix.indexOf('/'); idx !== -1; idx = relPosix.indexOf('/', idx + 1)) {
      trackedDirs.add(relPosix.slice(0, idx));
    }
    if (mode === '120000') {
      findings.push({ rule: 'symlink', file: relPosix, line: 0, detail: 'Git-staged symlink is forbidden' });
    } else if (hasForbiddenArtifactName(relPosix, { includeLogs: true })) {
      findings.push({ rule: 'tracked-artifact', file: relPosix, line: 0, detail: 'Forbidden runtime/config/db artifact tracked in git' });
    }
  }
  return { trackedFiles, trackedDirs };
}

export function runPrivacyScan({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
} = {}) {
  const resolvedRoot = resolve(repoRoot);
  const matchers = loadGitignoreMatchers(resolvedRoot);
  const findings = [];
  let scannedFiles = 0;
  let skippedBinaryFiles = 0;

  const { trackedFiles, trackedDirs } = checkTrackedGitArtifacts(resolvedRoot, findings);

  function walk(dirPath, inIgnoredAncestor = false) {
    for (const name of readdirSync(dirPath).sort()) {
      const fullPath = join(dirPath, name);
      const relPosix = relative(resolvedRoot, fullPath).split('\\').join('/');
      const inRuntimeDir = /^(src|bin|skill|adapters|scripts|test)(\/|$)/.test(relPosix);
      if (inIgnoredAncestor && !inRuntimeDir && !trackedFiles.has(relPosix) && !trackedDirs.has(relPosix)) continue;
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        if (!ALWAYS_SKIP_DIRS.has(name)) findings.push({ rule: 'symlink', file: relPosix, line: 0, detail: 'Symlinks are forbidden in repository' });
        continue;
      }
      if (st.isDirectory()) {
        if (name === '.git') continue;
        const ignoredDir = !inRuntimeDir && (inIgnoredAncestor || name === 'node_modules' || isIgnoredEntry(name, true, matchers));
        if (ignoredDir && !trackedDirs.has(relPosix)) continue;
        walk(fullPath, ignoredDir);
        continue;
      }
      if (st.isFile()) {
        const isTracked = trackedFiles.has(relPosix);
        if (hasForbiddenArtifactName(relPosix) && (!inIgnoredAncestor || isTracked)) {
          findings.push({ rule: 'runtime-artifact', file: relPosix, line: 0, detail: 'Runtime artifact file is forbidden in repository' });
          continue;
        }
        if (!inRuntimeDir && !isTracked && (inIgnoredAncestor || isIgnoredEntry(name, false, matchers))) continue;
        if (scanTextBuffer(readFileSync(fullPath), relPosix, findings)) scannedFiles += 1;
        else skippedBinaryFiles += 1;
      }
    }
  }

  walk(resolvedRoot);
  return { status: findings.length === 0 ? 'PASS' : 'FAIL', scannedFiles, skippedBinaryFiles, findingCount: findings.length, findings };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const idx = process.argv.indexOf('--root');
  const repoRoot = idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const report = runPrivacyScan({ repoRoot });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.status === 'PASS' ? 0 : 1);
}
