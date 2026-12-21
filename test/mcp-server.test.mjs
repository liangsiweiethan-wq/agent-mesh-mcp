import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createAgentMeshServer, PACKAGE_VERSION } from '../src/server.mjs';

test('MCP server enforces caller schema, unknown arg rejection, idempotency, and redaction', async () => {
  let sendCount = 0;
  let disposed = false;

  const server = createAgentMeshServer({
    caller: 'claude',
    redactLoopbackPorts: [4321],
    adapters: {
      claude: { list: async () => ({}) },
      codex: {
        read: async () => ({
          target: 'codex',
          note: 'leaked http://127.0.0.1:4321/v1 and ~/.codex/config.toml',
        }),
        send: async ({ prompt }) => {
          sendCount += 1;
          return { target: 'codex', session_id: 'th-1', state: 'inProgress', echoed: prompt };
        },
        dispose() {
          disposed = true;
        },
      },
      agy: { list: async () => ({ target: 'agy', sessions: [] }) },
    },
  });

  const initResp = await server.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25' },
  });
  assert.equal(initResp.result.serverInfo.version, PACKAGE_VERSION);

  const listResp = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(listResp.result.tools.length, 7);
  assert.deepEqual(listResp.result.tools[0].inputSchema.properties.target.enum, ['codex', 'agy', 'dsh', 'pi', 'zcode', 'kimicode']);
  assert.equal(listResp.result.tools[0].inputSchema.properties.profile.type, 'string');

  // Unknown argument rejected
  const badArgResp = await server.handleRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'agent_list', arguments: { target: 'codex', unknown_flag: true } },
  });
  assert.equal(badArgResp.result.isError, true);
  assert.match(badArgResp.result.content[0].text, /Unknown argument/);

  // Redaction applied to claude caller
  const readResp = await server.handleRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'agent_read', arguments: { target: 'codex', session_id: 'th-1' } },
  });
  const readData = JSON.parse(readResp.result.content[0].text);
  assert.doesNotMatch(readData.note, /4321/);
  assert.doesNotMatch(readData.note, /config\.toml/);

  // Self-dispatch rejected
  const selfResp = await server.handleRequest({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'agent_list', arguments: { target: 'claude' } },
  });
  assert.equal(selfResp.result.isError, true);

  // Idempotent send
  const s1 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'agent_send', arguments: { target: 'codex', prompt: 'run tests', idempotency_key: 'k-1' } },
  });
  const s2 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'agent_send', arguments: { target: 'codex', prompt: 'run tests', idempotency_key: 'k-1' } },
  });
  assert.equal(sendCount, 1);
  const d1 = JSON.parse(s1.result.content[0].text);
  const d2 = JSON.parse(s2.result.content[0].text);
  assert.equal(d1.delivery_id, d2.delivery_id);
  assert.equal(d2.deduplicated, true);

  // Invalid profile flag rejected before reaching adapter
  const badProf = await server.handleRequest({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'agent_list', arguments: { target: 'codex', profile: '--evil' } },
  });
  assert.equal(badProf.result.isError, true);
  assert.match(badProf.result.content[0].text, /Invalid profile/);

  server.disposeAdapters();
  assert.equal(disposed, true);
});

test('MCP stdio transport processes JSON-RPC streams and cleans up on close', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines = [];
  stdout.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) lines.push(JSON.parse(line));
    }
  });

  const server = createAgentMeshServer({
    caller: 'agy',
    stdin,
    stdout,
    adapters: {
      claude: { list: async () => ({ target: 'claude', count: 0, sessions: [] }) },
      codex: { list: async () => ({ target: 'codex', count: 0, sessions: [] }) },
      agy: { list: async () => ({ target: 'agy', count: 0, sessions: [] }) },
    },
  });

  const runtime = server.start();
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
  stdin.write('not-valid-json\n');
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_list', arguments: { target: 'claude' } } })}\n`);
  stdin.end();

  await runtime.closePromise;
  assert.equal(lines.length, 3);
  const byId = new Map(lines.map((m) => [m.id, m]));
  assert.deepEqual(byId.get(1), { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal(byId.get(null).error.code, -32700);
  assert.equal(JSON.parse(byId.get(2).result.content[0].text).target, 'claude');
});

test('MCP server decouples wait from lock, preserves receipt on wait failure, enforces answer hops, and validates JSON-RPC 2.0', async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    let sendCalls = 0;
    let interruptSawWhileWaiting = false;
    let waitingNow = false;
    let releaseWait;
    const waitGate = new Promise((r) => {
      releaseWait = r;
    });
    let answerPrompts = [];

    const server = createAgentMeshServer({
      caller: 'claude',
      maxHops: 2,
      defaultConfigPath: '',
      adapters: {
        claude: { list: async () => ({}) },
        codex: {
          send: async ({ prompt, wait_sec }) => {
            assert.equal(wait_sec, 0, 'server must dispatch with wait_sec=0 inside lock');
            sendCalls += 1;
            if (prompt.includes('trigger-fail')) throw new Error('dispatch failed');
            return { target: 'codex', session_id: 'th-1', turn_id: 'turn-7', state: 'inProgress' };
          },
          wait: async ({ expected_turn_id }) => {
            assert.equal(expected_turn_id, 'turn-7');
            waitingNow = true;
            await waitGate;
            waitingNow = false;
            throw new Error('transient wait timeout');
          },
          interrupt: async () => {
            interruptSawWhileWaiting = waitingNow;
            releaseWait();
            return { target: 'codex', session_id: 'th-1', interrupted: true };
          },
          answer: async ({ reason }) => {
            answerPrompts.push(reason);
            return { target: 'codex', session_id: 'th-1', ok: true };
          },
        },
        agy: { list: async () => ({}) },
      },
    });

    // Strict JSON-RPC 2.0 envelope checks
    const badVer = await server.handleRequest({ jsonrpc: '1.0', id: 1, method: 'ping' });
    assert.equal(badVer.error.code, -32600);
    const badId = await server.handleRequest({ jsonrpc: '2.0', id: true, method: 'ping' });
    assert.equal(badId.error.code, -32600);

    // Adapter failure returns isError with zero unhandledRejection
    const errResp = await server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'agent_send', arguments: { target: 'codex', prompt: 'trigger-fail', session_id: 'th-1' } },
    });
    assert.equal(errResp.result.isError, true);

    // Concurrent interrupt runs immediately while send(wait_sec=10) is waiting
    const sendPromise = server.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'agent_send',
        arguments: { target: 'codex', session_id: 'th-1', prompt: 'long work', wait_sec: 10, idempotency_key: 'idem-wait' },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const intResp = await server.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'agent_interrupt', arguments: { target: 'codex', session_id: 'th-1' } },
    });
    assert.equal(JSON.parse(intResp.result.content[0].text).interrupted, true);
    assert.equal(interruptSawWhileWaiting, true);

    // Wait failure preserves receipt; retry with same idempotency_key deduplicates without re-sending
    const sendOut = JSON.parse((await sendPromise).result.content[0].text);
    assert.match(sendOut.wait_error, /transient wait timeout/);
    assert.ok(sendOut.delivery_id);

    const retryOut = JSON.parse(
      (
        await server.handleRequest({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'agent_send',
            arguments: { target: 'codex', session_id: 'th-1', prompt: 'long work', wait_sec: 0, idempotency_key: 'idem-wait' },
          },
        })
      ).result.content[0].text,
    );
    assert.equal(sendCalls, 2); // 1 failed + 1 dispatched (NOT re-dispatched on retry)
    assert.equal(retryOut.deduplicated, true);
    assert.equal(retryOut.delivery_id, sendOut.delivery_id);

    // agent_answer to codex enforces hop tagging and maxHops
    const ansOk = await server.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'agent_answer', arguments: { target: 'codex', session_id: 'th-1', action: 'approve' } },
    });
    assert.equal(ansOk.result.isError, undefined);
    assert.match(answerPrompts[0], /^\[agent-mesh caller=claude hop=1\]/);

    const ansLoop = await server.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'agent_answer',
        arguments: {
          target: 'codex',
          session_id: 'th-1',
          action: 'answer',
          answers: ['[agent-mesh caller=codex hop=2]\nloop'],
        },
      },
    });
    assert.equal(ansLoop.result.isError, true);
    assert.match(ansLoop.result.content[0].text, /Blocked nested relay loop/);

    await new Promise((r) => setImmediate(r));
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('MCP stdio EOF drains slow inflight requests before disposing adapters', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const responses = [];
  let disposedAt = 0;
  let respondedAt = 0;

  stdout.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) {
        respondedAt = Date.now();
        responses.push(JSON.parse(line));
      }
    }
  });

  const server = createAgentMeshServer({
    caller: 'agy',
    defaultConfigPath: '',
    stdin,
    stdout,
    adapters: {
      claude: {
        list: async () => {
          await new Promise((r) => setTimeout(r, 40));
          return { target: 'claude', count: 1, sessions: [{ id: 's1' }] };
        },
        dispose() {
          disposedAt = Date.now();
        },
      },
      codex: { list: async () => ({}) },
      agy: { list: async () => ({}) },
    },
  });

  const runtime = server.start();
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'agent_list', arguments: { target: 'claude' } } })}\n`);
  stdin.end();
  await runtime.closePromise;

  assert.equal(responses.length, 1);
  assert.equal(responses[0].id, 9);
  assert.ok(disposedAt >= respondedAt && respondedAt > 0, 'dispose must wait for inflight response write');
});
