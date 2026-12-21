#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MAX_MJS_LINES = 400;

const UNSAFE_CODE_RULES = [
  { rule: 'unsafe-eval', re: new RegExp('\\b' + 'ev' + 'al\\s*\\('), detail: 'Forbidden dynamic eval call' },
  { rule: 'unsafe-eval', re: new RegExp('\\bnew\\s+' + 'Func' + 'tion\\s*\\('), detail: 'Forbidden Function constructor' },
  { rule: 'unsafe-dom-sink', re: new RegExp('\\b' + 'inner' + 'HTML\\b'), detail: 'Forbidden DOM HTML sink' },
  { rule: 'unsafe-dom-sink', re: new RegExp('\\b' + 'outer' + 'HTML\\b'), detail: 'Forbidden DOM HTML sink' },
  { rule: 'unsafe-dom-sink', re: new RegExp('\\b' + 'insertAdjacent' + 'HTML\\b'), detail: 'Forbidden DOM HTML sink' },
];

function collectMjsFiles(dirPath, out = []) {
  if (!existsSync(dirPath)) return out;
  for (const entry of readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) collectMjsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function countLines(filePath) {
  const text = readFileSync(filePath, 'utf8');
  if (text.length === 0) return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function parseDocConfigDefaults(markdown) {
  const defaults = new Map();
  for (const line of markdown.split(/\r?\n/)) {
    const m = line.match(/^\|\s*`([^`]+)`\s*\|\s*`[^`]+`\s*\|\s*`([^`]+)`\s*\|/);
    if (m) defaults.set(m[1], m[2]);
  }
  return defaults;
}

export async function runCheck({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
} = {}) {
  const root = resolve(repoRoot);
  const errors = [];
  let checkedFiles = 0;

  const rootEntry = join(root, 'server.mjs');
  const srcFiles = collectMjsFiles(join(root, 'src'));
  const mjsFiles = [
    ...(existsSync(rootEntry) ? [rootEntry] : []),
    ...srcFiles,
    ...collectMjsFiles(join(root, 'scripts')),
    ...collectMjsFiles(join(root, 'test')),
  ];

  if (mjsFiles.length === 0) errors.push('No .mjs files found.');

  for (const filePath of mjsFiles) {
    const rel = relative(root, filePath).split('\\').join('/');
    try {
      execFileSync(process.execPath, ['--check', filePath], { stdio: 'pipe' });
      checkedFiles += 1;
    } catch (err) {
      errors.push(`Syntax check failed for ${rel}: ${err?.stderr?.toString() || err?.message}`);
    }
    const lineCount = countLines(filePath);
    if (lineCount > MAX_MJS_LINES) {
      errors.push(`Module exceeds ${MAX_MJS_LINES}-line hard cap (${lineCount} lines): ${rel}`);
    }
    if (!rel.startsWith('test/')) {
      const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        for (const { rule, re, detail } of UNSAFE_CODE_RULES) {
          if (re.test(lines[i])) errors.push(`Forbidden sink (${rule}) at ${rel}:${i + 1}: ${detail}`);
        }
      }
    }
  }

  const shScript = join(root, 'bin', 'codex-desktop-shared');
  if (existsSync(shScript)) {
    try {
      execFileSync('sh', ['-n', shScript], { stdio: 'pipe' });
    } catch (err) {
      errors.push(`Shell syntax check failed for bin/codex-desktop-shared: ${err?.stderr?.toString() || err?.message}`);
    }
  }

  let pkg = null;
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    if (pkg.name !== 'agent-mesh-mcp') errors.push(`package.json name must be "agent-mesh-mcp" (got ${JSON.stringify(pkg.name)})`);
    if (pkg.private !== true) errors.push('package.json must set "private": true');
    for (const hook of ['preinstall', 'install', 'postinstall', 'preprepare', 'prepare', 'postprepare', 'prepack', 'postpack', 'prepublish', 'prepublishOnly']) {
      if (pkg.scripts?.[hook]) errors.push(`package.json must not define npm "${hook}" lifecycle script`);
    }
    if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) errors.push('package.json must have zero dependencies');
    if (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0) errors.push('package.json must have zero devDependencies');
  } catch (err) {
    errors.push(`Failed to read package.json: ${err?.message || err}`);
  }

  let cfgMod = null;
  try {
    cfgMod = await import(pathToFileURL(join(root, 'src', 'config.mjs')).href);
    if (pkg && cfgMod.PACKAGE_VERSION !== pkg.version) {
      errors.push(`Version mismatch: src/config.mjs (${cfgMod.PACKAGE_VERSION}) != package.json (${pkg.version})`);
    }
  } catch (err) {
    errors.push(`Failed to load src/config.mjs: ${err?.message || err}`);
  }

  try {
    const toolsMod = await import(pathToFileURL(join(root, 'src', 'tools-schema.mjs')).href);
    const tools = toolsMod.buildToolsSchema('manual');
    const names = Array.isArray(tools) ? tools.map((t) => t.name) : [];
    const expectedNames = ['agent_list', 'agent_read', 'agent_send', 'agent_steer', 'agent_interrupt', 'agent_wait', 'agent_answer'];
    if (names.length !== expectedNames.length || expectedNames.some((n, idx) => names[idx] !== n)) {
      errors.push(`Unexpected tools schema list: ${names.join(', ')}`);
    }
  } catch (err) {
    errors.push(`Failed to validate src/tools-schema.mjs: ${err?.message || err}`);
  }

  if (cfgMod?.DEFAULT_CONFIG) {
    const d = cfgMod.DEFAULT_CONFIG;
    const expectedDoc = [
      ['caller', JSON.stringify(d.caller)],
      ['maxHops', String(d.maxHops)],
      ['ccdtBin', JSON.stringify(d.ccdtBin)],
      ['ccdtServer', JSON.stringify(d.ccdtServer)],
      ['codexWsUrl', JSON.stringify(d.codexWsUrl)],
      ['codexSockPath', JSON.stringify(d.codexSockPath)],
      ['codexBin', JSON.stringify(d.codexBin)],
      ['agyBin', JSON.stringify(d.agyBin)],
      ['agyAppDataDir', JSON.stringify(d.agyAppDataDir)],
      ['agyCliDataDir', JSON.stringify(d.agyCliDataDir)],
      ['dshBin', JSON.stringify(d.dshBin)],
      ['dshDataDir', JSON.stringify(d.dshDataDir)],
      ['dshHeadlessProfile', JSON.stringify(d.dshHeadlessProfile)],
      ['piBin', JSON.stringify(d.piBin)],
      ['piAgentDir', JSON.stringify(d.piAgentDir)],
      ['piProfiles', JSON.stringify(d.piProfiles)],
      ['zcodeBin', JSON.stringify(d.zcodeBin)],
      ['zcodeDataDir', JSON.stringify(d.zcodeDataDir)],
      ['kimiBin', JSON.stringify(d.kimiBin)],
      ['kimiDataDir', JSON.stringify(d.kimiDataDir)],
      ['defaultWaitSec', String(d.defaultWaitSec)],
      ['maxWaitSec', String(d.maxWaitSec)],
      ['rpcTimeoutMs', String(d.rpcTimeoutMs)],
      ['idempotencyTtlMs', String(d.idempotencyTtlMs)],
      ['redactLoopbackPorts', JSON.stringify(d.redactLoopbackPorts)],
    ];
    for (const docName of ['README.md', 'README.en.md']) {
      const docPath = join(root, docName);
      if (!existsSync(docPath)) {
        errors.push(`Missing documentation file: ${docName}`);
        continue;
      }
      const defaults = parseDocConfigDefaults(readFileSync(docPath, 'utf8'));
      for (const [key, expectedVal] of expectedDoc) {
        const actual = defaults.get(key);
        if (actual !== expectedVal) {
          errors.push(`Doc parity mismatch in ${docName} for "${key}": expected ${expectedVal}, got ${actual ?? 'missing'}`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    checkedFiles,
    srcFileCount: srcFiles.length,
    version: pkg?.version || null,
    errors,
  };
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
  const report = await runCheck();
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}
