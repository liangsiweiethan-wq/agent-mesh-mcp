import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installPackage } from '../scripts/install.mjs';
import { callConversationService, createAgyDesktopAdapter } from '../src/adapters/agy-desktop.mjs';
import { createCodexDaemonAdapter } from '../src/adapters/codex-daemon.mjs';
import { scrubText } from '../src/guards.mjs';
import { createAgentMeshServer } from '../src/server.mjs';
import { computeAcceptKey, connectLoopbackWebSocket } from '../src/ws-client.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('P1-1: agy keeps blocking concurrent spawns across steer timeout, interrupt, kill error, and disposes live cancelling child', async () => {
  const children = [];
  let killThrows = false;
  const makeUnresponsiveChild = (pid) => {
    const c = Object.assign(new EventEmitter(), {
      pid,
      exitCode: null,
      signalCode: null,
      signals: [],
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill(sig) {
        this.signals.push(sig);
        if (killThrows) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      },
    });
    children.push(c);
    return c;
  };

  const adapter = createAgyDesktopAdapter({
    cancelTimeoutMs: 60,
    discoverImpl: () => ({ hostname: '127.0.0.1', port: 44444, csrfToken: 'tok' }),
    spawnImpl: () => makeUnresponsiveChild(2000 + children.length),
    rpcImpl: async (_srv, _m, body) => ({ conversation: { id: body.conversationId, state: { runState: 'RUN_STATE_IDLE' } } }),
  });

  await adapter.send({ session_id: 'conv-1', prompt: 'first' });
  assert.equal(children.length, 1);

  // First steer times out -> refuses replacement, AND retry steer + send STILL refuse while child is alive
  await assert.rejects(() => adapter.steer({ session_id: 'conv-1', prompt: 'second' }), /refusing concurrent resume/);
  await assert.rejects(() => adapter.steer({ session_id: 'conv-1', prompt: 'third' }), /refusing concurrent resume/);
  await assert.rejects(() => adapter.send({ session_id: 'conv-1', prompt: 'fourth' }), /still running or exiting/);
  assert.equal(children.length, 1);

  // Child error event with pid or non-ESRCH kill error must NOT be treated as exit
  killThrows = true;
  children[0].emit('error', new Error('non-fatal stream error'));
  await assert.rejects(() => adapter.steer({ session_id: 'conv-1', prompt: 'fifth' }), /refusing concurrent resume/);
  assert.equal(children.length, 1);

  // Interrupt without exit still blocks send, and dispose still signals live cancelling child
  killThrows = false;
  await adapter.interrupt({ session_id: 'conv-1' });
  await assert.rejects(() => adapter.send({ session_id: 'conv-1', prompt: 'sixth' }), /still running or exiting/);
  const sigCountBeforeDispose = children[0].signals.length;
  adapter.dispose();
  assert.ok(children[0].signals.length > sigCountBeforeDispose, 'dispose must still terminate live cancelling child');
});

test('P1-2 & P2-5: bin/codex-desktop-shared uses real kernel argv matching and preserves custom log dir permissions', () => {
  const scriptSrc = fs.readFileSync(path.join(REPO_ROOT, 'bin', 'codex-desktop-shared'), 'utf8');
  assert.match(scriptSrc, /kern_procargs2/i);
  assert.match(scriptSrc, /\/proc\/\{pid\}\/cmdline/);
  assert.match(scriptSrc, /pgrep -u/);

  // Extract and exercise the exact restart-all Python argv matcher + real kernel argv reader
  const startMarker = 'def read_pid_argv(pid):';
  const endMarker = 'out = subprocess.run(["ps"';
  const sIdx = scriptSrc.indexOf(startMarker);
  const eIdx = scriptSrc.indexOf(endMarker, sIdx);
  assert.ok(sIdx > 0 && eIdx > sIdx, 'Could not locate read_pid_argv/match_shared_app_server block');
  const matcherCode = scriptSrc.slice(sIdx, eIdx);

  const probePy = [
    'import ctypes, json, os, sys',
    'bin_path = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"',
    'bin_real = bin_path',
    'ws_url = "ws://127.0.0.1:4591"',
    matcherCode,
    'self_info = read_pid_argv(os.getpid())',
    'res = {',
    '  "self_read": bool(self_info and len(self_info[1]) >= 1),',
    '  "real_server": match_shared_app_server(bin_path, [bin_path, "-c", "features.code_mode_host=true", "app-server", "--listen", ws_url]),',
    '  "normal_exec_task": match_shared_app_server(bin_path, [bin_path, "exec", "explain app-server --listen ws://127.0.0.1:4591"]),',
    '  "wrong_port": match_shared_app_server(bin_path, [bin_path, "app-server", "--listen", "ws://127.0.0.1:45910"]),',
    '  "after_double_dash": match_shared_app_server(bin_path, [bin_path, "app-server", "--", "--listen", ws_url]),',
    '  "wrong_bin": match_shared_app_server("/usr/local/bin/other", ["/usr/local/bin/other", "app-server", "--listen", ws_url]),',
    '  "spoofed_argv0": match_shared_app_server("/usr/local/bin/other", [bin_path, "app-server", "--listen", ws_url]),',
    '}',
    'print(json.dumps(res))',
  ].join('\n');

  const pyBin = fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';
  const parsed = JSON.parse(execFileSync(pyBin, ['-c', probePy], { encoding: 'utf8' }));
  assert.equal(parsed.self_read, true);
  assert.equal(parsed.real_server, true);
  assert.equal(parsed.normal_exec_task, false);
  assert.equal(parsed.wrong_port, false);
  assert.equal(parsed.after_double_dash, false);
  assert.equal(parsed.wrong_bin, false);
  assert.equal(parsed.spoofed_argv0, false);
  assert.match(scriptSrc, /if not dir_existed or os\.path\.abspath\(log_dir\) == os\.path\.abspath\(default_state_dir\):/);
});

test('P2-1, P2-4 & Claude P2-1/P2-3: wait preserves idempotency TTL, invalid params rejected, shutdown exits immediately, and JSON secrets scrubbed', async () => {
  let sends = 0;
  const server = createAgentMeshServer({
    caller: 'claude',
    idempotencyTtlMs: 10000,
    defaultConfigPath: '',
    adapters: {
      claude: { list: async () => ({}) },
      codex: {
        send: async () => {
          sends += 1;
          return { target: 'codex', session_id: 'th-1', turn_id: 't-1', state: 'inProgress' };
        },
        wait: async () => new Promise((resolve) => setTimeout(() => resolve({ target: 'codex', session_id: 'th-1', state: 'completed' }), 30)),
      },
      agy: { list: async () => ({}) },
    },
  });

  // Invalid primitive params rejected with -32602
  const badParams = await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'ping', params: 1 });
  assert.equal(badParams.error.code, -32602);
  const badArrParams = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: ['x'] });
  assert.equal(badArrParams.error.code, -32602);

  // Serialized JSON secrets inside strings are scrubbed (including secret/token and escaped quotes)
  const scrubbed = scrubText('{"csrfToken":"raw-secret-123","apiKey":"raw-api-456","secret":"s1","token":"t1","password":"a\\"tail-leak","ok":true}');
  assert.doesNotMatch(scrubbed, /raw-secret-123|raw-api-456|s1|t1|tail-leak/);

  // Send with wait_sec=0 then retry with wait_sec=15 extends cached TTL and deduplicates further retries
  const r0 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 30,
    method: 'tools/call',
    params: { name: 'agent_send', arguments: { target: 'codex', session_id: 'th-1', prompt: 'go', wait_sec: 0, idempotency_key: 'k-ttl' } },
  });
  const r1 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'agent_send', arguments: { target: 'codex', session_id: 'th-1', prompt: 'go', wait_sec: 15, idempotency_key: 'k-ttl' } },
  });
  const r2 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'agent_send', arguments: { target: 'codex', session_id: 'th-1', prompt: 'go', wait_sec: 0, idempotency_key: 'k-ttl' } },
  });
  assert.equal(sends, 1);
  assert.equal(JSON.parse(r2.result.content[0].text).deduplicated, true);
  assert.equal(JSON.parse(r0.result.content[0].text).delivery_id, JSON.parse(r1.result.content[0].text).delivery_id);
  assert.equal(JSON.parse(r1.result.content[0].text).delivery_id, JSON.parse(r2.result.content[0].text).delivery_id);

  // Signal shutdown stops waiting on RPCs immediately AND awaits bounded SIGTERM -> SIGKILL child cleanup
  const sigs = [];
  const stubbornChild = Object.assign(new EventEmitter(), {
    pid: 33333,
    exitCode: null,
    signalCode: null,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill(sig) {
      sigs.push(sig);
      if (sig === 'SIGKILL') {
        this.signalCode = 'SIGKILL';
        this.emit('exit', null, 'SIGKILL');
      }
    },
  });
  const agyAdapter = createAgyDesktopAdapter({
    cancelTimeoutMs: 100,
    discoverImpl: () => ({ hostname: '127.0.0.1', port: 44444, csrfToken: 'tok' }),
    spawnImpl: () => stubbornChild,
    rpcImpl: async (_s, _m, body) => ({ conversation: { id: body.conversationId, state: { runState: 'RUN_STATE_IDLE' } } }),
  });
  await agyAdapter.send({ session_id: 'conv-sig', prompt: 'run' });

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let neverResolveWait = false;
  const sigServer = createAgentMeshServer({
    caller: 'codex',
    defaultConfigPath: '',
    stdin,
    stdout,
    adapters: {
      claude: {
        wait: async () => {
          neverResolveWait = true;
          return await new Promise(() => {});
        },
      },
      codex: {},
      agy: agyAdapter,
    },
  });
  const rt = sigServer.start();
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'agent_wait', arguments: { target: 'claude', session_id: 's1' } } })}\n`);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(neverResolveWait, true);
  const t0 = Date.now();
  rt.shutdown();
  await rt.closePromise;
  assert.ok(Date.now() - t0 < 300, 'shutdown() must complete bounded disposal without waiting on inflight wait RPC');
  assert.deepEqual(sigs, ['SIGTERM', 'SIGKILL'], 'shutdown() must escalate to SIGKILL before resolving closePromise');
});

test('P2-2, P2-3, P2-4 & P2-6: codex expected_turn_id priority, agy invalid-JSON zero leak, strict WS close frames, and APFS case overlap', async () => {
  // P2-2: completed expected_turn_id wins even when a newer turn sets waitingOnApproval
  const codex = createCodexDaemonAdapter({
    pollIntervalMs: 10,
    rpcSessionImpl: async (_o, fn) =>
      fn({
        request: async (method) => {
          if (method === 'thread/read') {
            return { thread: { id: 'th-x', status: { type: 'active', activeFlags: ['waitingOnApproval'] } } };
          }
          if (method === 'thread/turns/list') {
            return {
              data: [
                { id: 'turn-B', status: 'inProgress', items: [] },
                { id: 'turn-A', status: 'completed', items: [{ type: 'agentMessage', text: 'done A' }] },
              ],
            };
          }
          return {};
        },
      }),
  });
  const waited = await codex.wait({ session_id: 'th-x', timeout_sec: 5, expected_turn_id: 'turn-A' });
  assert.equal(waited.state, 'completed');

  // P2-3: HTTP 200 with malformed JSON never leaks CSRF token prefix via JSON.parse error message
  const secretCsrf = 'TOP_SECRET_CSRF_PREFIX_999';
  const badJsonServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(`${secretCsrf} not-json`);
  });
  await new Promise((r) => badJsonServer.listen(0, '127.0.0.1', r));
  try {
    const { port } = badJsonServer.address();
    await assert.rejects(
      () => callConversationService({ hostname: '127.0.0.1', port, csrfToken: secretCsrf }, 'GetConversation', {}),
      (err) => {
        assert.doesNotMatch(err.message, /TOP_SECRET/);
        assert.match(err.message, /returned invalid JSON/);
        return true;
      },
    );
  } finally {
    badJsonServer.close();
  }

  // P2-4: strict RFC 6455 close frame payload validation (1-byte, reserved code 1005, invalid UTF-8 reason)
  const badCloses = [
    { name: '1-byte close', payload: Buffer.from([0x03]), match: /1-byte payload/i },
    { name: 'reserved code 1005', payload: Buffer.from([0x03, 0xed]), match: /invalid status code 1005/i },
    { name: 'invalid UTF-8 reason', payload: Buffer.from([0x03, 0xe8, 0xff, 0xfe]), match: /invalid UTF-8 reason/i },
  ];
  for (const tc of badCloses) {
    let srvSock = null;
    const srv = http.createServer();
    srv.on('upgrade', (req, socket) => {
      srvSock = socket;
      const accept = computeAcceptKey(req.headers['sec-websocket-key']);
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.write(Buffer.concat([Buffer.from([0x88, tc.payload.length]), tc.payload]));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const ws = await connectLoopbackWebSocket({ wsUrl: `ws://127.0.0.1:${srv.address().port}` }, 2000);
      const err = await new Promise((resolve) => ws.onClose((e) => resolve(e)));
      assert.ok(err instanceof Error, `Expected error for ${tc.name}`);
      assert.match(err.message, tc.match);
    } finally {
      srvSock?.destroy();
      srv.closeAllConnections?.();
      srv.close();
    }
  }

  // P2-6: case-variant repo path on case-insensitive FS (macOS APFS) must be rejected as repo overlap
  const upperBasename = path.basename(REPO_ROOT).toUpperCase();
  const caseVariantRepo = path.join(path.dirname(REPO_ROOT), upperBasename);
  if (fs.existsSync(caseVariantRepo)) {
    assert.throws(
      () => installPackage({ repoRoot: REPO_ROOT, targetDir: path.join(caseVariantRepo, 'src', 'install-probe'), dryRun: true }),
      /repository path overlap/,
    );
  }
});
