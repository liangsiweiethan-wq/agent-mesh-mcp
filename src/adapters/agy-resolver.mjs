import { getGitDiffStat, scrubText } from '../guards.mjs';
import { isNotFoundRpcError } from './agy-client.mjs';
import { isJobAlive, pruneStaleExitedJob } from './agy-process.mjs';
import {
  findMatchingWorkspace,
  lookupConversationSummary,
  lookupConversationWorkspace,
  lookupConversationWorkspaces,
  normalizeTimestamp,
  readRecentTranscriptSteps,
} from './agy-store.mjs';

export function tsMillis(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : 0;
}

export function isKnownRunState(raw) {
  const s = String(raw || '').trim().toUpperCase();
  return s === 'RUN_STATE_IDLE' || s === 'RUN_STATE_RUNNING';
}

export function storedToConv(stored) {
  return {
    id: stored.id,
    annotations: { title: stored.title },
    metadata: { projectId: stored.project_id },
    state: { runState: stored.status, updateTime: stored.updated_at },
  };
}

export function mapRpcConversation(c, { source, dataDir, cliJob, filterCwd = '' }) {
  const workspaces = lookupConversationWorkspaces(c.id, dataDir);
  const cwd = filterCwd ? findMatchingWorkspace(workspaces, filterCwd) : workspaces[0] || null;
  return {
    id: c.id,
    title: c.annotations?.title || c.state?.summary || '(untitled)',
    status: isJobAlive(cliJob) ? 'running_cli_resume' : c.state?.runState || 'UNKNOWN',
    source,
    project_id: c.metadata?.projectId || null,
    cwd,
    workspace_paths: workspaces,
    tags: c.annotations?.tags || c.metadata?.tags || [],
    updated_at: normalizeTimestamp(c.state?.updateTime || c.metadata?.createTime) || null,
  };
}

export function extractVerifiedConv(res, sid) {
  const conv = res?.conversation !== undefined ? res.conversation : res;
  if (!conv || typeof conv !== 'object' || Array.isArray(conv) || Object.keys(conv).length === 0) {
    return { ok: false, notFound: true, conv: null, error: null };
  }
  if (conv.id !== sid) {
    return {
      ok: false,
      notFound: false,
      conv: null,
      error: new Error(`GetConversation returned mismatched conversation id "${conv.id ?? ''}" for "${sid}".`),
    };
  }
  return { ok: true, notFound: false, conv, error: null };
}

export async function queryCliConversation(sid, cliServers, rpcImpl, { timeoutMs } = {}) {
  if (!cliServers.length) {
    return { hit: null, hits: [], failures: [], notFoundCount: 0, queriedCount: 0 };
  }
  const opts = timeoutMs !== undefined ? { timeoutMs } : undefined;
  const settled = await Promise.allSettled(
    cliServers.map((srv) =>
      rpcImpl(srv, 'GetConversation', { conversationId: sid }, opts).then((res) => ({ srv, res })),
    ),
  );
  const hits = [];
  const failures = [];
  let notFoundCount = 0;

  for (let i = 0; i < settled.length; i += 1) {
    const r = settled[i];
    const srv = cliServers[i];
    if (r.status === 'rejected') {
      if (isNotFoundRpcError(r.reason)) {
        notFoundCount += 1;
      } else {
        failures.push({ source: 'cli', port: srv.port, error: String(r.reason?.message || r.reason) });
      }
      continue;
    }
    const check = extractVerifiedConv(r.value.res, sid);
    if (check.ok) {
      hits.push({ srv: r.value.srv, conv: check.conv });
    } else if (check.notFound) {
      notFoundCount += 1;
    } else {
      failures.push({ source: 'cli', port: srv.port, error: check.error.message });
    }
  }

  if (!hits.length) {
    return { hit: null, hits, failures, notFoundCount, queriedCount: cliServers.length };
  }
  const runningHits = hits
    .filter((h) => h.conv?.state?.runState === 'RUN_STATE_RUNNING')
    .sort((a, b) => tsMillis(b.conv?.state?.updateTime) - tsMillis(a.conv?.state?.updateTime));
  if (runningHits.length > 0) {
    return { hit: runningHits[0], hits, failures, notFoundCount, queriedCount: cliServers.length };
  }
  hits.sort((a, b) => tsMillis(b.conv?.state?.updateTime) - tsMillis(a.conv?.state?.updateTime));
  return { hit: hits[0], hits, failures, notFoundCount, queriedCount: cliServers.length };
}

async function probeDesktopServer(srv, sid, rpcImpl, timeoutMs) {
  if (!srv) return { hit: false, notFound: false, conv: null, server: null, error: null };
  const opts = timeoutMs !== undefined ? { timeoutMs } : undefined;
  try {
    const res = await rpcImpl(srv, 'GetConversation', { conversationId: sid }, opts);
    const check = extractVerifiedConv(res, sid);
    if (check.ok) return { hit: true, notFound: false, conv: check.conv, server: srv, error: null };
    if (check.notFound) return { hit: false, notFound: true, conv: null, server: srv, error: null };
    return { hit: false, notFound: false, conv: null, server: srv, error: check.error };
  } catch (err) {
    if (isNotFoundRpcError(err)) return { hit: false, notFound: true, conv: null, server: srv, error: null };
    return { hit: false, notFound: false, conv: null, server: srv, error: err };
  }
}

function buildCliMatch(sid, cliDir, cliServers, cliProbe, scrubOpts) {
  const allConfirmedNotFound = cliServers.length === 0 || (cliProbe.failures.length === 0 && cliProbe.hits.length === 0);
  const storedCli = lookupConversationSummary(sid, cliDir, {
    sourceLabel: 'cli',
    assumeIdleIfRunning: allConfirmedNotFound,
    scrubOpts,
  });

  if (cliProbe.hit) {
    const rawState = cliProbe.hit.conv?.state?.runState;
    const liveRunning = rawState === 'RUN_STATE_RUNNING';
    const unknownState = !isKnownRunState(rawState);
    const uncertain = (!liveRunning && cliProbe.failures.length > 0) || unknownState;
    let conv = cliProbe.hit.conv;
    if (uncertain && !liveRunning && storedCli?.status === 'RUN_STATE_RUNNING') {
      conv = { ...conv, state: { ...(conv.state || {}), runState: 'RUN_STATE_RUNNING' } };
    }
    const warnings = [...(!liveRunning ? cliProbe.failures : [])];
    if (unknownState) {
      warnings.push({ source: 'cli', port: cliProbe.hit.srv?.port, error: `GetConversation returned unknown runState "${rawState || 'UNKNOWN'}".` });
    }
    return {
      source: 'cli',
      dataDir: cliDir,
      server: cliProbe.hit.srv,
      liveRpc: true,
      conv,
      statusUncertain: uncertain,
      statusWarnings: warnings,
    };
  }

  if (storedCli) {
    const uncertain = cliProbe.failures.length > 0;
    return {
      source: 'cli',
      dataDir: cliDir,
      server: null,
      liveRpc: false,
      conv: storedToConv(storedCli),
      statusUncertain: uncertain,
      statusWarnings: uncertain ? [...cliProbe.failures] : [],
    };
  }
  return null;
}

export async function resolveAgySession(sid, ctx, { timeoutMs } = {}) {
  const { desktopDir, cliDir, getDesktopServer, getCliServers, rpcImpl, scrubOpts = {} } = ctx;
  const resolveDeadline = timeoutMs !== undefined ? Date.now() + timeoutMs : null;
  const desktopServer = getDesktopServer();
  const cliServers = getCliServers();
  const desktopStored = lookupConversationSummary(sid, desktopDir, {
    sourceLabel: 'desktop',
    assumeIdleIfRunning: false,
    scrubOpts,
  });

  const [desktopLiveInitial, cliProbe] = await Promise.all([
    probeDesktopServer(desktopServer, sid, rpcImpl, timeoutMs),
    cliDir
      ? queryCliConversation(sid, cliServers, rpcImpl, { timeoutMs })
      : Promise.resolve({ hit: null, hits: [], failures: [], notFoundCount: 0, queriedCount: 0 }),
  ]);

  let desktopLive = desktopLiveInitial;
  let effectiveDesktopServer = desktopServer;
  const cliMatch = cliDir ? buildCliMatch(sid, cliDir, cliServers, cliProbe, scrubOpts) : null;

  // Late Desktop discovery: bound strictly by the remaining resolveAgySession timeout budget.
  if (!effectiveDesktopServer && !cliMatch) {
    const lateDesktop = getDesktopServer();
    if (lateDesktop) {
      effectiveDesktopServer = lateDesktop;
      const lateTimeoutMs = resolveDeadline !== null ? resolveDeadline - Date.now() : undefined;
      if (lateTimeoutMs !== undefined && lateTimeoutMs <= 0) {
        const timeoutErr = Object.assign(new Error(`ConversationService.GetConversation timed out (${timeoutMs}ms)`), { isTimeout: true });
        desktopLive = { hit: false, notFound: false, conv: null, server: lateDesktop, error: timeoutErr };
      } else {
        desktopLive = await probeDesktopServer(lateDesktop, sid, rpcImpl, lateTimeoutMs);
      }
    }
  }

  const desktopUnknownState = desktopLive.hit && !isKnownRunState(desktopLive.conv?.state?.runState);
  const desktopMatch = desktopLive.hit
    ? {
        source: 'desktop',
        dataDir: desktopDir,
        server: desktopLive.server,
        liveRpc: true,
        offlineDesktop: false,
        conv: desktopLive.conv,
        statusUncertain: desktopUnknownState,
        statusWarnings: desktopUnknownState
          ? [{ source: 'desktop', error: `GetConversation returned unknown runState "${desktopLive.conv?.state?.runState || 'UNKNOWN'}".` }]
          : [],
      }
    : !effectiveDesktopServer && desktopStored
      ? {
          source: 'desktop',
          dataDir: desktopDir,
          server: null,
          liveRpc: false,
          offlineDesktop: true,
          conv: storedToConv(desktopStored),
          statusUncertain: false,
          statusWarnings: [],
        }
      : null;

  // Dual-source match: enforce unified running protection and flag source ambiguity for writes.
  if (desktopMatch && cliMatch) {
    const deskRunning = desktopMatch.conv?.state?.runState === 'RUN_STATE_RUNNING';
    const cliRunning = cliMatch.conv?.state?.runState === 'RUN_STATE_RUNNING';
    const anyRunning = deskRunning || cliRunning;
    let primary;
    if (cliRunning && !deskRunning) {
      primary = cliMatch;
    } else if (deskRunning && !cliRunning) {
      primary = desktopMatch;
    } else if (tsMillis(cliMatch.conv?.state?.updateTime) > tsMillis(desktopMatch.conv?.state?.updateTime)) {
      primary = cliMatch;
    } else if (desktopMatch.offlineDesktop && cliMatch.liveRpc) {
      primary = cliMatch;
    } else {
      primary = desktopMatch;
    }
    const statusWarnings = [...(desktopMatch.statusWarnings || []), ...(cliMatch.statusWarnings || [])];
    const statusUncertain = !anyRunning && Boolean(desktopMatch.statusUncertain || cliMatch.statusUncertain);
    return {
      source: primary.source,
      dataDir: primary.dataDir,
      server: primary.server,
      liveRpc: primary.liveRpc,
      conv: primary.conv,
      statusUncertain,
      statusWarnings,
      ambiguousSource: true,
      matchedSources: ['desktop', 'cli'],
    };
  }

  if (desktopMatch) {
    if (desktopMatch.offlineDesktop) {
      throw new Error('Antigravity.app is not running (headed Desktop required; headless mode is forbidden). Open Antigravity.app first.');
    }
    const deskRunning = desktopMatch.conv?.state?.runState === 'RUN_STATE_RUNNING';
    const cliUncertain = cliProbe.failures.length > 0 && !deskRunning;
    const statusWarnings = [...desktopMatch.statusWarnings, ...(cliUncertain ? cliProbe.failures : [])];
    return {
      source: 'desktop',
      dataDir: desktopDir,
      server: desktopMatch.server,
      liveRpc: true,
      conv: desktopMatch.conv,
      statusUncertain: desktopMatch.statusUncertain || cliUncertain,
      statusWarnings,
      ambiguousSource: false,
      matchedSources: ['desktop'],
    };
  }

  if (cliMatch) {
    const desktopErroredWhileStored = Boolean(desktopLive.error && desktopStored);
    const cliRunning = cliMatch.conv?.state?.runState === 'RUN_STATE_RUNNING';
    const warnings = [...cliMatch.statusWarnings];
    if (desktopErroredWhileStored) {
      warnings.push({ source: 'desktop', error: String(desktopLive.error?.message || desktopLive.error) });
    }
    return {
      source: 'cli',
      dataDir: cliDir,
      server: cliMatch.server,
      liveRpc: cliMatch.liveRpc,
      conv: cliMatch.conv,
      statusUncertain: !cliRunning && (cliMatch.statusUncertain || desktopErroredWhileStored),
      statusWarnings: warnings,
      ambiguousSource: desktopErroredWhileStored,
      matchedSources: desktopErroredWhileStored ? ['desktop', 'cli'] : ['cli'],
    };
  }

  if (desktopLive.error) throw desktopLive.error;
  if (cliProbe.failures.length > 0) {
    const detail = cliProbe.failures.map((f) => f.error).join('; ');
    throw new Error(`Failed to query Antigravity CLI daemon(s) for conversation ${sid}: ${detail}`);
  }
  if (!effectiveDesktopServer) {
    throw new Error('Antigravity.app is not running (headed Desktop required; headless mode is forbidden). Open Antigravity.app first.');
  }
  throw new Error(`Antigravity conversation ${sid} not found.`);
}

export function assertSafeToWrite(sid, resolved) {
  if (resolved.statusUncertain) {
    const detail = (resolved.statusWarnings || []).map((w) => w.error).join('; ') || 'live daemon query failed';
    throw new Error(
      `Cannot verify whether Antigravity conversation ${sid} is idle because live daemon query failed (${detail}); refusing concurrent resume.`,
    );
  }
  if (resolved.ambiguousSource) {
    throw new Error(
      `Conversation ${sid} exists in both Antigravity Desktop and CLI stores; refusing ambiguous write operation.`,
    );
  }
}

export async function buildReadSnapshot(
  sid,
  resolved,
  { activeCliJobs, scrubOpts = {}, lastN = 8, maxChars = 8000, includeGitStat = true } = {},
) {
  const conv = resolved.conv || {};
  const transcript = readRecentTranscriptSteps(resolved.dataDir, sid, { lastN, maxChars, scrubOpts });
  const wsDir = lookupConversationWorkspace(sid, resolved.dataDir);
  const gitStat = includeGitStat && wsDir ? await getGitDiffStat(wsDir, scrubOpts) : null;
  const cliJob = pruneStaleExitedJob(activeCliJobs, sid, resolved, transcript.step_count);

  return {
    target: 'agy',
    source: resolved.source,
    session_id: sid,
    title: conv.annotations?.title || conv.state?.summary || '(untitled)',
    status: isJobAlive(cliJob) ? 'running_cli_resume' : conv.state?.runState || 'UNKNOWN',
    project_id: conv.metadata?.projectId || null,
    cwd: wsDir,
    step_count: transcript.step_count,
    steps: transcript.steps,
    ...(resolved.statusUncertain ? { status_uncertain: true } : {}),
    ...(resolved.statusWarnings?.length ? { status_warnings: resolved.statusWarnings } : {}),
    ...(resolved.ambiguousSource ? { ambiguous_source: true, matched_sources: resolved.matchedSources } : {}),
    ...(cliJob && cliJob.stdout ? { cli_output_preview: scrubText(cliJob.stdout, { ...scrubOpts, maxChars: 2000 }) } : {}),
    ...(gitStat ? { git_stat: gitStat } : {}),
  };
}
