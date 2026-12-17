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
  assert.deepEqual(listResp.result.tools[0].inputSchema.properties.target.enum, ['codex', 'agy']);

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
