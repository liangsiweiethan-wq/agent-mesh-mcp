import { spawn } from 'node:child_process';
import { createPiRpcClient } from './pi-rpc.mjs';

export function createPiRpcPool({
  rpcTimeoutMs = 20000,
  cancelTimeoutMs = 3000,
  rpcIdleTtlMs = 300000,
  maxRpcClients = 8,
  scrubOpts = {},
  spawnImpl = spawn,
} = {}) {
  const rpcClients = new Map();
  const startingClients = new Map();
  const interruptGens = new Map();
  const exitTombstones = new Map();
  let idleSweepTimer = null;
  let disposed = false;

  const clientKey = (profileName, sid) => `${profileName}:${sid}`;
  const getInterruptGen = (sid) => interruptGens.get(sid) || 0;
  const bumpInterruptGen = (sid) => {
    const next = getInterruptGen(sid) + 1;
    interruptGens.set(sid, next);
    return next;
  };

  function stopIdleTimerIfEmpty() {
    if (rpcClients.size === 0 && idleSweepTimer) {
      clearInterval(idleSweepTimer);
      idleSweepTimer = null;
    }
  }

  function touchClient(key) {
    const entry = rpcClients.get(key);
    if (!entry) return;
    entry.lastUsedAt = Date.now();
    rpcClients.delete(key);
    rpcClients.set(key, entry);
  }

  function evictIdleClients(protectKey = null) {
    const now = Date.now();
    for (const [key, entry] of [...rpcClients.entries()]) {
      if (!entry.client.isAlive()) {
        rpcClients.delete(key);
        continue;
      }
      if (key !== protectKey && rpcIdleTtlMs > 0 && !entry.client.isStreaming() && now - entry.lastUsedAt >= rpcIdleTtlMs) {
        rpcClients.delete(key);
        entry.client.dispose().catch(() => {});
      }
    }
    while (maxRpcClients > 0 && rpcClients.size > maxRpcClients) {
      let victimKey = null;
      for (const [key, entry] of rpcClients.entries()) {
        if (key !== protectKey && !entry.client.isStreaming()) {
          victimKey = key;
          break;
        }
      }
      if (!victimKey) break;
      const victim = rpcClients.get(victimKey);
      rpcClients.delete(victimKey);
      victim?.client.dispose().catch(() => {});
    }
    stopIdleTimerIfEmpty();
  }

  function ensureIdleTimer() {
    if (idleSweepTimer || disposed || !(rpcIdleTtlMs > 0)) return;
    const interval = Math.max(50, Math.min(30000, Math.floor(rpcIdleTtlMs / 2)));
    idleSweepTimer = setInterval(evictIdleClients, interval);
    idleSweepTimer.unref?.();
  }

  function recordTombstone(profileName, info) {
    if (!info?.sessionId || info.intentionalDispose || info.aborted) return;
    if (info.exitCode === 0 && !info.signal) return;
    const key = clientKey(profileName, info.sessionId);
    exitTombstones.delete(key);
    exitTombstones.set(key, {
      profile: profileName,
      sessionId: info.sessionId,
      exitCode: info.exitCode,
      signal: info.signal || null,
      stderr: info.stderr || '',
      lastText: info.lastText || '',
      exitedAt: new Date().toISOString(),
    });
    if (exitTombstones.size > 64) {
      exitTombstones.delete(exitTombstones.keys().next().value);
    }
  }

  function getTombstone(sid, profileFilter = undefined) {
    if (profileFilter) return exitTombstones.get(clientKey(profileFilter, sid)) || null;
    const matches = [];
    for (const t of exitTombstones.values()) {
      if (t.sessionId === sid) matches.push(t);
    }
    if (matches.length > 1) {
      throw new Error(`Ambiguous exited pi session "${sid}" across profiles (${matches.map((m) => m.profile).join(', ')}); pass "profile" explicitly.`);
    }
    return matches[0] || null;
  }

  function clearTombstone(profileName, sid) {
    if (!sid) return;
    if (profileName) {
      exitTombstones.delete(clientKey(profileName, sid));
      return;
    }
    for (const [k, v] of [...exitTombstones.entries()]) {
      if (v.sessionId === sid) exitTombstones.delete(k);
    }
  }

  function getLiveClient(sid, profileFilter = undefined, { touch = false } = {}) {
    if (profileFilter) {
      const key = clientKey(profileFilter, sid);
      const entry = rpcClients.get(key);
      if (!entry) return null;
      if (!entry.client.isAlive()) {
        rpcClients.delete(key);
        stopIdleTimerIfEmpty();
        return null;
      }
      if (touch) touchClient(key);
      return entry.client;
    }
    const aliveMatches = [];
    for (const [key, entry] of [...rpcClients.entries()]) {
      if (!entry.client.isAlive()) {
        rpcClients.delete(key);
        continue;
      }
      if (entry.client.getSessionId() === sid) aliveMatches.push({ key, client: entry.client });
    }
    stopIdleTimerIfEmpty();
    if (aliveMatches.length > 1) {
      const names = aliveMatches.map((m) => m.client.profile.name).join(', ');
      throw new Error(`Ambiguous active pi session "${sid}" across profiles (${names}); pass "profile" explicitly.`);
    }
    if (aliveMatches.length === 1 && touch) touchClient(aliveMatches[0].key);
    return aliveMatches[0]?.client || null;
  }

  async function ensureRpcClient({ profile, sessionFile, cwd, model, effort, trackSid = null }) {
    if (disposed) throw new Error('Pi adapter is shutting down.');
    const client = createPiRpcClient({
      profile,
      sessionFile,
      cwd,
      model,
      effort,
      rpcTimeoutMs,
      cancelTimeoutMs,
      scrubOpts,
      spawnImpl,
      onActivity: () => {
        const sid = client.getSessionId();
        if (sid) touchClient(clientKey(profile.name, sid));
      },
      onExit: (info) => {
        const sid = info?.sessionId;
        if (sid) {
          const key = clientKey(profile.name, sid);
          if (rpcClients.get(key)?.client === client) rpcClients.delete(key);
          if (!disposed) recordTombstone(profile.name, info);
          stopIdleTimerIfEmpty();
        }
      },
    });
    const startRec = { client, profileName: profile.name };
    if (trackSid) {
      let set = startingClients.get(trackSid);
      if (!set) { set = new Set(); startingClients.set(trackSid, set); }
      set.add(startRec);
    }
    let state;
    try {
      state = await client.start();
    } catch (err) {
      await client.dispose().catch(() => {});
      throw err;
    } finally {
      if (trackSid) {
        const set = startingClients.get(trackSid);
        set?.delete(startRec);
        if (set?.size === 0) startingClients.delete(trackSid);
      }
    }
    const sid = state?.sessionId || client.getSessionId();
    if (!sid || disposed) {
      await client.dispose().catch(() => {});
      throw new Error(disposed ? 'Pi adapter is shutting down.' : `Pi RPC (profile=${profile.name}) returned no sessionId from get_state.`);
    }
    const key = clientKey(profile.name, sid);
    clearTombstone(profile.name, sid);
    rpcClients.set(key, { client, lastUsedAt: Date.now() });
    evictIdleClients(key);
    ensureIdleTimer();
    return { client, sessionId: sid, state };
  }

  async function abortStarting(sid, profileFilter) {
    const starting = startingClients.get(sid);
    if (!starting || starting.size === 0) return null;
    const matches = [...starting].filter((e) => !profileFilter || e.profileName === profileFilter);
    if (matches.length === 0) return null;
    await Promise.allSettled(matches.map((e) => e.client.dispose()));
    return { profile: matches[0].profileName, pid: matches[0].client.getPid() };
  }

  async function removeAndDispose(profileName, sid, client) {
    const k = clientKey(profileName, sid);
    if (rpcClients.get(k)?.client === client) rpcClients.delete(k);
    stopIdleTimerIfEmpty();
    await client.dispose().catch(() => {});
  }

  function dispose() {
    disposed = true;
    if (idleSweepTimer) {
      clearInterval(idleSweepTimer);
      idleSweepTimer = null;
    }
    const alive = [...rpcClients.values()].map((e) => e.client);
    for (const set of startingClients.values()) {
      for (const rec of set) alive.push(rec.client);
    }
    rpcClients.clear();
    startingClients.clear();
    exitTombstones.clear();
    if (alive.length === 0) return Promise.resolve();
    return Promise.allSettled(alive.map((c) => c.dispose())).then(() => undefined);
  }

  return {
    isDisposed: () => disposed,
    size: () => rpcClients.size,
    clientKey,
    getInterruptGen,
    bumpInterruptGen,
    touchClient,
    getTombstone,
    clearTombstone,
    getLiveClient,
    ensureRpcClient,
    abortStarting,
    removeAndDispose,
    dispose,
  };
}
