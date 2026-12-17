import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCheck } from '../scripts/check.mjs';
import { installPackage } from '../scripts/install.mjs';
import { runPrivacyScan } from '../scripts/privacy-scan.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('repository passes check.mjs and privacy-scan.mjs cleanly', async () => {
  const check = await runCheck({ repoRoot: REPO_ROOT });
  assert.equal(check.ok, true, `check failed: ${JSON.stringify(check.errors)}`);

  const privacy = runPrivacyScan({ repoRoot: REPO_ROOT });
  assert.equal(privacy.status, 'PASS', `privacy findings: ${JSON.stringify(privacy.findings)}`);
});

test('install.mjs supports dry-run, upgrade config preservation, and rollback on failure', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-inst-'));
  const targetDir = path.join(sandbox, 'share', 'agent-mesh-mcp');
  try {
    const dry = installPackage({ repoRoot: REPO_ROOT, targetDir, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(fs.existsSync(targetDir), false);

    const first = installPackage({ repoRoot: REPO_ROOT, targetDir });
    assert.equal(first.dryRun, false);
    assert.equal(first.seededConfig, true);
    assert.equal(fs.existsSync(path.join(targetDir, 'server.mjs')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'config.json')), true);

    // Customize config.json and verify upgrade preserves it
    fs.writeFileSync(path.join(targetDir, 'config.json'), JSON.stringify({ maxHops: 4 }), 'utf8');
    const second = installPackage({ repoRoot: REPO_ROOT, targetDir });
    assert.deepEqual(second.preserved, ['config.json']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(targetDir, 'config.json'), 'utf8')), { maxHops: 4 });

    // Simulate mid-swap failure and confirm full rollback
    assert.throws(
      () =>
        installPackage({
          repoRoot: REPO_ROOT,
          targetDir,
          onBeforeSwapEntry(entry) {
            if (entry === 'src') throw new Error('simulated swap crash');
          },
        }),
      /simulated swap crash/,
    );
    assert.equal(fs.existsSync(path.join(targetDir, 'server.mjs')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'src', 'server.mjs')), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(targetDir, 'config.json'), 'utf8')), { maxHops: 4 });

    // Reject parent-symlink overlap pointing into repository
    const repoAlias = path.join(sandbox, 'repo-alias');
    fs.symlinkSync(REPO_ROOT, repoAlias);
    assert.throws(
      () => installPackage({ repoRoot: REPO_ROOT, targetDir: path.join(repoAlias, 'nested-out'), dryRun: true }),
      /repository path overlap/,
    );

    // Dry-run validates nested forbidden dirs and symlinks identically to real install
    const fakeRepo = path.join(sandbox, 'fake-repo');
    fs.mkdirSync(path.join(fakeRepo, 'src', 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, 'package.json'), JSON.stringify({ name: 'agent-mesh-mcp', version: '0.2.0' }), 'utf8');
    fs.writeFileSync(path.join(fakeRepo, 'server.mjs'), 'export {};\n', 'utf8');
    assert.throws(
      () => installPackage({ repoRoot: fakeRepo, targetDir: path.join(sandbox, 'out-bad'), dryRun: true }),
      /Refusing non-runtime directory/,
    );
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('server.mjs launches via spaced path and symlink, auto-loads sibling config.json, and does not auto-start on import', async () => {
  // Importing server.mjs must not start stdio listener or exit
  const entryMod = await import(pathToFileURL(path.join(REPO_ROOT, 'server.mjs')).href);
  assert.equal(typeof entryMod.parseArgs, 'function');

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-entry-'));
  const targetDir = path.join(sandbox, 'dir with spaces', 'agent-mesh-mcp');
  try {
    installPackage({ repoRoot: REPO_ROOT, targetDir });
    const installedEntry = path.join(targetDir, 'server.mjs');
    const vDirect = execFileSync(process.execPath, [installedEntry, '--version'], { encoding: 'utf8' }).trim();
    assert.match(vDirect, /^\d+\.\d+\.\d+/);

    const binLink = path.join(sandbox, 'agent-mesh-mcp');
    fs.symlinkSync(installedEntry, binLink);
    const vLink = execFileSync(process.execPath, [binLink, '--version'], { encoding: 'utf8' }).trim();
    assert.equal(vLink, vDirect);

    // Sibling config.json (maxHops: 1) is auto-loaded and piped stdin EOF drains full response.
    // Isolate all AGENT_MESH_* env vars and disable real Codex endpoints so tests never touch live daemons.
    fs.writeFileSync(
      path.join(targetDir, 'config.json'),
      JSON.stringify({ caller: 'claude', maxHops: 1, codexWsUrl: '', codexSockPath: '' }),
      'utf8',
    );
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AGENT_MESH_')));
    const req = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'agent_send', arguments: { target: 'codex', prompt: '[agent-mesh caller=codex hop=1]\nping' } },
    });
    const out = execFileSync(process.execPath, [binLink], { input: `${req}\n`, env: cleanEnv, encoding: 'utf8' }).trim();
    const parsed = JSON.parse(out);
    assert.equal(parsed.result.isError, true);
    assert.match(parsed.result.content[0].text, /Blocked nested relay loop/);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('bin/codex-desktop-shared enforces port validation, name-only proxy status, and O_NOFOLLOW log hardening', () => {
  const scriptPath = path.join(REPO_ROOT, 'bin', 'codex-desktop-shared');
  const helpOut = execFileSync('sh', [scriptPath, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /Usage: codex-desktop-shared/);

  assert.throws(
    () => execFileSync('sh', [scriptPath, '--status'], { env: { ...process.env, CODEX_SHARED_PORT: 'not-a-port' }, stdio: 'pipe' }),
    (err) => err.status === 2,
  );

  const src = fs.readFileSync(scriptPath, 'utf8');
  assert.doesNotMatch(src, /leaked_vars=/);
  assert.match(src, /leaked_var_names=/);
  assert.match(src, /O_NOFOLLOW/);
  assert.match(src, /0o600/);
  assert.doesNotMatch(src, /\/tmp\/codex-shared-appserver\.log/);
});
