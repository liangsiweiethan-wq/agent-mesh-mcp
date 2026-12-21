import readline from 'node:readline';
import { createAgyDesktopAdapter } from './adapters/agy-desktop.mjs';
import { createClaudeCcdtAdapter } from './adapters/claude-ccdt.mjs';
import { createCodexDaemonAdapter } from './adapters/codex-daemon.mjs';
import { createDshAdapter } from './adapters/dsh-adapter.mjs';
import { createKimiAdapter } from './adapters/kimi-adapter.mjs';
import { createPiAdapter } from './adapters/pi-adapter.mjs';
import { createZcodeAdapter } from './adapters/zcode-adapter.mjs';
import { loadConfig, PACKAGE_VERSION } from './config.mjs';
import { createDeliveryStore } from './delivery-store.mjs';
import {
  assertTargetAllowed,
  assertValidOptionalToken,
  assertValidProfileName,
  assertValidSessionId,
  checkAndTagHop,
  clampInt,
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

function isValidJsonRpcId(id) {
  if (id === null) return true;
  if (typeof id === 'string') return true;
  if (typeof id === 'number' && Number.isFinite(id)) return true;
  return false;
}

export function createAgentMeshServer(options = {}) {
  const {
    adapters = null,
    stdin = process.stdin,
    stdout = process.stdout,
    configPath = '',
    defaultConfigPath,
    env = process.env,
    ...overrides
  } = options;

  const cfg = loadConfig({
    configPath,
    ...(defaultConfigPath !== undefined ? { defaultConfigPath } : {}),
    overrides,
    env,
  });
  const normCaller = cfg.caller;
  const scrubOpts = {
    forClaude: normCaller === 'claude',
    redactLoopbackPorts: cfg.redactLoopbackPorts,
  };

  const baseOpts = {
    defaultWaitSec: cfg.defaultWaitSec,
    maxWaitSec: cfg.maxWaitSec,
    rpcTimeoutMs: cfg.rpcTimeoutMs,
  };
  const scrubbedOpts = { ...baseOpts, scrubOpts };
  const registry = adapters || {
    claude: createClaudeCcdtAdapter({ ...baseOpts, ccdtBin: cfg.ccdtBin, defaultServer: cfg.ccdtServer }),
    codex: createCodexDaemonAdapter({ ...baseOpts, codexBin: cfg.codexBin, wsUrl: cfg.codexWsUrl, sockPath: cfg.codexSockPath }),
    agy: createAgyDesktopAdapter({ ...scrubbedOpts, appDataDir: cfg.agyAppDataDir, cliDataDir: cfg.agyCliDataDir, agyBin: cfg.agyBin }),
    dsh: createDshAdapter({ ...scrubbedOpts, dshBin: cfg.dshBin, dataDir: cfg.dshDataDir, headlessProfile: cfg.dshHeadlessProfile }),
    pi: createPiAdapter({ ...scrubbedOpts, piBin: cfg.piBin, agentDir: cfg.piAgentDir, piProfiles: cfg.piProfiles }),
    zcode: createZcodeAdapter({ ...scrubbedOpts, zcodeBin: cfg.zcodeBin, dataDir: cfg.zcodeDataDir }),
    kimicode: createKimiAdapter({ ...scrubbedOpts, kimiBin: cfg.kimiBin, dataDir: cfg.kimiDataDir }),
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
    const profile = assertValidProfileName(args.profile, 'profile');
    const adapter = registry[target];
    if (!adapter) {
      throw new Error(`No adapter configured for target "${target}".`);
    }

    const baseArgs = profile !== undefined ? { ...args, profile } : { ...args };
    const canonicalSid = (rawSid) => (rawSid && typeof adapter.resolveId === 'function' ? adapter.resolveId(rawSid) : rawSid);
    let result;
    if (name === 'agent_list') {
      result = await adapter.list(baseArgs);
    } else if (name === 'agent_read') {
      const sid = canonicalSid(assertValidSessionId(args.session_id));
      result = await adapter.read({ ...baseArgs, session_id: sid });
    } else if (name === 'agent_send') {
      const sid = args.session_id !== undefined ? canonicalSid(assertValidSessionId(args.session_id)) : undefined;
      const idemKey = assertValidOptionalToken(args.idempotency_key, 'idempotency_key');
      const { taggedPrompt, hop } = checkAndTagHop(args.prompt, normCaller, cfg.maxHops);
      const waitSec = clampInt(args.wait_sec, 0, 0, cfg.maxWaitSec);

      const lockKey = sid ? `${target}:${sid}` : `${target}:${profile || 'default'}:create`;
      const enqueuedEpoch = sid ? deliveryStore.getInterruptEpoch(lockKey) : null;
      const scopeKey = sid ? `send:${target}:${sid}` : `send:${target}:${profile || 'default'}:new`;
      const dispatched = await deliveryStore.executeWithIdempotency({
        scopeKey,
        idempotencyKey: idemKey,
        lockKey,
        minTtlMs: waitSec > 0 ? cfg.idempotencyTtlMs + waitSec * 1000 : 0,
        fn: async () => {
          if (sid && deliveryStore.getInterruptEpoch(lockKey) !== enqueuedEpoch) {
            throw new Error(`agent_send aborted because ${target} session ${sid} was interrupted while queued.`);
          }
          const out = await adapter.send({
            ...baseArgs,
            ...(sid ? { session_id: sid } : {}),
            prompt: taggedPrompt,
            wait_sec: 0,
          });
          return { ...out, caller: normCaller, hop };
        },
      });

      if (waitSec > 0 && dispatched.session_id && dispatched.state !== 'awaiting_approval') {
        try {
          const waited = await adapter.wait({
            ...(profile !== undefined ? { profile } : {}),
            session_id: dispatched.session_id,
            timeout_sec: waitSec,
            ...(dispatched.turn_id ? { expected_turn_id: dispatched.turn_id } : {}),
          });
          result = {
            ...waited,
            caller: dispatched.caller,
            hop: dispatched.hop,
            delivery_id: dispatched.delivery_id,
            ...(dispatched.deduplicated ? { deduplicated: true } : {}),
          };
        } catch (waitErr) {
          result = {
            ...dispatched,
            wait_error: waitErr instanceof Error ? waitErr.message : String(waitErr),
          };
        }
      } else {
        result = dispatched;
      }
    } else if (name === 'agent_steer') {
      const sid = canonicalSid(assertValidSessionId(args.session_id));
      const idemKey = assertValidOptionalToken(args.idempotency_key, 'idempotency_key');
      const { taggedPrompt, hop } = checkAndTagHop(args.prompt, normCaller, cfg.maxHops);
      const lockKey = `${target}:${sid}`;
      const enqueuedEpoch = deliveryStore.getInterruptEpoch(lockKey);
      result = await deliveryStore.executeWithIdempotency({
        scopeKey: `steer:${target}:${sid}`,
        idempotencyKey: idemKey,
        lockKey,
        fn: async () => {
          if (deliveryStore.getInterruptEpoch(lockKey) !== enqueuedEpoch) {
            throw new Error(`agent_steer aborted because ${target} session ${sid} was interrupted while queued.`);
          }
          const out = await adapter.steer({ ...baseArgs, session_id: sid, prompt: taggedPrompt });
          return { ...out, caller: normCaller, hop };
        },
      });
    } else if (name === 'agent_interrupt') {
      const rawSid = assertValidSessionId(args.session_id);
      const sid = canonicalSid(rawSid);
      deliveryStore.bumpInterruptEpoch(`${target}:${sid}`);
      if (sid !== rawSid) deliveryStore.bumpInterruptEpoch(`${target}:${rawSid}`);
      result = await adapter.interrupt({ ...baseArgs, session_id: sid });
    } else if (name === 'agent_wait') {
      const sid = canonicalSid(assertValidSessionId(args.session_id));
      result = await adapter.wait({ ...baseArgs, session_id: sid });
    } else if (name === 'agent_answer') {
      const sid = canonicalSid(assertValidSessionId(args.session_id));
      if (!args.action) throw new Error('agent_answer requires "action".');
      let answerArgs = { ...baseArgs, session_id: sid };
      if (target !== 'claude') {
        const rawText =
          args.action === 'approve'
            ? args.reason || 'Approved. Please proceed.'
            : args.action === 'deny'
              ? args.reason || 'Denied. Please stop and revise the plan.'
              : Array.isArray(args.answers) && args.answers.length > 0
                ? args.answers.join('\n')
                : args.reason || '';
        const { taggedPrompt, hop } = checkAndTagHop(rawText, normCaller, cfg.maxHops);
        answerArgs = { ...answerArgs, reason: taggedPrompt, answers: [taggedPrompt] };
        result = await deliveryStore.runSerialized(`${target}:${sid}`, async () => {
          const out = await adapter.answer(answerArgs);
          return { ...out, caller: normCaller, hop };
        });
      } else {
        result = await deliveryStore.runSerialized(`${target}:${sid}`, () => adapter.answer(answerArgs));
      }
    }

    return scrubDeep(result, scrubOpts);
  }

  async function handleRequest(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    if (hasId && !isValidJsonRpcId(msg.id)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: id must be string, number, or null' } };
    }
    const respId = hasId ? msg.id : null;
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) {
      return { jsonrpc: '2.0', id: respId, error: { code: -32600, message: 'Invalid Request' } };
    }
    if (!hasId) return null;

    if (
      Object.hasOwn(msg, 'params') &&
      msg.params !== undefined &&
      (msg.params === null || typeof msg.params !== 'object' || Array.isArray(msg.params))
    ) {
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Invalid params: expected JSON object' } };
    }

    const method = msg.method;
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

  let disposePromise = null;
  function disposeAdapters() {
    if (disposePromise) return disposePromise;
    disposePromise = Promise.allSettled(
      Object.values(registry).map((adapter) => {
        try {
          return adapter?.dispose?.();
        } catch {
          return undefined;
        }
      }),
    ).then(() => undefined);
    return disposePromise;
  }

  function start() {
    const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity });
    const inflight = new Set();
    let accepting = true;
    let aborted = false;
    let resolveClose;
    const closePromise = new Promise((resolve) => {
      resolveClose = resolve;
    });

    const finalize = ({ immediate = false } = {}) => {
      if (!accepting && (!immediate || aborted)) return;
      accepting = false;
      rl.close();
      if (immediate) {
        aborted = true;
        disposeAdapters().finally(() => resolveClose());
        return;
      }
      Promise.allSettled([...inflight])
        .then(() => disposeAdapters())
        .finally(() => resolveClose());
    };

    rl.on('line', (line) => {
      if (!accepting) return;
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
          if (resp && !aborted) stdout.write(`${JSON.stringify(resp)}\n`);
        })
        .catch((err) => {
          if (msg && Object.hasOwn(msg, 'id') && msg.id !== undefined && isValidJsonRpcId(msg.id) && !aborted) {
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

    rl.on('close', () => finalize({ immediate: false }));
    return { shutdown: () => finalize({ immediate: true }), closePromise };
  }

  return { handleRequest, handleToolCall, start, disposeAdapters, tools, caller: normCaller, config: cfg };
}
