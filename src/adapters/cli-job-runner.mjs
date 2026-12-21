import { ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { isChildExited, isJobAlive, terminateChild, terminateChildAndWait } from './agy-process.mjs';
import { appendScrubbedTail, createLfLineDecoder, isTempJobId, parseJsonLine } from './cli-utils.mjs';

export { isChildExited, isJobAlive, isTempJobId, terminateChild, terminateChildAndWait };

export function createManagedJobStore({ label = 'cli', cancelTimeoutMs = 3000, scrubOpts = {} } = {}) {
  const jobs = new Map();
  const aliases = new Map();
  const interruptGenerations = new Map();
  let disposed = false;

  function resolveId(sid) {
    let cur = sid;
    for (let i = 0; cur && i < 4; i += 1) {
      const next = aliases.get(cur);
      if (!next || next === cur) break;
      cur = next;
    }
    return cur;
  }

  const getInterruptGen = (sid) => interruptGenerations.get(resolveId(sid)) || 0;
  const bumpInterruptGen = (sid) => {
    const key = resolveId(sid);
    const next = (interruptGenerations.get(key) || 0) + 1;
    interruptGenerations.set(key, next);
    if (sid && sid !== key) interruptGenerations.set(sid, next);
    return next;
  };

  function pruneIfStale(sid, externalTimestampMs = NaN) {
    const key = resolveId(sid);
    const job = jobs.get(key);
    if (!job || isJobAlive(job)) return job || null;
    if ((job.status === 'failed' || job.status === 'cancelled') && Number.isFinite(externalTimestampMs)) {
      if (job.finishedAtMs && externalTimestampMs > job.finishedAtMs) {
        jobs.delete(key);
        return null;
      }
    }
    return job;
  }

  function registerJobId(job, newSessionId) {
    if (!newSessionId || typeof newSessionId !== 'string') return;
    const clean = newSessionId.trim();
    if (!clean || job.session_id === clean) return;
    const prev = job.session_id;
    job.session_id = clean;
    job.pending_session_id = false;
    if (prev && prev !== clean) {
      if (jobs.get(prev) === job) jobs.delete(prev);
      aliases.set(prev, clean);
      if (aliases.size > 256) aliases.delete(aliases.keys().next().value);
      const mergedGen = Math.max(interruptGenerations.get(prev) || 0, interruptGenerations.get(clean) || 0);
      if (mergedGen > 0) interruptGenerations.set(clean, mergedGen);
    }
    jobs.set(clean, job);
    job._resolveSessionId?.(clean);
  }

  function assertResumableId(rawSid) {
    const sid = resolveId(rawSid);
    if (!isTempJobId(sid)) return sid;
    const pending = jobs.get(sid);
    throw new Error(
      isJobAlive(pending)
        ? `${label} handle ${rawSid} is still pending a real session_id; wait with agent_wait or cancel with agent_interrupt first.`
        : `${label} temporary handle ${rawSid} never resolved to a real session_id and cannot be resumed; start a new session without session_id.`,
    );
  }

  async function resolveSteerId(rawSid, waitTimeoutMs = 5000) {
    let sid = resolveId(rawSid);
    if (!isTempJobId(sid)) return sid;
    const pending = jobs.get(sid);
    if (isJobAlive(pending)) {
      await waitForSessionId(pending, waitTimeoutMs);
      sid = resolveId(rawSid);
    }
    if (isTempJobId(sid)) {
      throw new Error(
        isJobAlive(pending)
          ? `${label} handle ${rawSid} did not emit a real session_id within ${waitTimeoutMs}ms; refusing to cancel and resume an unknown session. Use agent_wait or agent_interrupt.`
          : `${label} temporary handle ${rawSid} never resolved to a real session_id and cannot be steered.`,
      );
    }
    return sid;
  }

  async function spawnJob({
    command,
    args = [],
    cwd,
    env,
    initialSessionId = null,
    meta = {},
    stdinText = undefined,
    spawnImpl = spawn,
    onEvent = null,
    onStdoutLine = null,
    onExit = null,
    expectedGen = undefined,
  }) {
    if (disposed) throw new Error(`${label} adapter is shutting down.`);
    const initSid = initialSessionId ? resolveId(initialSessionId) : null;
    if (initSid && expectedGen !== undefined && getInterruptGen(initSid) !== expectedGen) {
      throw new Error(`Aborted launch for ${label} session ${initSid} because it was interrupted.`);
    }
    if (initSid) {
      const existing = jobs.get(initSid);
      if (isJobAlive(existing)) {
        throw new Error(
          `An active ${label} job (pid=${existing.pid}) is already running for session ${initSid}. Wait for it to exit first.`,
        );
      }
    }

    const tempKey = initSid || `job_${crypto.randomBytes(6).toString('hex')}`;
    const resolvedCwd = cwd && typeof cwd === 'string' && fs.existsSync(cwd) ? cwd : os.homedir();
    let child;
    try {
      child = spawnImpl(command, args, {
        cwd: resolvedCwd,
        stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env,
      });
    } catch (err) {
      return Promise.reject(err);
    }

    const nowMs = Date.now();
    let resolveSessionId;
    const sessionIdPromise = new Promise((resolve) => {
      resolveSessionId = resolve;
    });
    let resolveExit;
    const exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });

    const job = {
      session_id: tempKey,
      pending_session_id: !initSid,
      pid: child.pid ?? null,
      cwd: cwd && typeof cwd === 'string' ? cwd : null,
      status: 'running',
      cancelRequested: false,
      exited: false,
      stdout: '',
      stderr: '',
      lastText: '',
      events: [],
      exit_code: null,
      started_at: new Date(nowMs).toISOString(),
      startedAtMs: nowMs,
      finished_at: null,
      finishedAtMs: null,
      meta,
      child,
      sessionIdPromise,
      exitPromise,
      _resolveSessionId: (id) => {
        if (resolveSessionId) {
          const fn = resolveSessionId;
          resolveSessionId = null;
          fn(id);
        }
      },
      registerSessionId: (id) => registerJobId(job, id),
    };

    // Register immediately before awaiting spawn so concurrent callers see the active job.
    jobs.set(job.session_id, job);

    const stderrDecoder = new StringDecoder('utf8');
    const decoder = createLfLineDecoder((line) => {
      job.stdout = appendScrubbedTail(job.stdout, `${line}\n`, { maxChars: 24000, scrubOpts });
      try { onStdoutLine?.(line, job); } catch { /* ignore observer errors */ }
      const parsed = parseJsonLine(line);
      if (parsed) {
        job.events.push(parsed);
        if (job.events.length > 40) job.events.shift();
        try { onEvent?.(parsed, job); } catch { /* ignore observer errors */ }
      }
    });

    child.stdout?.on('data', (chunk) => decoder.push(chunk));
    child.stderr?.on('data', (chunk) => {
      const txt = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      job.stderr = appendScrubbedTail(job.stderr, txt, { maxChars: 8000, scrubOpts });
    });
    if (stdinText !== undefined && child.stdin) {
      child.stdin.on?.('error', () => { /* Ignore EPIPE when child exits early */ });
    }

    child.on('error', (err) => {
      job.stderr = appendScrubbedTail(job.stderr, `\n${err.message}`, { maxChars: 8000, scrubOpts });
      if (!child.pid) {
        job.exited = true;
        job.status = 'failed';
        job.finished_at = new Date().toISOString();
        job.finishedAtMs = Date.now();
        job._resolveSessionId?.(null);
        resolveExit(job);
      }
    });

    child.on('exit', (code, sig) => {
      decoder.flush();
      const remErr = stderrDecoder.end();
      if (remErr) job.stderr = appendScrubbedTail(job.stderr, remErr, { maxChars: 8000, scrubOpts });
      job.exited = true;
      job.exit_code = code;
      job.status = job.cancelRequested ? 'cancelled' : code === 0 ? 'completed' : 'failed';
      if (sig && job.status === 'failed') {
        job.stderr = appendScrubbedTail(job.stderr, `\nsignal=${sig}`, { maxChars: 8000, scrubOpts });
      }
      job.finished_at = new Date().toISOString();
      job.finishedAtMs = Date.now();
      job._resolveSessionId?.(job.pending_session_id ? null : job.session_id);
      try { onExit?.(job); } catch { /* ignore hook errors */ }
      resolveExit(job);
    });

    await new Promise((resolve, reject) => {
      let settled = false;
      let immediateTimer = null;
      const cleanup = () => {
        if (immediateTimer) clearImmediate(immediateTimer);
        child.off?.('spawn', doneOk);
        child.off?.('error', doneErr);
        child.off?.('exit', doneOk);
      };
      const doneOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        job.pid = child.pid ?? job.pid;
        resolve();
      };
      const doneErr = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        job.exited = true;
        job.status = 'failed';
        job.finished_at = new Date().toISOString();
        job.finishedAtMs = Date.now();
        if (jobs.get(job.session_id) === job) jobs.delete(job.session_id);
        job._resolveSessionId?.(null);
        resolveExit(job);
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      child.once?.('spawn', doneOk);
      child.once?.('error', doneErr);
      child.once?.('exit', doneOk);
      if (!(child instanceof ChildProcess) && typeof child.pid === 'number' && child.pid > 0) {
        immediateTimer = setImmediate(doneOk);
      }
    });

    if (stdinText !== undefined && child.stdin && !isChildExited(child)) {
      try { child.stdin.end(stdinText); } catch { /* ignore broken pipe race */ }
    }

    if (disposed || (initSid && expectedGen !== undefined && getInterruptGen(initSid) !== expectedGen)) {
      job.cancelRequested = true;
      terminateChild(job.child);
      if (jobs.get(job.session_id) === job) jobs.delete(job.session_id);
      throw new Error(
        disposed
          ? `${label} adapter is shutting down.`
          : `Aborted launch for ${label} session ${initSid} because it was interrupted.`,
      );
    }

    jobs.set(job.session_id, job);
    return job;
  }

  async function waitForSessionId(job, timeoutMs = 2500) {
    if (!job.pending_session_id) return job.session_id;
    let timer = null;
    try {
      await Promise.race([
        job.sessionIdPromise,
        new Promise((r) => {
          timer = setTimeout(r, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    return job.session_id;
  }

  function interrupt(sid) {
    bumpInterruptGen(sid);
    const job = jobs.get(resolveId(sid));
    if (!isJobAlive(job)) return { found: Boolean(job), alive: false, job: job || null };
    const term = terminateChild(job.child);
    if (term.error) throw new Error(`Failed to interrupt ${label} process (pid=${job.pid}): ${term.error.message}`);
    if (term.alreadyExited) {
      job.exited = true;
      return { found: true, alive: false, alreadyExited: true, job };
    }
    job.cancelRequested = true;
    return { found: true, alive: true, signaled: true, job };
  }

  async function cancelForReplace(sid) {
    const job = jobs.get(resolveId(sid));
    if (!isJobAlive(job)) return { replaced: false, prevJob: job || null };
    const exited = await terminateChildAndWait(job, cancelTimeoutMs);
    if (!exited) {
      throw new Error(`Previous ${label} process (pid=${job.pid}) did not exit within ${cancelTimeoutMs}ms; refusing concurrent launch.`);
    }
    return { replaced: true, prevJob: job };
  }

  async function waitForJob(sid, timeoutMs) {
    const job = jobs.get(resolveId(sid));
    if (!job) return null;
    if (!isJobAlive(job)) return { job, timedOut: false };
    let timer = null;
    const outcome = await Promise.race([
      job.exitPromise.then(() => 'exited'),
      new Promise((r) => {
        timer = setTimeout(() => r('timeout'), Math.max(50, timeoutMs));
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    return { job, timedOut: outcome === 'timeout' && isJobAlive(job) };
  }

  function dispose() {
    disposed = true;
    const alive = [];
    for (const job of jobs.values()) {
      if (isJobAlive(job)) alive.push(job);
    }
    jobs.clear();
    aliases.clear();
    if (alive.length === 0) return Promise.resolve();
    return Promise.allSettled(alive.map((job) => terminateChildAndWait(job, cancelTimeoutMs))).then(() => undefined);
  }

  return {
    get: (sid) => jobs.get(resolveId(sid)) || null,
    delete: (sid) => jobs.delete(resolveId(sid)),
    resolveId,
    assertResumableId,
    resolveSteerId,
    isAlive: (sid) => isJobAlive(jobs.get(resolveId(sid))),
    isDisposed: () => disposed,
    getInterruptGen,
    bumpInterruptGen,
    pruneIfStale,
    spawnJob,
    waitForSessionId,
    interrupt,
    cancelForReplace,
    waitForJob,
    dispose,
  };
}
