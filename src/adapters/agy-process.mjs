import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { assertValidOptionalToken } from '../guards.mjs';

export const isChildExited = (child) =>
  !child || (child.exitCode !== null && child.exitCode !== undefined) || (child.signalCode !== null && child.signalCode !== undefined);

export const isJobAlive = (job) => Boolean(job && !job.exited && !isChildExited(job.child));

export function pruneStaleExitedJob(activeCliJobs, sid, resolved, currentStepCount = null) {
  const job = activeCliJobs.get(sid);
  if (!job || isJobAlive(job)) return job || null;
  const runState = resolved?.conv?.state?.runState;
  if (runState === 'RUN_STATE_RUNNING') {
    activeCliJobs.delete(sid);
    return null;
  }
  if (job.status === 'failed' || job.status === 'cancelled') {
    if (currentStepCount !== null && job.exitStepCount !== null && currentStepCount > job.exitStepCount) {
      activeCliJobs.delete(sid);
      return null;
    }
    const rawUpdate = resolved?.conv?.state?.updateTime;
    const updateMs = rawUpdate && typeof rawUpdate === 'string' ? Date.parse(rawUpdate) : NaN;
    if (Number.isFinite(updateMs) && job.finishedAtMs && updateMs > job.finishedAtMs) {
      activeCliJobs.delete(sid);
      return null;
    }
  }
  return job;
}

export function terminateChild(child) {
  if (isChildExited(child)) return { signaled: false, alreadyExited: true, error: null };
  try {
    const sent = child.kill('SIGTERM');
    if (sent === false) {
      return {
        signaled: false,
        alreadyExited: isChildExited(child),
        error: new Error('SIGTERM was not delivered to child process.'),
      };
    }
  } catch (err) {
    if (err?.code === 'ESRCH') {
      return { signaled: false, alreadyExited: true, error: null };
    }
    return { signaled: false, alreadyExited: false, error: err };
  }
  const killTimer = setTimeout(() => {
    if (!isChildExited(child)) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, 2000);
  killTimer.unref?.();
  return { signaled: true, alreadyExited: false, error: null };
}

export function terminateChildAndWait(job, timeoutMs = 3000) {
  if (!isJobAlive(job)) {
    return Promise.resolve(true);
  }
  const child = job.child;
  return new Promise((resolve) => {
    let done = false;
    let killTimer = null;
    let waitTimer = null;
    const finish = (exited) => {
      if (done) return;
      done = true;
      clearTimeout(killTimer);
      clearTimeout(waitTimer);
      child.off?.('exit', onExit);
      child.off?.('close', onExit);
      resolve(exited);
    };
    const onExit = () => {
      job.exited = true;
      finish(true);
    };
    child.once?.('exit', onExit);
    child.once?.('close', onExit);
    try {
      const sent = child.kill('SIGTERM');
      if (sent !== false) job.cancelRequested = true;
    } catch (err) {
      if (err?.code === 'ESRCH') {
        job.exited = true;
        finish(true);
        return;
      }
      // Do not treat arbitrary kill errors as confirmed signal delivery or process exit.
    }
    const sigkillDelay = Math.min(2000, Math.max(20, Math.floor(timeoutMs * 0.6)));
    killTimer = setTimeout(() => {
      if (!isJobAlive(job)) return;
      try {
        const sent = child.kill('SIGKILL');
        if (sent !== false) job.cancelRequested = true;
      } catch (err) {
        if (err?.code === 'ESRCH') {
          job.exited = true;
          finish(true);
        }
      }
    }, sigkillDelay);
    killTimer.unref?.();
    waitTimer = setTimeout(() => finish(!isJobAlive(job)), timeoutMs);
    waitTimer.unref?.();
  });
}

export function spawnAgyResumeJob({
  agyBin,
  spawnImpl = spawn,
  session_id,
  prompt,
  cwd,
  model,
  source = 'desktop',
  onExit = null,
}) {
  const args = ['-r', session_id];
  const cleanModel = assertValidOptionalToken(model, 'model');
  if (cleanModel) args.push('--model', cleanModel);
  args.push('-p', prompt);

  const env = { ...process.env };
  delete env.CODEX_SHELL;
  const resolvedCwd = cwd && typeof cwd === 'string' && fs.existsSync(cwd) ? cwd : os.homedir();

  let child;
  try {
    child = spawnImpl(agyBin, args, {
      cwd: resolvedCwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
  } catch (err) {
    return Promise.reject(err);
  }

  const nowMs = Date.now();
  const job = {
    session_id,
    source,
    cwd: cwd && typeof cwd === 'string' ? cwd : null,
    model: cleanModel || null,
    pid: child.pid ?? null,
    status: 'running',
    cancelRequested: false,
    exited: false,
    stdout: '',
    stderr: '',
    exit_code: null,
    started_at: new Date(nowMs).toISOString(),
    startedAtMs: nowMs,
    finished_at: null,
    finishedAtMs: null,
    exitStepCount: null,
    child,
  };

  child.stdout?.on('data', (c) => {
    job.stdout = (job.stdout + c.toString('utf8')).slice(-24000);
  });
  child.stderr?.on('data', (c) => {
    job.stderr = (job.stderr + c.toString('utf8')).slice(-8000);
  });
  child.on('error', (err) => {
    job.stderr += `\n${err.message}`;
    if (!child.pid) {
      job.exited = true;
      job.status = 'failed';
      job.finished_at = new Date().toISOString();
      job.finishedAtMs = Date.now();
    }
  });
  child.on('exit', (code, sig) => {
    job.exited = true;
    job.exit_code = code;
    job.status = job.cancelRequested ? 'cancelled' : code === 0 ? 'completed' : 'failed';
    if (sig && job.status === 'failed') job.stderr += `\nsignal=${sig}`;
    job.finished_at = new Date().toISOString();
    job.finishedAtMs = Date.now();
    try {
      onExit?.(job);
    } catch {
      // ignore exit hook errors
    }
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    let immediateTimer = null;
    const cleanup = () => {
      if (immediateTimer) clearImmediate(immediateTimer);
      child.off?.('spawn', onSpawn);
      child.off?.('error', onPreSpawnError);
      child.off?.('exit', onPreSpawnExit);
    };
    const doneOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      job.pid = child.pid ?? job.pid;
      resolve(job);
    };
    const doneErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      job.exited = true;
      job.status = 'failed';
      job.finished_at = new Date().toISOString();
      job.finishedAtMs = Date.now();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onSpawn = () => doneOk();
    const onPreSpawnError = (err) => doneErr(err);
    const onPreSpawnExit = () => doneOk();

    child.once?.('spawn', onSpawn);
    child.once?.('error', onPreSpawnError);
    child.once?.('exit', onPreSpawnExit);

    const isRealChild = child instanceof ChildProcess;
    if (!isRealChild && typeof child.pid === 'number' && child.pid > 0) {
      immediateTimer = setImmediate(doneOk);
    }
  });
}
