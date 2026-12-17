#!/usr/bin/env node
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const PACKAGE_NAME = 'agent-mesh-mcp';
const REQUIRED_RUNTIME_ENTRIES = ['package.json', 'server.mjs', 'src'];
const OPTIONAL_RUNTIME_ENTRIES = ['bin', 'skill', 'config.example.json', 'LICENSE', 'README.md', 'README.en.md'];
const FORBIDDEN_NESTED_DIRS = new Set(['.git', '.github', '.agents', 'node_modules', 'test', 'scripts', 'tmp']);

const lstatOrNull = (p) => {
  try {
    return lstatSync(p);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw err;
  }
};

const normCmp = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
const realpathNative = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

function resolveCanonical(p) {
  const abs = resolve(p);
  const suffix = [];
  let cur = abs;
  while (true) {
    try {
      const real = realpathNative(cur);
      return suffix.length ? join(real, ...suffix.reverse()) : real;
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
      const parent = dirname(cur);
      if (parent === cur) return abs;
      suffix.push(basename(cur));
      cur = parent;
    }
  }
}

function pathsOverlap(a, b) {
  const na = normCmp(resolveCanonical(a));
  const nb = normCmp(resolveCanonical(b));
  const sep = process.platform === 'win32' ? '\\' : '/';
  const pa = na.endsWith(sep) ? na : na + sep;
  const pb = nb.endsWith(sep) ? nb : nb + sep;
  return na === nb || na.startsWith(pb) || nb.startsWith(pa);
}

export function getDefaultTargetDir(home = homedir()) {
  return join(home, '.local', 'share', PACKAGE_NAME);
}

export function checkNodeEnvironment(opts = {}) {
  const versions = Object.hasOwn(opts, 'versions') ? opts.versions : process.versions;
  const errors = [];
  const rawVersion = String(versions?.node || '');
  const [major] = rawVersion.split('.').map(Number);
  if (!Number.isInteger(major) || major < 24) {
    errors.push(`Node.js >= 24.0.0 is required (detected: ${rawVersion || 'unknown'}).`);
  }
  let sqliteMod = Object.hasOwn(opts, 'sqlite') ? opts.sqlite : null;
  if (!sqliteMod) {
    try {
      sqliteMod = require('node:sqlite');
    } catch (err) {
      errors.push(`Built-in node:sqlite required (${err?.message || err}).`);
    }
  }
  if (sqliteMod && typeof sqliteMod.DatabaseSync !== 'function') {
    errors.push('node:sqlite must export DatabaseSync.');
  }
  return { ok: errors.length === 0, nodeVersion: rawVersion, errors };
}

function assertSafeTargetDir(targetDir, repoRoot) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) throw new Error('Target directory must be non-empty.');
  const resolved = resolve(targetDir);
  const normTarget = normCmp(resolved);
  const root = parse(resolved).root;
  if (normTarget === normCmp(root) || normCmp(dirname(resolved)) === normCmp(root)) {
    throw new Error(`Refusing root or top-level path: "${resolved}"`);
  }
  const canonTarget = normCmp(resolveCanonical(resolved));
  if (
    normTarget === normCmp(homedir()) ||
    normTarget === normCmp(tmpdir()) ||
    canonTarget === normCmp(resolveCanonical(homedir())) ||
    canonTarget === normCmp(resolveCanonical(tmpdir()))
  ) {
    throw new Error(`Refusing home/tmp root: "${resolved}"`);
  }
  if (pathsOverlap(resolved, repoRoot)) {
    throw new Error(`Refusing repository path overlap: "${resolved}"`);
  }
  const st = lstatOrNull(resolved);
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Target must be a regular directory: "${resolved}"`);
    if (lstatOrNull(join(resolved, '.git'))) throw new Error(`Refusing to overwrite .git directory: "${resolved}"`);
    const cfgStat = lstatOrNull(join(resolved, 'config.json'));
    if (cfgStat && (cfgStat.isSymbolicLink() || !cfgStat.isFile())) {
      throw new Error(`Existing config.json must be a regular file: "${resolved}"`);
    }
    const existing = readdirSync(resolved);
    if (existing.length > 0) {
      const pkgPath = join(resolved, 'package.json');
      const pkgStat = lstatOrNull(pkgPath);
      if (!pkgStat || pkgStat.isSymbolicLink() || !pkgStat.isFile()) {
        throw new Error(`Existing non-empty directory lacks package.json: "${resolved}"`);
      }
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (pkg?.name !== PACKAGE_NAME) {
        throw new Error(`Existing directory belongs to "${pkg?.name || 'unknown'}", not "${PACKAGE_NAME}".`);
      }
    }
  }
  return resolved;
}

function copyEntryStrict(srcPath, destPath, label) {
  const st = lstatSync(srcPath);
  if (st.isSymbolicLink()) throw new Error(`Refusing symlink in payload: "${label}"`);
  if (st.isDirectory()) {
    mkdirSync(destPath, { recursive: true });
    for (const name of readdirSync(srcPath)) {
      if (name === '.DS_Store') continue;
      if (FORBIDDEN_NESTED_DIRS.has(name)) throw new Error(`Refusing non-runtime directory: "${label}/${name}"`);
      copyEntryStrict(join(srcPath, name), join(destPath, name), `${label}/${name}`);
    }
    return;
  }
  if (!st.isFile()) throw new Error(`Unsupported file type in payload: "${label}"`);
  const rFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
  const srcFd = openSync(srcPath, rFlags);
  try {
    const fdStat = fstatSync(srcFd);
    if (!fdStat.isFile()) throw new Error(`Expected regular file: "${label}"`);
    mkdirSync(dirname(destPath), { recursive: true });
    const wFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0);
    const destFd = openSync(destPath, wFlags, (st.mode & 0o777) || 0o644);
    try {
      const buf = Buffer.allocUnsafe(65536);
      let off = 0;
      while (true) {
        const n = readSync(srcFd, buf, 0, buf.length, off);
        if (n === 0) break;
        for (let w = 0; w < n; ) w += writeSync(destFd, buf, w, n - w);
        off += n;
      }
    } finally {
      closeSync(destFd);
    }
  } finally {
    closeSync(srcFd);
  }
}

function validatePayloadTree(srcPath, label) {
  const st = lstatSync(srcPath);
  if (st.isSymbolicLink()) throw new Error(`Refusing symlink in payload: "${label}"`);
  if (st.isDirectory()) {
    for (const name of readdirSync(srcPath)) {
      if (name === '.DS_Store') continue;
      if (FORBIDDEN_NESTED_DIRS.has(name)) throw new Error(`Refusing non-runtime directory: "${label}/${name}"`);
      validatePayloadTree(join(srcPath, name), `${label}/${name}`);
    }
    return;
  }
  if (!st.isFile()) throw new Error(`Unsupported file type in payload: "${label}"`);
}

function preflightRuntimeEntries(repoRoot, targetDir, entries) {
  for (const entry of entries) {
    const srcPath = join(repoRoot, entry);
    validatePayloadTree(srcPath, entry);
    const srcStat = lstatSync(srcPath);
    const destPath = join(targetDir, entry);
    const destStat = lstatOrNull(destPath);
    if (!destStat) continue;
    if (destStat.isSymbolicLink()) throw new Error(`Refusing symlink destination entry: "${destPath}"`);
    if (srcStat.isDirectory() && !destStat.isDirectory()) throw new Error(`Destination "${destPath}" is not a directory`);
    if (srcStat.isFile() && !destStat.isFile()) throw new Error(`Destination "${destPath}" is not a regular file`);
  }
}

export function installPackage({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  targetDir = getDefaultTargetDir(),
  dryRun = false,
  envCheckOpts = {},
  onBeforeSwapEntry = null,
} = {}) {
  const envCheck = checkNodeEnvironment(envCheckOpts);
  if (!envCheck.ok) throw new Error(`Environment check failed:\n- ${envCheck.errors.join('\n- ')}`);

  const resolvedRepo = resolve(repoRoot);
  const resolvedTarget = assertSafeTargetDir(targetDir, resolvedRepo);

  const pkg = JSON.parse(readFileSync(join(resolvedRepo, 'package.json'), 'utf8'));
  if (pkg?.name !== PACKAGE_NAME) throw new Error(`Repository package.json name must be "${PACKAGE_NAME}".`);

  const entries = [...REQUIRED_RUNTIME_ENTRIES, ...OPTIONAL_RUNTIME_ENTRIES].filter((entry) => {
    const exists = Boolean(lstatOrNull(join(resolvedRepo, entry)));
    if (!exists && REQUIRED_RUNTIME_ENTRIES.includes(entry)) throw new Error(`Missing required runtime entry: "${entry}"`);
    return exists;
  });

  preflightRuntimeEntries(resolvedRepo, resolvedTarget, entries);

  const existingConfig = Boolean(lstatOrNull(join(resolvedTarget, 'config.json')));
  const preserved = existingConfig ? ['config.json'] : [];
  const seedConfig = !existingConfig && Boolean(lstatOrNull(join(resolvedRepo, 'config.example.json')));

  if (dryRun) {
    return { dryRun: true, targetDir: resolvedTarget, version: pkg.version, copiedEntries: entries, preserved, wouldSeedConfig: seedConfig };
  }

  const targetExisted = Boolean(lstatOrNull(resolvedTarget));
  let txnDir = null;
  let stageDir = null;
  let bakDir = null;
  const swapEntries = [...entries, ...(seedConfig ? ['config.json'] : [])];
  const applied = [];
  let preserveBackups = false;
  let failed = false;

  try {
    mkdirSync(resolvedTarget, { recursive: true });
    txnDir = mkdtempSync(join(resolvedTarget, `.tmp-install-txn-${process.pid}-`));
    stageDir = join(txnDir, 'stage');
    bakDir = join(txnDir, 'bak');
    mkdirSync(stageDir, { recursive: true });
    mkdirSync(bakDir, { recursive: true });
    for (const entry of entries) copyEntryStrict(join(resolvedRepo, entry), join(stageDir, entry), entry);
    if (seedConfig) copyEntryStrict(join(resolvedRepo, 'config.example.json'), join(stageDir, 'config.json'), 'config.json');

    for (const entry of swapEntries) {
      if (typeof onBeforeSwapEntry === 'function') onBeforeSwapEntry(entry);
      const stagedPath = join(stageDir, entry);
      const destPath = join(resolvedTarget, entry);
      const existing = lstatOrNull(destPath);
      let backupPath = null;
      if (existing) {
        backupPath = join(bakDir, entry);
        renameSync(destPath, backupPath);
      }
      applied.push({ entry, destPath, backupPath });
      renameSync(stagedPath, destPath);
    }
    return { dryRun: false, targetDir: resolvedTarget, version: pkg.version, copiedEntries: entries, preserved, seededConfig: seedConfig };
  } catch (err) {
    failed = true;
    const rollbackErrors = [];
    for (let i = applied.length - 1; i >= 0; i -= 1) {
      const { entry, destPath, backupPath } = applied[i];
      try {
        if (lstatOrNull(destPath)) rmSync(destPath, { recursive: true, force: true });
        if (backupPath && lstatOrNull(backupPath)) renameSync(backupPath, destPath);
      } catch (rbErr) {
        preserveBackups = true;
        rollbackErrors.push(`${entry}: ${rbErr?.message || rbErr}`);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new Error(`${err?.message || err}; rollback failed for [${rollbackErrors.join('; ')}] — backups at "${bakDir}"`);
    }
    throw err;
  } finally {
    try {
      if (preserveBackups) {
        if (stageDir && lstatOrNull(stageDir)) rmSync(stageDir, { recursive: true, force: true });
      } else if (txnDir && lstatOrNull(txnDir)) {
        rmSync(txnDir, { recursive: true, force: true });
      }
    } catch (cleanupErr) {
      if (!failed) throw cleanupErr;
    }
    try {
      if (!preserveBackups && !targetExisted && lstatOrNull(resolvedTarget) && readdirSync(resolvedTarget).length === 0) {
        rmSync(resolvedTarget, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  }
}

function parseCliArgs(argv) {
  let targetDir = getDefaultTargetDir();
  let dryRun = false;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--target-dir' || arg.startsWith('--target-dir=')) {
      const val = arg === '--target-dir' ? argv[++i] : arg.slice('--target-dir='.length);
      if (!val || val.startsWith('-')) throw new Error('Option --target-dir requires a directory path.');
      targetDir = val;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return { targetDir, dryRun, help };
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
  try {
    const { targetDir, dryRun, help } = parseCliArgs(process.argv.slice(2));
    if (help) {
      console.log('Usage: node scripts/install.mjs [--target-dir <dir>] [--dry-run]');
      process.exit(0);
    }
    console.log(JSON.stringify(installPackage({ targetDir, dryRun }), null, 2));
  } catch (err) {
    console.error(`Install failed: ${err?.message || err}`);
    process.exit(1);
  }
}
