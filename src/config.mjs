import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertValidProfileName, clampInt, VALID_CALLERS } from './guards.mjs';

export const PACKAGE_VERSION = '0.4.0';
const DEFAULT_SIBLING_CONFIG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'config.json');
const FORBIDDEN_PROFILE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const DEFAULT_CONFIG = Object.freeze({
  caller: 'manual',
  maxHops: 2,
  ccdtBin: 'ccdt',
  ccdtServer: '',
  codexWsUrl: 'ws://127.0.0.1:4591',
  codexSockPath: '~/.codex/app-server-control/app-server-control.sock',
  codexBin: '',
  agyBin: 'agy',
  agyAppDataDir: '~/.gemini/antigravity',
  agyCliDataDir: '~/.gemini/antigravity-cli',
  dshBin: 'dsh',
  dshDataDir: '~/.dsh',
  dshHeadlessProfile: 'headless',
  piBin: 'pi',
  piAgentDir: '~/.pi/agent',
  piProfiles: Object.freeze({}),
  zcodeBin: '',
  zcodeDataDir: '~/.zcode/cli',
  kimiBin: 'kimi',
  kimiDataDir: '~/.kimi-code',
  defaultWaitSec: 45,
  maxWaitSec: 120,
  rpcTimeoutMs: 20000,
  idempotencyTtlMs: 300000,
  redactLoopbackPorts: [],
});

export function expandHomePath(raw, home = os.homedir()) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/')) return path.join(home, trimmed.slice(2));
  return trimmed;
}

export function isLoopbackWsUrl(rawUrl) {
  if (!rawUrl) return true;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'ws:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

function parsePortList(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.map(Number).filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535))];
  }
  if (typeof value === 'string' && value.trim()) {
    return [
      ...new Set(
        value
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535),
      ),
    ];
  }
  return [];
}

function normalizeCaller(raw) {
  const c = String(raw || '').trim().toLowerCase();
  if (!c) return 'manual';
  if (!VALID_CALLERS.includes(c)) {
    throw new Error(`Invalid caller "${raw}". Expected one of: ${VALID_CALLERS.join(', ')}`);
  }
  return c;
}

export function resolveExecutable(configured, fallbackSubpath, home = os.homedir()) {
  const expanded = expandHomePath(configured, home);
  if (expanded && expanded.includes(path.sep)) return expanded;
  if (expanded && fallbackSubpath) {
    const localCandidate = path.join(home, fallbackSubpath);
    if (fs.existsSync(localCandidate)) return localCandidate;
  }
  return expanded || (fallbackSubpath ? path.join(home, fallbackSubpath) : '');
}

function normalizePiProfiles(raw, defaultBin, home) {
  if (raw === undefined || raw === null) return {};
  let obj = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      obj = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Invalid AGENT_MESH_PI_PROFILES JSON: ${err?.message || err}`);
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('piProfiles must be a JSON object mapping profile names to { bin?, agentDir? }.');
  }
  const out = {};
  for (const [rawName, val] of Object.entries(obj)) {
    if (FORBIDDEN_PROFILE_KEYS.has(rawName)) {
      throw new Error(`Forbidden piProfiles key: "${rawName}".`);
    }
    const name = assertValidProfileName(rawName, 'piProfiles key');
    if (!name) {
      throw new Error(`Invalid piProfiles key: "${rawName}".`);
    }
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new Error(`piProfiles["${name}"] must be an object.`);
    }
    const bin = val.bin ? resolveExecutable(String(val.bin), '', home) : defaultBin;
    const agentDir = val.agentDir ? expandHomePath(String(val.agentDir), home) : '';
    out[name] = { bin, agentDir };
  }
  return out;
}

function readJsonConfigFile(filePath) {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Config file must contain a JSON object: ${filePath}`);
  }
  return parsed;
}

export function loadConfig({
  configPath = '',
  defaultConfigPath = DEFAULT_SIBLING_CONFIG,
  overrides = {},
  env = process.env,
  home = os.homedir(),
} = {}) {
  const explicitCfgPath = expandHomePath(configPath || env.AGENT_MESH_CONFIG || '', home);
  let fileCfg = {};
  if (explicitCfgPath) {
    if (!fs.existsSync(explicitCfgPath)) {
      throw new Error(`Config file not found: ${explicitCfgPath}`);
    }
    fileCfg = readJsonConfigFile(explicitCfgPath);
  } else if (defaultConfigPath && fs.existsSync(defaultConfigPath)) {
    fileCfg = readJsonConfigFile(defaultConfigPath);
  }

  const envCfg = {};
  if (env.AGENT_MESH_CALLER) envCfg.caller = env.AGENT_MESH_CALLER;
  if (env.AGENT_MESH_MAX_HOPS) envCfg.maxHops = Number(env.AGENT_MESH_MAX_HOPS);
  if (env.AGENT_MESH_CCDT_BIN) envCfg.ccdtBin = env.AGENT_MESH_CCDT_BIN;
  if (env.AGENT_MESH_CCDT_SERVER !== undefined) envCfg.ccdtServer = env.AGENT_MESH_CCDT_SERVER;
  if (env.AGENT_MESH_CODEX_WS_URL !== undefined) envCfg.codexWsUrl = env.AGENT_MESH_CODEX_WS_URL;
  if (env.AGENT_MESH_CODEX_SOCK !== undefined) envCfg.codexSockPath = env.AGENT_MESH_CODEX_SOCK;
  if (env.AGENT_MESH_CODEX_BIN) envCfg.codexBin = env.AGENT_MESH_CODEX_BIN;
  if (env.AGENT_MESH_AGY_BIN) envCfg.agyBin = env.AGENT_MESH_AGY_BIN;
  if (env.AGENT_MESH_AGY_DATA_DIR) envCfg.agyAppDataDir = env.AGENT_MESH_AGY_DATA_DIR;
  if (env.AGENT_MESH_AGY_CLI_DATA_DIR !== undefined) envCfg.agyCliDataDir = env.AGENT_MESH_AGY_CLI_DATA_DIR;
  if (env.AGENT_MESH_DSH_BIN) envCfg.dshBin = env.AGENT_MESH_DSH_BIN;
  if (env.AGENT_MESH_DSH_DATA_DIR) envCfg.dshDataDir = env.AGENT_MESH_DSH_DATA_DIR;
  if (env.AGENT_MESH_DSH_HEADLESS_PROFILE) envCfg.dshHeadlessProfile = env.AGENT_MESH_DSH_HEADLESS_PROFILE;
  if (env.AGENT_MESH_PI_BIN) envCfg.piBin = env.AGENT_MESH_PI_BIN;
  if (env.AGENT_MESH_PI_AGENT_DIR) envCfg.piAgentDir = env.AGENT_MESH_PI_AGENT_DIR;
  if (env.AGENT_MESH_PI_PROFILES !== undefined) envCfg.piProfiles = env.AGENT_MESH_PI_PROFILES;
  if (env.AGENT_MESH_ZCODE_BIN !== undefined) envCfg.zcodeBin = env.AGENT_MESH_ZCODE_BIN;
  if (env.AGENT_MESH_ZCODE_DATA_DIR) envCfg.zcodeDataDir = env.AGENT_MESH_ZCODE_DATA_DIR;
  if (env.AGENT_MESH_KIMI_BIN) envCfg.kimiBin = env.AGENT_MESH_KIMI_BIN;
  if (env.AGENT_MESH_KIMI_DATA_DIR) envCfg.kimiDataDir = env.AGENT_MESH_KIMI_DATA_DIR;
  if (env.AGENT_MESH_REDACT_PORTS) envCfg.redactLoopbackPorts = parsePortList(env.AGENT_MESH_REDACT_PORTS);

  const cleanOverrides = {};
  for (const [k, v] of Object.entries(overrides || {})) {
    if (v !== undefined) cleanOverrides[k] = v;
  }

  const merged = { ...DEFAULT_CONFIG, ...fileCfg, ...envCfg, ...cleanOverrides };
  const caller = normalizeCaller(merged.caller);
  const codexWsUrl = String(merged.codexWsUrl ?? '').trim();
  if (codexWsUrl && !isLoopbackWsUrl(codexWsUrl)) {
    throw new Error(`Refused non-loopback codexWsUrl: "${codexWsUrl}" (only ws://127.0.0.1, localhost, or [::1] allowed).`);
  }

  const maxWaitSec = clampInt(merged.maxWaitSec, DEFAULT_CONFIG.maxWaitSec, 10, 300);
  const defaultWaitSec = clampInt(merged.defaultWaitSec, DEFAULT_CONFIG.defaultWaitSec, 5, maxWaitSec);
  const piBin = resolveExecutable(merged.piBin, '', home) || 'pi';
  const dshHeadlessProfile = assertValidProfileName(merged.dshHeadlessProfile, 'dshHeadlessProfile') || 'headless';

  return {
    caller,
    maxHops: clampInt(merged.maxHops, DEFAULT_CONFIG.maxHops, 1, 5),
    ccdtBin: resolveExecutable(merged.ccdtBin, '.local/bin/ccdt', home),
    ccdtServer: String(merged.ccdtServer || '').trim(),
    codexWsUrl,
    codexSockPath: expandHomePath(merged.codexSockPath, home),
    codexBin: expandHomePath(merged.codexBin, home),
    agyBin: resolveExecutable(merged.agyBin, '.local/bin/agy', home),
    agyAppDataDir: expandHomePath(merged.agyAppDataDir, home),
    agyCliDataDir: expandHomePath(merged.agyCliDataDir, home),
    dshBin: resolveExecutable(merged.dshBin, '.local/bin/dsh', home),
    dshDataDir: expandHomePath(merged.dshDataDir, home),
    dshHeadlessProfile,
    piBin,
    piAgentDir: expandHomePath(merged.piAgentDir, home),
    piProfiles: normalizePiProfiles(merged.piProfiles, piBin, home),
    zcodeBin: expandHomePath(merged.zcodeBin, home),
    zcodeDataDir: expandHomePath(merged.zcodeDataDir, home),
    kimiBin: resolveExecutable(merged.kimiBin, '.kimi-code/bin/kimi', home),
    kimiDataDir: expandHomePath(merged.kimiDataDir, home),
    defaultWaitSec,
    maxWaitSec,
    rpcTimeoutMs: clampInt(merged.rpcTimeoutMs, DEFAULT_CONFIG.rpcTimeoutMs, 2000, 120000),
    idempotencyTtlMs: clampInt(merged.idempotencyTtlMs, DEFAULT_CONFIG.idempotencyTtlMs, 10000, 3600000),
    redactLoopbackPorts: parsePortList(merged.redactLoopbackPorts),
  };
}
