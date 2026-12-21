import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createPiAdapter } from '../src/adapters/pi-adapter.mjs';
import { createZcodeAdapter } from '../src/adapters/zcode-adapter.mjs';
import { MAX_ARGV_PROMPT_BYTES } from '../src/guards.mjs';

function makeControllablePiChild({ sessionId = 'deadbeef-0000-4000-8000-000000000001', pid = 63001, behavior = 'normal' } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.commands = [];
  child.signals = [];
  let buf = '';

  const emitJson = (obj) => child.stdout.write(`${JSON.stringify(obj)}\n`);

  child.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const raw = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!raw.trim()) continue;
      const req = JSON.parse(raw);
      child.commands.push(req);
      if (req.type === 'get_state') {
        if (behavior === 'fail_get_state') {
          emitJson({ type: 'response', id: req.id, command: 'get_state', success: false, error: 'rpc init failed' });
        } else if (behavior === 'hang_get_state') {
          // Intentionally never respond so startup interrupt or timeout triggers.
        } else {
          emitJson({ type: 'response', id: req.id, command: 'get_state', success: true, data: { sessionId, isStreaming: false } });
        }
      } else if (req.type === 'prompt') {
        emitJson({ type: 'response', id: req.id, command: 'prompt', success: true, data: { disposition: 'started' } });
        emitJson({ type: 'agent_start' });
        if (behavior === 'crash_after_prompt') {
          setTimeout(() => {
            const errBuf = Buffer.from(`崩溃 ${'sk' + '-ant-oat01-PI_CRASH_SECRET_999'} 退出\n`, 'utf8');
            child.stderr.write(errBuf.subarray(0, 2));
            child.stderr.write(errBuf.subarray(2));
            child.exitCode = 2;
            child.emit('exit', 2, null);
          }, 15);
        } else if (behavior === 'instant_settle') {
          emitJson({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
          emitJson({ type: 'agent_settled', aborted: false });
        }
      }
    }
  });

  child.kill = (sig) => {
    child.signals.push(sig);
    child.signalCode = sig;
    setImmediate(() => child.emit('exit', null, sig));
    return true;
  };
  setImmediate(() => child.emit('spawn'));
  return child;
}

test('Pi adapter disposes child on start failure, fences startup interrupt, retains crash tombstones, and evicts idle/LRU clients', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-pi-life-'));
  try {
    const defDir = path.join(tmp, 'pi-agent');
    const sessDir = path.join(defDir, 'sessions', '--tmp-proj--');
    fs.mkdirSync(sessDir, { recursive: true });
    const resumeId = 'deadbeef-1111-4111-8111-111111111111';
    fs.writeFileSync(
      path.join(sessDir, `2026-12-21T00-00-00Z_${resumeId}.jsonl`),
      `${JSON.stringify({ type: 'session', version: 3, id: resumeId, timestamp: '2026-12-21T00:00:00Z', cwd: '/tmp/proj' })}\n`,
      'utf8',
    );

    // 1. Failed client.start() disposes spawned child (no orphan)
    const failChild = makeControllablePiChild({ behavior: 'fail_get_state', pid: 63010 });
    const failAdapter = createPiAdapter({ agentDir: defDir, cancelTimeoutMs: 100, spawnImpl: () => failChild });
    await assert.rejects(() => failAdapter.send({ prompt: 'init fails' }), /rpc init failed/);
    assert.ok(failChild.signals.includes('SIGTERM'));
    await failAdapter.dispose();

    // 2. Interrupt arriving during ensureRpcClient startup aborts launch and never calls prompt
    const hangChild = makeControllablePiChild({ sessionId: resumeId, behavior: 'hang_get_state', pid: 63011 });
    const fenceAdapter = createPiAdapter({ agentDir: defDir, cancelTimeoutMs: 100, spawnImpl: () => hangChild });
    const sendPromise = fenceAdapter.send({ session_id: resumeId, prompt: 'should not run' });
    await new Promise((r) => setTimeout(r, 20));
    const intRes = await fenceAdapter.interrupt({ session_id: resumeId });
    assert.equal(intRes.interrupted, true);
    assert.equal(intRes.mode, 'rpc_abort_startup');
    await assert.rejects(() => sendPromise, /Aborted launch/);
    assert.equal(hangChild.commands.some((c) => c.type === 'prompt'), false);
    assert.ok(hangChild.signals.includes('SIGTERM'));
    await fenceAdapter.dispose();

    // 3. Post-exit crash tombstone survives wait_sec=0 -> crash -> later wait()/read() (with UTF-8 + secret scrub)
    const crashSid = 'ffffffff-2222-4222-8222-222222222222';
    const crashChild = makeControllablePiChild({ sessionId: crashSid, behavior: 'crash_after_prompt', pid: 63012 });
    const tombAdapter = createPiAdapter({ agentDir: defDir, cancelTimeoutMs: 100, spawnImpl: () => crashChild });
    const dispatched = await tombAdapter.send({ prompt: 'crash async', wait_sec: 0 });
    assert.equal(dispatched.session_id, crashSid);
    await new Promise((r) => setTimeout(r, 45));
    const readFailed = await tombAdapter.read({ session_id: crashSid, include_git_stat: false });
    assert.equal(readFailed.state, 'failed');
    assert.equal(readFailed.exit_code, 2);
    assert.match(readFailed.stderr_tail, /崩溃/);
    assert.equal(readFailed.stderr_tail.includes('\uFFFD'), false);
    assert.doesNotMatch(readFailed.stderr_tail, /PI_CRASH_SECRET_999/);
    const waitFailed = await tombAdapter.wait({ session_id: crashSid, timeout_sec: 5 });
    assert.equal(waitFailed.state, 'failed');
    assert.equal(waitFailed.exit_code, 2);
    await tombAdapter.dispose();

    // 4. LRU cap evicts oldest idle client and idle TTL disposes stale clients
    const spawned = [];
    const poolAdapter = createPiAdapter({
      agentDir: defDir,
      cancelTimeoutMs: 100,
      maxRpcClients: 2,
      rpcIdleTtlMs: 120,
      spawnImpl: () => {
        const idx = spawned.length + 1;
        const c = makeControllablePiChild({
          sessionId: `00000000-3333-4333-8333-00000000000${idx}`,
          behavior: 'instant_settle',
          pid: 63020 + idx,
        });
        spawned.push(c);
        return c;
      },
    });
    await poolAdapter.send({ prompt: 'p1', wait_sec: 5 });
    await poolAdapter.send({ prompt: 'p2', wait_sec: 5 });
    await poolAdapter.send({ prompt: 'p3', wait_sec: 5 });
    // Client 1 must have been evicted by maxRpcClients=2
    assert.ok(spawned[0].signals.includes('SIGTERM'));
    // Wait past rpcIdleTtlMs=120ms; remaining idle clients must also be evicted
    await new Promise((r) => setTimeout(r, 220));
    assert.ok(spawned[1].signals.includes('SIGTERM'));
    assert.ok(spawned[2].signals.includes('SIGTERM'));
    await poolAdapter.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ZCode adapter enforces 64 KiB argv cap and auto-injects sibling zcode-builtin.json env', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-zcode-env-'));
  try {
    const glmDir = path.join(tmp, 'Resources', 'glm');
    const provDir = path.join(tmp, 'Resources', 'config', 'provider');
    fs.mkdirSync(glmDir, { recursive: true });
    fs.mkdirSync(provDir, { recursive: true });
    const fakeCjs = path.join(glmDir, 'zcode.cjs');
    const fakeBuiltin = path.join(provDir, 'zcode-builtin.json');
    fs.writeFileSync(fakeCjs, '', 'utf8');
    fs.writeFileSync(fakeBuiltin, '{}', 'utf8');

    let capturedEnv = null;
    const adapter = createZcodeAdapter({
      zcodeBin: fakeCjs,
      dataDir: path.join(tmp, 'data'),
      spawnImpl: (_cmd, _args, opts) => {
        capturedEnv = opts.env;
        const c = new EventEmitter();
        c.pid = 64001;
        c.exitCode = null;
        c.signalCode = null;
        c.stdout = new PassThrough();
        c.stderr = new PassThrough();
        c.kill = () => true;
        setImmediate(() => {
          c.emit('spawn');
          c.stdout.write(`${JSON.stringify({ type: 'result', session_id: 'ses_env_1', text: 'ok' })}\n`);
          c.exitCode = 0;
          c.emit('exit', 0, null);
        });
        return c;
      },
    });

    await assert.rejects(() => adapter.send({ prompt: 'x'.repeat(MAX_ARGV_PROMPT_BYTES + 1) }), /byte cap/);
    const res = await adapter.send({ prompt: 'hello', wait_sec: 5 });
    assert.equal(res.state, 'completed');
    assert.equal(capturedEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, fakeBuiltin);
    assert.equal(capturedEnv.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE, fakeBuiltin);
    await adapter.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
