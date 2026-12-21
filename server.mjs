#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentMeshServer, PACKAGE_VERSION } from './src/server.mjs';

function requireArgValue(argv, idx, flag) {
  const val = argv[idx];
  if (val === undefined || val === '' || val.startsWith('-')) {
    throw new Error(`Option ${flag} requires a value.`);
  }
  return val;
}

export function parseArgs(argv) {
  const opts = {
    configPath: undefined,
    caller: undefined,
    ccdtServer: undefined,
    ccdtBin: undefined,
    codexWsUrl: undefined,
    codexSockPath: undefined,
    codexBin: undefined,
    agyBin: undefined,
    dshBin: undefined,
    piBin: undefined,
    zcodeBin: undefined,
    kimiBin: undefined,
    maxHops: undefined,
    showVersion: false,
    showHelp: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--version' || a === '-v') opts.showVersion = true;
    else if (a === '--help' || a === '-h') opts.showHelp = true;
    else if (a === '--config') opts.configPath = requireArgValue(argv, ++i, '--config');
    else if (a === '--caller') opts.caller = requireArgValue(argv, ++i, '--caller');
    else if (a === '--ccdt-server') opts.ccdtServer = requireArgValue(argv, ++i, '--ccdt-server');
    else if (a === '--ccdt-bin') opts.ccdtBin = requireArgValue(argv, ++i, '--ccdt-bin');
    else if (a === '--codex-ws-url') opts.codexWsUrl = requireArgValue(argv, ++i, '--codex-ws-url');
    else if (a === '--codex-sock') opts.codexSockPath = requireArgValue(argv, ++i, '--codex-sock');
    else if (a === '--codex-bin') opts.codexBin = requireArgValue(argv, ++i, '--codex-bin');
    else if (a === '--agy-bin') opts.agyBin = requireArgValue(argv, ++i, '--agy-bin');
    else if (a === '--dsh-bin') opts.dshBin = requireArgValue(argv, ++i, '--dsh-bin');
    else if (a === '--pi-bin') opts.piBin = requireArgValue(argv, ++i, '--pi-bin');
    else if (a === '--zcode-bin') opts.zcodeBin = requireArgValue(argv, ++i, '--zcode-bin');
    else if (a === '--kimi-bin') opts.kimiBin = requireArgValue(argv, ++i, '--kimi-bin');
    else if (a === '--max-hops') opts.maxHops = Number(requireArgValue(argv, ++i, '--max-hops'));
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

const HELP_TEXT = `agent-mesh-mcp v${PACKAGE_VERSION}
Zero-dependency 7-way local MCP bridge for Claude Code (ccdt), Codex Desktop, Antigravity, DSH, Pi, ZCode, and Kimi Code.

Usage:
  agent-mesh-mcp [options]

Options:
  --caller <claude|codex|agy|dsh|pi|zcode|kimicode|manual>  Identify the calling host to block self-dispatch
  --config <path>                     Path to optional config.json
  --ccdt-server <name>                Optional ccdt --server profile name
  --ccdt-bin <path>                   Path or command name for ccdt CLI
  --codex-ws-url <ws://127.0.0.1:P>   Loopback WebSocket URL for shared codex app-server
  --codex-sock <path>                 Fallback Unix domain socket for codex app-server
  --codex-bin <path>                  Path to codex binary
  --agy-bin <path>                    Path or command name for agy CLI
  --dsh-bin <path>                    Path or command name for dsh CLI
  --pi-bin <path>                     Path or command name for pi CLI
  --zcode-bin <path>                  Path to zcode binary or zcode.cjs entrypoint
  --kimi-bin <path>                   Path or command name for kimi CLI
  --max-hops <1..5>                   Max cross-agent relay hops (default: 2)
  -v, --version                       Print version
  -h, --help                          Show this help
`;

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(2);
  }
  if (opts.showVersion) {
    process.stdout.write(`${PACKAGE_VERSION}\n`);
    process.exit(0);
  }
  if (opts.showHelp) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  const server = createAgentMeshServer(opts);
  const runtime = server.start();
  let signalExit = false;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      signalExit = true;
      runtime.shutdown();
    });
  }
  await runtime.closePromise;
  if (signalExit) process.exit(0);
}
