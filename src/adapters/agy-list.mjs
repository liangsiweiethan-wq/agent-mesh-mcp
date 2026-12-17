import { isJobAlive } from './agy-process.mjs';
import { mapRpcConversation, queryCliConversation, tsMillis } from './agy-resolver.mjs';
import {
  findMatchingWorkspace,
  hasConversationStore,
  readStoredConversationsResult,
  resolveProjectMatchForCwd,
} from './agy-store.mjs';

const MAX_LIST_PAGES = 10;
const STALE_PROBE_CONCURRENCY = 10;

async function mapInChunks(items, chunkSize, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    const part = await Promise.all(items.slice(i, i + chunkSize).map(fn));
    out.push(...part);
  }
  return out;
}

function stripInternalFields(item) {
  const { workspace_paths: _ws, ...clean } = item;
  return clean;
}

function mergeTwoSessionItems(prev, next, activeCliJobs, { preserveMatchedSources = false } = {}) {
  const prevMs = tsMillis(prev.updated_at);
  const nextMs = tsMillis(next.updated_at);
  const newer = nextMs >= prevMs ? next : prev;
  const older = newer === next ? prev : next;
  const runningWins = prev.status === 'RUN_STATE_RUNNING' || next.status === 'RUN_STATE_RUNNING';
  const status = isJobAlive(activeCliJobs.get(newer.id))
    ? 'running_cli_resume'
    : runningWins
      ? 'RUN_STATE_RUNNING'
      : newer.status;

  let source = newer.source;
  if (preserveMatchedSources && prev.source !== next.source) {
    if (next.status === 'RUN_STATE_RUNNING' && prev.status !== 'RUN_STATE_RUNNING') source = next.source;
    else if (prev.status === 'RUN_STATE_RUNNING' && next.status !== 'RUN_STATE_RUNNING') source = prev.source;
  }

  const workspaces = newer.workspace_paths?.length ? newer.workspace_paths : older.workspace_paths || [];
  const merged = {
    ...older,
    ...newer,
    source,
    title: newer.title && newer.title !== '(untitled)' ? newer.title : older.title || '(untitled)',
    cwd: newer.cwd || older.cwd || null,
    project_id: newer.project_id || older.project_id || null,
    workspace_paths: workspaces,
    status,
  };
  if (preserveMatchedSources && prev.source !== next.source) {
    merged.matched_sources = [...new Set([...(prev.matched_sources || [prev.source]), ...(next.matched_sources || [next.source])])];
  }
  return merged;
}

async function fetchFilteredConversations(srv, rpcImpl, { baseBody, maxItems, filterMap, pageSize = 50, timeoutMs }) {
  const out = [];
  const seenIds = new Set();
  const seenTokens = new Set();
  let pageToken = '';
  const rpcOpts = timeoutMs !== undefined ? { timeoutMs } : undefined;

  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const reqBody = {
      ...baseBody,
      pageSize,
      ...(pageToken ? { pageToken } : {}),
    };
    const res = await rpcImpl(srv, 'ListConversations', reqBody, rpcOpts);
    const convs = Array.isArray(res?.conversations) ? res.conversations : [];
    for (const c of convs) {
      if (!c?.id || seenIds.has(c.id)) continue;
      seenIds.add(c.id);
      const mapped = filterMap(c);
      if (mapped) out.push(mapped);
    }
    const nextToken = typeof res?.nextPageToken === 'string' ? res.nextPageToken.trim() : '';
    if (!nextToken || seenTokens.has(nextToken) || (maxItems > 0 && out.length >= maxItems)) {
      break;
    }
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }
  return out;
}

export async function listDualSourceSessions({ cwd, maxItems, includeArchived }, ctx) {
  const { desktopDir, cliDir, getDesktopServer, getCliServers, rpcImpl, activeCliJobs, requireDesktop, scrubOpts = {}, rpcTimeoutMs } = ctx;
  const desktopServer = getDesktopServer();
  const cliServers = getCliServers();
  const cliStoreExists = Boolean(cliDir && hasConversationStore(cliDir));
  const cliAvailable = Boolean(cliDir && (cliServers.length > 0 || cliStoreExists));
  if (!desktopServer && !cliAvailable) requireDesktop();

  const byId = new Map();
  const sources = [];
  const sourceErrors = [];
  let desktopOk = false;
  let cliOkCount = 0;
  let cliStoreOk = false;
  let projectId = null;

  if (desktopServer) {
    const projectMatch = cwd ? resolveProjectMatchForCwd(cwd, desktopDir) : null;
    projectId = projectMatch?.projectId || null;
    const exactProject = Boolean(projectMatch?.exact);
    try {
      const pageSize = cwd ? Math.max(50, maxItems) : Math.max(maxItems, 20);
      const items = await fetchFilteredConversations(desktopServer, rpcImpl, {
        baseBody: {
          includeArchived: Boolean(includeArchived),
          ...(projectId ? { projectId } : {}),
        },
        maxItems,
        pageSize,
        timeoutMs: rpcTimeoutMs,
        filterMap: (c) => {
          const item = mapRpcConversation(c, {
            source: 'desktop',
            dataDir: desktopDir,
            cliJob: activeCliJobs.get(c.id),
            filterCwd: cwd || '',
          });
          if (cwd) {
            if (item.workspace_paths.length > 0) {
              const matched = findMatchingWorkspace(item.workspace_paths, cwd);
              if (!matched) return null;
              item.cwd = matched;
            } else if (!exactProject) {
              return null;
            }
          }
          return item;
        },
      });
      for (const item of items) byId.set(item.id, item);
      desktopOk = true;
      sources.push('desktop');
    } catch (err) {
      sourceErrors.push({ source: 'desktop', error: String(err?.message || err) });
    }
  }

  const cliErrors = [];
  if (cliDir) {
    const liveCliMap = new Map();
    if (cliServers.length > 0) {
      const settled = await Promise.allSettled(
        cliServers.map((srv) =>
          fetchFilteredConversations(srv, rpcImpl, {
            baseBody: { includeArchived: Boolean(includeArchived) },
            maxItems: maxItems * 2,
            pageSize: Math.max(50, maxItems * 2),
            timeoutMs: rpcTimeoutMs,
            filterMap: (c) => {
              const item = mapRpcConversation(c, {
                source: 'cli',
                dataDir: cliDir,
                cliJob: activeCliJobs.get(c.id),
                filterCwd: cwd || '',
              });
              if (cwd) {
                const matched = findMatchingWorkspace(item.workspace_paths, cwd);
                if (!matched) return null;
                item.cwd = matched;
              }
              return item;
            },
          }),
        ),
      );

      for (let i = 0; i < settled.length; i += 1) {
        const res = settled[i];
        const srv = cliServers[i];
        if (res.status !== 'fulfilled') {
          const errObj = { source: 'cli', port: srv.port, error: String(res.reason?.message || res.reason) };
          cliErrors.push(errObj);
          sourceErrors.push(errObj);
          continue;
        }
        cliOkCount += 1;
        for (const liveItem of res.value) {
          const prev = liveCliMap.get(liveItem.id);
          liveCliMap.set(liveItem.id, prev ? mergeTwoSessionItems(prev, liveItem, activeCliJobs) : liveItem);
        }
      }
    }

    const storedRes = readStoredConversationsResult(cliDir, {
      cwd: cwd || '',
      limit: maxItems * 2,
      sourceLabel: 'cli',
      assumeIdleIfRunning: cliServers.length === 0,
      scrubOpts,
      includeWorkspaces: true,
    });
    if (!storedRes.ok) {
      sourceErrors.push({ source: 'cli-store', error: storedRes.error });
    } else if (storedRes.available) {
      cliStoreOk = true;
    }
    const storedCli = storedRes.items;
    const storedById = new Map(storedCli.map((item) => [item.id, item]));

    // Verify ALL stored-only RUNNING rows against live daemons and preserve partial daemon failures.
    if (cliServers.length > 0 && cliErrors.length === 0) {
      const staleCandidates = storedCli.filter((item) => item.status === 'RUN_STATE_RUNNING' && !liveCliMap.has(item.id));
      if (staleCandidates.length > 0) {
        const probes = await mapInChunks(staleCandidates, STALE_PROBE_CONCURRENCY, (item) =>
          queryCliConversation(item.id, cliServers, rpcImpl, { timeoutMs: rpcTimeoutMs }).then((probe) => ({ item, probe })),
        );
        for (const { item, probe } of probes) {
          if (probe.failures.length > 0) {
            for (const f of probe.failures) {
              cliErrors.push(f);
              sourceErrors.push(f);
            }
          }
          if (probe.hit) {
            const hitState = probe.hit.conv?.state?.runState;
            if (hitState === 'RUN_STATE_RUNNING') item.status = 'RUN_STATE_RUNNING';
            else if (probe.failures.length === 0 && hitState === 'RUN_STATE_IDLE') item.status = 'RUN_STATE_IDLE';
          } else if (probe.failures.length === 0) {
            item.status = 'RUN_STATE_IDLE';
          }
        }
      }
    }

    const cliMap = new Map();
    for (const [id, liveItem] of liveCliMap) {
      const stored = storedById.get(id);
      const cliJob = activeCliJobs.get(id);
      let status = isJobAlive(cliJob) ? 'running_cli_resume' : liveItem.status;
      if (cliErrors.length > 0 && status !== 'RUN_STATE_RUNNING' && status !== 'running_cli_resume' && stored?.status === 'RUN_STATE_RUNNING') {
        status = 'RUN_STATE_RUNNING';
      }
      const storedIsNewer = Boolean(stored && tsMillis(stored.updated_at) > tsMillis(liveItem.updated_at));
      const primary = storedIsNewer ? stored : liveItem;
      const fallback = storedIsNewer ? liveItem : stored;
      cliMap.set(id, {
        ...liveItem,
        title: primary.title && primary.title !== '(untitled)' ? primary.title : fallback?.title || '(untitled)',
        cwd: primary.cwd || fallback?.cwd || null,
        updated_at: primary.updated_at || fallback?.updated_at || null,
        workspace_paths: primary.workspace_paths?.length ? primary.workspace_paths : fallback?.workspace_paths || [],
        status,
      });
    }

    for (const stored of storedCli) {
      if (cliMap.has(stored.id)) continue;
      const cliJob = activeCliJobs.get(stored.id);
      cliMap.set(stored.id, isJobAlive(cliJob) ? { ...stored, status: 'running_cli_resume' } : stored);
    }

    if (cliOkCount > 0 || cliStoreOk || cliMap.size > 0) {
      sources.push('cli');
    }

    for (const [id, cliItem] of cliMap) {
      const existing = byId.get(id);
      byId.set(
        id,
        existing ? mergeTwoSessionItems(existing, cliItem, activeCliJobs, { preserveMatchedSources: true }) : cliItem,
      );
    }
  }

  const anySourceSucceeded = desktopOk || cliOkCount > 0 || cliStoreOk;
  if (sourceErrors.length > 0 && !anySourceSucceeded) {
    const detail = sourceErrors.map((e) => `${e.source}: ${e.error}`).join('; ');
    throw new Error(`Failed to list Antigravity sessions: ${detail}`);
  }

  const sessions = [...byId.values()]
    .sort((a, b) => tsMillis(b.updated_at) - tsMillis(a.updated_at))
    .slice(0, maxItems)
    .map(stripInternalFields);

  return {
    target: 'agy',
    count: sessions.length,
    sources,
    ...(projectId ? { project_id: projectId } : {}),
    ...(sourceErrors.length > 0 ? { partial_errors: sourceErrors } : {}),
    ...(cliErrors.length > 0 ? { status_uncertain: true } : {}),
    sessions,
  };
}
