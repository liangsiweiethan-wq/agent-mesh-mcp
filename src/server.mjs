import readline from 'node:readline';
import { createAgyDesktopAdapter } from './adapters/agy-desktop.mjs';
import { createClaudeCcdtAdapter } from './adapters/claude-ccdt.mjs';
import { createCodexDaemonAdapter } from './adapters/codex-daemon.mjs';
import { loadConfig, PACKAGE_VERSION } from './config.mjs';
import { createDeliveryStore } from './delivery-store.mjs';
import {
  assertTargetAllowed,
  assertValidOptionalToken,
  assertValidSessionId,
  checkAndTagHop,
  scrubDeep,
} from './guards.mjs';
import { buildToolsSchema } from './tools-schema.mjs';

export { PACKAGE_VERSION };
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function makeToolResult(data, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function assertAllowedKeys(toolDef, args) {
  const allowed = new Set(Object.keys(toolDef.inputSchema.properties || {}));
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown argument "${key}" for tool "${toolDef.name}".`);
    }
  }
}

export function createAgentMeshServer(options = {}) {
  const {
    adapters = null,
    stdin = process.stdin,
    stdout = process.stdout,
    configPath = '',
    env = process.env,
    ...overrides
  } = options;

  const cfg = loadConfig({ configPath, overrides, env });
  const normCaller = cfg.caller;
  const scrubOpts = {
    forClaude: normCaller === 'claude',
    redactLoopbackPorts: cfg.redactLoopbackPorts,
  };

  const registry = adapters || {
    claude: createClaudeCcdtAdapter({
      ccdtBin: cfg.ccdtBin,
      defaultServer: cfg.ccdtServer,
      defaultWaitSec: cfg.defaultWaitSec,
      maxWaitSec: cfg.maxWaitSec,
      rpcTimeoutMs: cfg.rpcTimeoutMs,
    }),
    codex: createCodexDaemonAdapter({
      codexBin: cfg.codexBin,
      wsUrl: cfg.codexWsUrl,
      sockPath: cfg.codexSockPath,
      defaultWaitSec: cfg.defaultWaitSec,
      maxWaitSec: cfg.maxWaitSec,
      rpcTimeoutMs: cfg.rpcTimeoutMs,
    }),
    agy: createAgyDesktopAdapter({
      appDataDir: cfg.agyAppDataDir,
      agyBin: cfg.agyBin,
      defaultWaitSec: cfg.defaultWaitSec,
      maxWaitSec: cfg.maxWaitSec,
    }),
  };

  const deliveryStore = createDeliveryStore({ ttlMs: cfg.idempotencyTtlMs });
  const tools = buildToolsSchema(normCaller);
  const toolsByName = new Map(tools.map((t) => [t.name, t]));

  async function handleToolCall(name, args = {}) {
    const toolDef = toolsByName.get(name);
    if (!toolDef) throw new Error(`Unknown tool: ${name}`);
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error('Tool arguments must be a JSON object.');
    }
    assertAllowedKeys(toolDef, args);

    const target = assertTargetAllowed(normCaller, args.target);
    const adapter = registry[target];
    if (!adapter) {
      throw new Error(`No adapter configured for target "${target}".`);
    }

    let result;
    if (name === 'agent_list') {
      result = await adapter.list(args);
    } else if (name === 'agent_read') {
      const sid = assertValidSessionId(args.session_id);
      result = await adapter.read({ ...args, session_id: sid });
    } else if (name === 'agent_send') {
      const sid = args.session_id !== undefined ? assertValidSessionId(args.session_id) : undefined;
      const idemKey = assertValidOptionalToken(args.idempotency_key, 'idempotency_key');
      const { taggedPrompt, hop } = checkAndTagHop(args.prompt, normCaller, cfg.maxHops);
      result = await deliveryStore.executeWithIdempotency({
        scopeKey: `send:${target}:${sid || 'new'}`,
        idempotencyKey: idemKey,
        lockKey: `${target}:${sid || 'create'}`,
        fn: async () => {
          const out = await adapter.send({ ...args, ...(sid ? { session_id: sid } : {}), prompt: taggedPrompt });
          return { ...out, caller: normCaller, hop };
        },
      });
    } else if (name === 'agent_steer') {
      const sid = assertValidSessionId(args.session_id);
      const idemKey = assertValidOptionalToken(args.idempotency_key, 'idempotency_key');
      const { taggedPrompt, hop } = checkAndTagHop(args.prompt, normCaller, cfg.maxHops);
      result = await deliveryStore.executeWithIdempotency({
        scopeKey: `steer:${target}:${sid}`,
        idempotencyKey: idemKey,
        lockKey: `${target}:${sid}`,
        fn: async () => {
          const out = await adapter.steer({ ...args, session_id: sid, prompt: taggedPrompt });
          return { ...out, caller: normCaller, hop };
        },
      });
    } else if (name === 'agent_interrupt') {
      const sid = assertValidSessionId(args.session_id);
      result = await deliveryStore.runSerialized(`${target}:${sid}`, () => adapter.interrupt({ ...args, session_id: sid }));
    } else if (name === 'agent_wait') {
      const sid = assertValidSessionId(args.session_id);
      result = await adapter.wait({ ...args, session_id: sid });
    } else if (name === 'agent_answer') {
      const sid = assertValidSessionId(args.session_id);
      if (!args.action) throw new Error('agent_answer requires "action".');
      result = await deliveryStore.runSerialized(`${target}:${sid}`, () => adapter.answer({ ...args, session_id: sid }));
    }

    return scrubDeep(result, scrubOpts);
  }

  async function handleRequest(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const isNotification = msg.id === undefined;
    const method = msg.method;
    if (typeof method !== 'string') {
      return isNotification ? null : { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Invalid Request' } };
    }
    if (isNotification) return null;

    if (method === 'initialize') {
      const reqVer = msg.params?.protocolVersion;
      const protocolVersion = PROTOCOLS.includes(reqVer) ? reqVer : PROTOCOLS[0];
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'agent-mesh-mcp', version: PACKAGE_VERSION },
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id: msg.id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id: msg.id, result: { tools } };
    }
    if (method === 'tools/call') {
      const toolName = msg.params?.name;
      const toolArgs = msg.params?.arguments ?? {};
      if (typeof toolName !== 'string' || !toolName) {
        return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'tools/call requires params.name' } };
      }
      try {
        const out = await handleToolCall(toolName, toolArgs);
        return { jsonrpc: '2.0', id: msg.id, result: makeToolResult(out, false) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: makeToolResult(scrubDeep({ error: message }, scrubOpts), true),
        };
      }
    }
    return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  function disposeAdapters() {
    for (const adapter of Object.values(registry)) {
      try {
        adapter?.dispose?.();
      } catch {
        // ignore dispose errors
      }
    }
  }

  function start() {
    const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity });
    const inflight = new Set();
    let closed = false;
    let resolveClose;
    const closePromise = new Promise((resolve) => {
      resolveClose = resolve;
    });

    const shutdown = () => {
      if (closed) return;
      closed = true;
      rl.close();
      disposeAdapters();
      Promise.allSettled([...inflight]).finally(() => resolveClose());
    };

    rl.on('line', (line) => {
      if (closed) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
        return;
      }
      const p = handleRequest(msg)
        .then((resp) => {
          if (resp && !closed) stdout.write(`${JSON.stringify(resp)}\n`);
        })
        .catch((err) => {
          if (msg?.id !== undefined && !closed) {
            const safeMsg = scrubDeep(err instanceof Error ? err.message : String(err), scrubOpts);
            stdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32603, message: safeMsg },
              })}\n`,
            );
          }
        })
        .finally(() => inflight.delete(p));
      inflight.add(p);
    });

    rl.on('close', () => shutdown());
    return { shutdown, closePromise };
  }

  return { handleRequest, handleToolCall, start, disposeAdapters, tools, caller: normCaller, config: cfg };
}
