import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_CONFIG, expandHomePath, isLoopbackWsUrl, loadConfig } from '../src/config.mjs';
import { createDeliveryStore } from '../src/delivery-store.mjs';
import {
  assertTargetAllowed,
  assertValidOptionalToken,
  assertValidProfileName,
  assertValidPrompt,
  assertValidSessionId,
  checkAndTagHop,
  MAX_ARGV_PROMPT_BYTES,
  MAX_PROMPT_BYTES,
  scrubDeep,
} from '../src/guards.mjs';

test('guards block self-dispatch, hop loops, flag injection, and oversized prompts', () => {
  assert.throws(() => assertTargetAllowed('claude', 'claude'), /Blocked self-dispatch/);
  assert.equal(assertTargetAllowed('claude', 'codex'), 'codex');
  assert.equal(assertTargetAllowed('manual', 'agy'), 'agy');
  assert.equal(assertTargetAllowed('dsh', 'pi'), 'pi');
  assert.equal(assertTargetAllowed('zcode', 'kimicode'), 'kimicode');
  assert.throws(() => assertTargetAllowed('dsh', 'dsh'), /Blocked self-dispatch/);
  assert.throws(() => assertTargetAllowed('pi', 'pi'), /Blocked self-dispatch/);
  assert.throws(() => assertTargetAllowed('zcode', 'zcode'), /Blocked self-dispatch/);
  assert.throws(() => assertTargetAllowed('kimicode', 'kimicode'), /Blocked self-dispatch/);
  assert.throws(() => assertTargetAllowed('manual', 'unknown'), /Invalid target/);

  const h1 = checkAndTagHop('fix bug', 'claude', 2);
  assert.equal(h1.hop, 1);
  assert.match(h1.taggedPrompt, /^\[agent-mesh caller=claude hop=1\]\nfix bug$/);

  const h2 = checkAndTagHop(h1.taggedPrompt, 'codex', 2);
  assert.equal(h2.hop, 2);
  assert.throws(() => checkAndTagHop(h2.taggedPrompt, 'agy', 2), /Blocked nested relay loop/);

  assert.equal(assertValidSessionId('sess_123:abc-1'), 'sess_123:abc-1');
  assert.throws(() => assertValidSessionId('--flag-inject'), /Invalid session_id/);
  assert.throws(() => assertValidSessionId('../escape'), /Invalid session_id/);
  assert.throws(() => assertValidSessionId('bad\nid'), /Invalid session_id/);

  assert.equal(assertValidOptionalToken('gpt-6.3-astra', 'model'), 'gpt-6.3-astra');
  assert.equal(assertValidOptionalToken('anthropic/claude-sonnet-4', 'model'), 'anthropic/claude-sonnet-4');
  assert.throws(() => assertValidOptionalToken('-evil', 'model'), /Invalid model/);
  assert.throws(() => assertValidOptionalToken('a/../../x', 'model'), /Invalid model/);

  assert.equal(assertValidProfileName('ultra-jp', 'profile'), 'ultra-jp');
  assert.throws(() => assertValidProfileName('a/b', 'profile'), /Invalid profile/);
  assert.throws(() => assertValidProfileName('a..b', 'profile'), /Invalid profile/);
  assert.throws(() => assertValidProfileName('-bad', 'profile'), /Invalid profile/);
  assert.throws(() => assertValidProfileName('constructor', 'profile'), /Invalid profile/);
  assert.throws(() => assertValidProfileName('prototype', 'profile'), /Invalid profile/);
  assert.throws(() => assertValidProfileName('__proto__', 'profile'), /Invalid profile/);

  assert.throws(() => assertValidPrompt('abc\x00def'), /NUL bytes/);
  assert.throws(() => assertValidPrompt('x'.repeat(MAX_PROMPT_BYTES + 1)), /byte cap/);
  assert.throws(() => assertValidPrompt('x'.repeat(MAX_ARGV_PROMPT_BYTES + 1), 'prompt', { maxBytes: MAX_ARGV_PROMPT_BYTES }), /byte cap/);
});

test('scrubDeep redacts secrets, configured loopback ports, and claude-only local config paths', () => {
  const synthKey = 'sk' + '-ant-oat01-ABCDEFGHIJKLMN';
  const synthBearer = 'Bea' + 'rer tok_abcdefghijklmnop1234';
  const dirty = {
    msg: `url http://127.0.0.1:4321/v1 path /var/mock/.codex/config.toml key ${synthKey} auth ${synthBearer}`,
  };

  const forCodex = scrubDeep(dirty, { forClaude: false, redactLoopbackPorts: [4321] });
  assert.doesNotMatch(forCodex.msg, /4321/);
  assert.doesNotMatch(forCodex.msg, /oat01/);
  assert.doesNotMatch(forCodex.msg, /tok_abc/);
  assert.match(forCodex.msg, /config\.toml/);

  const forClaude = scrubDeep(dirty, { forClaude: true, redactLoopbackPorts: [4321] });
  assert.doesNotMatch(forClaude.msg, /config\.toml/);

  // Structured sensitive keys are redacted while benign keys remain intact
  const structured = scrubDeep(
    {
      csrfToken: 'plain-short-csrf-val',
      headers: { 'x-antigravity-csrf-token': 'hdr-csrf-val', authorization: 'custom-auth-val' },
      apiKey: 'raw-key-val',
      tokenCount: 42,
      session_id: 'sess-123',
    },
    { forClaude: false },
  );
  assert.equal(structured.csrfToken, '[REDACTED]');
  assert.equal(structured.headers['x-antigravity-csrf-token'], '[REDACTED]');
  assert.equal(structured.headers.authorization, '[REDACTED]');
  assert.equal(structured.apiKey, '[REDACTED]');
  assert.equal(structured.tokenCount, 42);
  assert.equal(structured.session_id, 'sess-123');
});

test('loadConfig merges file, env, and overrides while rejecting non-loopback ws URLs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-cfg-'));
  try {
    const cfgFile = path.join(dir, 'mesh.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ maxHops: 3, ccdtServer: 'team-a', redactLoopbackPorts: [4321] }), 'utf8');

    const loaded = loadConfig({
      configPath: cfgFile,
      env: { AGENT_MESH_CALLER: 'codex', AGENT_MESH_REDACT_PORTS: '4321,4322' },
      overrides: { maxHops: 4 },
      home: dir,
    });
    assert.equal(loaded.caller, 'codex');
    assert.equal(loaded.maxHops, 4);
    assert.equal(loaded.ccdtServer, 'team-a');
    assert.deepEqual(loaded.redactLoopbackPorts, [4321, 4322]);
    assert.equal(expandHomePath('~/sub', dir), path.join(dir, 'sub'));
    assert.equal(isLoopbackWsUrl('ws://127.0.0.1:4591'), true);
    assert.equal(isLoopbackWsUrl('ws://192.0.2.10:4591'), false);

    assert.throws(
      () => loadConfig({ overrides: { codexWsUrl: 'ws://192.0.2.10:4591' }, env: {} }),
      /Refused non-loopback/,
    );
    assert.throws(() => loadConfig({ overrides: { caller: 'invalid' }, env: {} }), /Invalid caller/);
    assert.equal(DEFAULT_CONFIG.maxHops, 2);

    // Automatic fallback to sibling config.json when neither configPath nor env is set
    const siblingCfg = path.join(dir, 'config.json');
    fs.writeFileSync(
      siblingCfg,
      JSON.stringify({
        maxHops: 5,
        ccdtServer: 'auto-sibling',
        piProfiles: { work: { bin: '~/bin/pi-work', agentDir: '~/.state/pi-work' } },
      }),
      'utf8',
    );
    const autoLoaded = loadConfig({ defaultConfigPath: siblingCfg, env: {}, home: dir });
    assert.equal(autoLoaded.maxHops, 5);
    assert.equal(autoLoaded.ccdtServer, 'auto-sibling');
    assert.equal(autoLoaded.piProfiles.work.bin, path.join(dir, 'bin/pi-work'));
    assert.equal(autoLoaded.piProfiles.work.agentDir, path.join(dir, '.state/pi-work'));

    // Env JSON override and prototype-pollution / path-separator key rejection on piProfiles
    const envPi = loadConfig({
      defaultConfigPath: '',
      env: { AGENT_MESH_CALLER: 'pi', AGENT_MESH_PI_PROFILES: JSON.stringify({ alt: { agentDir: '~/alt-pi' } }) },
      home: dir,
    });
    assert.equal(envPi.caller, 'pi');
    assert.equal(envPi.piProfiles.alt.agentDir, path.join(dir, 'alt-pi'));
    assert.throws(
      () => loadConfig({ defaultConfigPath: '', env: { AGENT_MESH_PI_PROFILES: '{"__proto__":{"bin":"x"}}' }, home: dir }),
      /Forbidden piProfiles key/,
    );
    assert.throws(
      () => loadConfig({ defaultConfigPath: '', overrides: { piProfiles: { 'bad/key': { bin: 'pi' } } }, env: {}, home: dir }),
      /Invalid piProfiles key/,
    );
    assert.throws(
      () => loadConfig({ defaultConfigPath: '', overrides: { dshHeadlessProfile: '--evil' }, env: {}, home: dir }),
      /Invalid dshHeadlessProfile/,
    );
    assert.throws(
      () => loadConfig({ defaultConfigPath: '', overrides: { dshHeadlessProfile: 'a/../../x' }, env: {}, home: dir }),
      /Invalid dshHeadlessProfile/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('delivery store serializes writes per lock key and deduplicates idempotency_key retries', async () => {
  let now = 1000;
  const store = createDeliveryStore({ ttlMs: 5000, nowFn: () => now });
  const order = [];
  let execCount = 0;

  const p1 = store.executeWithIdempotency({
    scopeKey: 'send:codex:th-1',
    idempotencyKey: 'req-1',
    lockKey: 'codex:th-1',
    fn: async () => {
      execCount += 1;
      order.push('start-1');
      await new Promise((r) => setTimeout(r, 25));
      order.push('end-1');
      return { session_id: 'th-1', state: 'inProgress' };
    },
  });
  const p1Dup = store.executeWithIdempotency({
    scopeKey: 'send:codex:th-1',
    idempotencyKey: 'req-1',
    lockKey: 'codex:th-1',
    fn: async () => {
      execCount += 1;
      return { session_id: 'th-1', state: 'should-not-run' };
    },
  });
  const p2 = store.runSerialized('codex:th-1', async () => {
    order.push('run-2');
    return { ok: true };
  });

  const [r1, r1Dup, r2] = await Promise.all([p1, p1Dup, p2]);
  assert.equal(execCount, 1);
  assert.equal(r1Dup.deduplicated, true);
  assert.equal(r1Dup.delivery_id, r1.delivery_id);
  assert.deepEqual(order, ['start-1', 'end-1', 'run-2']);
  assert.equal(r2.ok, true);

  const cached = await store.executeWithIdempotency({
    scopeKey: 'send:codex:th-1',
    idempotencyKey: 'req-1',
    lockKey: 'codex:th-1',
    fn: async () => {
      execCount += 1;
      return { session_id: 'th-1' };
    },
  });
  assert.equal(execCount, 1);
  assert.equal(cached.deduplicated, true);

  // Retrying with a longer minTtlMs extends cached expiration past base TTL
  const extended = await store.executeWithIdempotency({
    scopeKey: 'send:codex:th-1',
    idempotencyKey: 'req-1',
    lockKey: 'codex:th-1',
    minTtlMs: 12000,
    fn: async () => {
      execCount += 1;
      return { session_id: 'th-1', shouldNotRun: true };
    },
  });
  assert.equal(execCount, 1);
  assert.equal(extended.deduplicated, true);

  now += 6000;
  const stillCached = await store.executeWithIdempotency({
    scopeKey: 'send:codex:th-1',
    idempotencyKey: 'req-1',
    lockKey: 'codex:th-1',
    fn: async () => {
      execCount += 1;
      return { session_id: 'th-1', shouldNotRun: true };
    },
  });
  assert.equal(execCount, 1);
  assert.equal(stillCached.deduplicated, true);

  now += 7000;
  const afterTtl = await store.executeWithIdempotency({
    scopeKey: 'send:codex:th-1',
    idempotencyKey: 'req-1',
    lockKey: 'codex:th-1',
    fn: async () => {
      execCount += 1;
      return { session_id: 'th-1', fresh: true };
    },
  });
  assert.equal(execCount, 2);
  assert.equal(afterTtl.fresh, true);
});

test('delivery store propagates adapter failures with zero unhandledRejection and unlocks queue', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const store = createDeliveryStore({ ttlMs: 5000 });
    await assert.rejects(
      () => store.runSerialized('codex:th-err', async () => { throw new Error('boom-serial'); }),
      /boom-serial/,
    );
    await assert.rejects(
      () =>
        store.executeWithIdempotency({
          scopeKey: 'send:codex:th-err',
          idempotencyKey: 'k-fail',
          lockKey: 'codex:th-err',
          fn: async () => {
            throw new Error('boom-idem');
          },
        }),
      /boom-idem/,
    );
    const recovered = await store.runSerialized('codex:th-err', async () => ({ recovered: true }));
    assert.equal(recovered.recovered, true);
    await new Promise((r) => setImmediate(r));
    assert.equal(unhandled.length, 0, `Unexpected unhandledRejections: ${unhandled.join(', ')}`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
