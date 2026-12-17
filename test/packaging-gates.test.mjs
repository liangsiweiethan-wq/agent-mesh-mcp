import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
