import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  assertValidProfileName,
  assertValidPrompt,
  assertValidSessionId,
  clampInt,
  getGitDiffStat,
  scrubText,
} from '../guards.mjs';
import { createManagedJobStore } from './cli-job-runner.mjs';
import {
  appendScrubbedTail,
  buildCliChildEnv,
  extractAssistantTextFromEvent,
  extractSessionIdFromEvent,
  resolveCommandAndArgs,
  scrubAndTail,
} from './cli-utils.mjs';
import { findDshLockStatus, getDshSessionMeta, listDshSessions, readDshSession } from './dsh-store.mjs';

export function createDshAdapter({
  dshBin = 'dsh',
  dataDir = path.join(os.homedir(), '.dsh'),
  headlessProfile = 'headless',
  defaultWaitSec = 45,
  maxWaitSec = 120,
  rpcTimeoutMs = 20000,
  cancelTimeoutMs = 3000,
  scrubOpts = {},
  spawnImpl = spawn,
  lockProbeImpl,
  DatabaseSync,
} = {}) {
  const profileName = assertValidProfileName(headlessProfile, 'dshHeadlessProfile') || 'headless';
  const jobs = createManagedJobStore({ label: 'dsh', cancelTimeoutMs, scrubOpts });
  const probeLock = (sid) => findDshLockStatus(dataDir, sid, lockProbeImpl ? { lockProbeImpl } : {});
  const isExternalLock = (lock, ownPid) => Boolean(lock.locked && (lock.probeError || !ownPid || lock.pid !== ownPid));

  function buildArgs({ session_id }) {
    const args = ['--profile', profileName, '--json'];
    if (session_id) args.push('--session-id', session_id);
    args.push('--approval-policy', 'never', '-');
    return args;
  }

  function handleDshEvent(ev, job) {
    const sid = extractSessionIdFromEvent(ev);
    if (sid && job.pending_session_id) job.registerSessionId(sid);
    const txt = extractAssistantTextFromEvent(ev);
    if (txt && (ev.type?.includes('assistant') || ev.type?.includes('message') || ev.type?.includes('delta') || ev.type?.includes('result') || ev.type === 'text')) {
      job.lastText = ev.type?.includes('delta')
        ? appendScrubbedTail(job.lastText, txt, { maxChars: 24000, scrubOpts })
        : scrubAndTail(txt, { maxChars: 24000, scrubOpts });
    }
    if (ev.type === 'error' || ev.error) {
      const msg = typeof ev.error === 'string' ? ev.error : ev.message || JSON.stringify(ev.error);
      job.stderr = appendScrubbedTail(job.stderr, `\n${msg}`, { maxChars: 8000, scrubOpts });
    }
  }

  function jobSummary(job) {
    if (!job) return null;
    return {
      pid: job.pid,
      status: job.status,
      exit_code: job.exit_code,
      started_at: job.started_at,
      finished_at: job.finished_at,
      ...(job.lastText ? { last_text: scrubText(job.lastText, { ...scrubOpts, maxChars: 6000 }) } : {}),
      ...(job.stderr.trim() ? { stderr_tail: scrubText(job.stderr.trim(), { ...scrubOpts, maxChars: 2000 }) } : {}),
    };
  }

  return {
    name: 'dsh',

    resolveId(sessionId) {
      return jobs.resolveId(sessionId);
    },

    dispose() {
      return jobs.dispose();
    },

    async list({ cwd, limit = 15 } = {}) {
      const maxItems = clampInt(limit, 15, 1, 50);
      const res = listDshSessions({ dataDir, cwd, limit: maxItems, DatabaseSync });
      return {
        ...res,
        sessions: res.sessions.map((s) => (jobs.isAlive(s.id) ? { ...s, status: 'running' } : s)),
      };
    },

    async read({ session_id, last_n = 8, include_git_stat = true, max_chars = 8000 } = {}) {
      const sid = jobs.resolveId(assertValidSessionId(session_id));
      const n = clampInt(last_n, 8, 1, 30);
      const cap = clampInt(max_chars, 8000, 500, 20000);
      const snap = readDshSession({ dataDir, session_id: sid, lastN: n, maxChars: cap, scrubOpts, DatabaseSync });
      const lock = await probeLock(sid);
      const extMs = snap.session?.created_at ? Date.parse(snap.session.created_at) : NaN;
      const job = jobs.pruneIfStale(sid, extMs);
      const alive = jobs.isAlive(sid);
      if (!snap.exists && !job) {
        throw new Error(`DSH session not found: ${sid}`);
      }
      const extLocked = isExternalLock(lock, job?.pid);
      const cwd = snap.session?.cwd || job?.cwd || null;
      const gitStat = include_git_stat && cwd ? await getGitDiffStat(cwd, { maxChars: 1500, ...scrubOpts }) : null;
      const state = alive ? 'running' : extLocked ? 'running_external' : job?.status || 'idle';
      return {
        target: 'dsh',
        session_id: sid,
        state,
        ...(snap.session ? { session: snap.session } : {}),
        ...(extLocked && lock.pid ? { external_lock_pid: lock.pid } : {}),
        ...(extLocked && lock.probeError ? { lock_probe_error: lock.probeError } : {}),
        transcript: snap.transcript || (job?.lastText ? scrubText(job.lastText, { ...scrubOpts, maxChars: cap }) : ''),
        ...(job ? { managed_job: jobSummary(job) } : {}),
        ...(gitStat ? { git_stat: gitStat } : {}),
      };
    },

    async send({ prompt, session_id, cwd, wait_sec = 0, _expectedGen } = {}) {
      if (jobs.isDisposed()) throw new Error('DSH adapter is shutting down.');
      const cleanPrompt = assertValidPrompt(prompt);
      const sid = session_id ? jobs.assertResumableId(assertValidSessionId(session_id)) : null;
      let effectiveCwd = cwd;
      let expectedGen;
      if (sid) {
        expectedGen = _expectedGen !== undefined ? _expectedGen : jobs.getInterruptGen(sid);
        const lock = await probeLock(sid);
        const active = jobs.get(sid);
        if (isExternalLock(lock, active?.pid)) {
          const detail = lock.probeError ? `lock probe failed (${lock.probeError})` : `locked by external process pid=${lock.pid}`;
          throw new Error(`DSH session ${sid} is ${detail}; refusing concurrent write.`);
        }
        if (!effectiveCwd) {
          const meta = getDshSessionMeta({ dataDir, session_id: sid, DatabaseSync });
          if (meta?.cwd) effectiveCwd = meta.cwd;
        }
      }

      const { command, args } = resolveCommandAndArgs(dshBin, buildArgs({ session_id: sid }));
      const job = await jobs.spawnJob({
        command,
        args,
        cwd: effectiveCwd,
        env: buildCliChildEnv(),
        initialSessionId: sid,
        stdinText: cleanPrompt,
        spawnImpl,
        onEvent: handleDshEvent,
        expectedGen,
      });

      const resolvedId = sid || (await jobs.waitForSessionId(job, Math.min(3500, rpcTimeoutMs)));
      const dispatched = {
        target: 'dsh',
        session_id: resolvedId,
        mode: sid ? 'dsh_headless_resume' : 'dsh_headless_new',
        pid: job.pid,
        state: job.exited ? job.status : 'running',
        ...(job.pending_session_id ? { pending_session_id: true } : {}),
      };

      const waitSec = clampInt(wait_sec, 0, 0, maxWaitSec);
      if (waitSec > 0) {
        return await this.wait({ session_id: resolvedId, timeout_sec: waitSec });
      }
      return dispatched;
    },

    async steer({ session_id, prompt } = {}) {
      if (jobs.isDisposed()) throw new Error('DSH adapter is shutting down.');
      const rawSid = assertValidSessionId(session_id);
      const cleanPrompt = assertValidPrompt(prompt);
      const genBefore = jobs.getInterruptGen(rawSid);
      const sid = await jobs.resolveSteerId(rawSid, rpcTimeoutMs);
      if (jobs.isDisposed() || jobs.getInterruptGen(rawSid) !== genBefore || jobs.getInterruptGen(sid) !== genBefore) {
        throw new Error(`Steer aborted because DSH session ${sid} was interrupted.`);
      }
      const lock = await probeLock(sid);
      const active = jobs.get(sid);
      if (isExternalLock(lock, active?.pid)) {
        return {
          target: 'dsh',
          session_id: sid,
          ok: false,
          mode: 'dsh_external_locked',
          ...(lock.pid ? { external_lock_pid: lock.pid } : {}),
          ...(lock.probeError ? { lock_probe_error: lock.probeError } : {}),
          note: lock.probeError
            ? `Unable to verify DSH lock for ${sid} (${lock.probeError}); refusing concurrent steer.`
            : `DSH session ${sid} is active in an external process (pid=${lock.pid}); wait or stop it there before steering.`,
        };
      }
      const { replaced } = await jobs.cancelForReplace(sid);
      if (jobs.isDisposed() || jobs.getInterruptGen(rawSid) !== genBefore || jobs.getInterruptGen(sid) !== genBefore) {
        throw new Error(`Steer aborted because DSH session ${sid} was interrupted.`);
      }
      const res = await this.send({ session_id: sid, prompt: cleanPrompt, wait_sec: 0, _expectedGen: genBefore });
      return { ...res, ok: true, mode: replaced ? 'dsh_cancel_and_resume' : 'dsh_headless_resume_idle' };
    },

    async interrupt({ session_id } = {}) {
      const sid = jobs.resolveId(assertValidSessionId(session_id));
      const res = jobs.interrupt(sid);
      if (res.signaled) {
        return { target: 'dsh', session_id: res.job.session_id, interrupted: true, mode: 'cli_sigterm', pid: res.job.pid };
      }
      const lock = await probeLock(sid);
      const extLocked = isExternalLock(lock, res.job?.pid);
      return {
        target: 'dsh',
        session_id: sid,
        interrupted: false,
        state: extLocked ? 'running_external' : res.job?.status || 'idle',
        ...(extLocked && lock.pid ? { external_lock_pid: lock.pid } : {}),
        ...(extLocked && lock.probeError ? { lock_probe_error: lock.probeError } : {}),
        note: extLocked
          ? lock.probeError
            ? `Unable to verify DSH lock for ${sid} (${lock.probeError}).`
            : `DSH session ${sid} is held by external process pid=${lock.pid}; stop it in DSH Desktop/CLI.`
          : res.alreadyExited
            ? 'Managed DSH process had already exited.'
            : 'No active managed DSH job for this session.',
      };
    },

    async wait({ session_id, timeout_sec = defaultWaitSec } = {}) {
      const sid = jobs.resolveId(assertValidSessionId(session_id));
      const sec = clampInt(timeout_sec, defaultWaitSec, 5, maxWaitSec);
      const waited = await jobs.waitForJob(sid, sec * 1000);
      if (!waited) {
        const deadline = Date.now() + sec * 1000;
        const meta = getDshSessionMeta({ dataDir, session_id: sid, DatabaseSync });
        if (!meta) throw new Error(`DSH session not found: ${sid}`);
        let lock = await probeLock(sid);
        while (lock.locked && !lock.probeError && Date.now() < deadline && !jobs.isDisposed()) {
          await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(50, deadline - Date.now()))));
          lock = await probeLock(sid);
        }
        if (lock.probeError) {
          return {
            target: 'dsh',
            session_id: sid,
            state: 'lock_unverified',
            lock_probe_error: lock.probeError,
            note: `Unable to verify DSH session.lock (${lock.probeError}); aborted wait without polling persisted_docs.`,
          };
        }
        const snap = readDshSession({ dataDir, session_id: sid, lastN: 4, maxChars: 6000, scrubOpts, DatabaseSync });
        return {
          target: 'dsh',
          session_id: sid,
          state: lock.locked ? 'running_external_timeout' : 'idle',
          ...(lock.locked && lock.pid ? { external_lock_pid: lock.pid } : {}),
          transcript: snap.transcript,
        };
      }
      const { job, timedOut } = waited;
      const snap = readDshSession({ dataDir, session_id: job.session_id, lastN: 4, maxChars: 6000, scrubOpts, DatabaseSync });
      return {
        target: 'dsh',
        session_id: job.session_id,
        state: timedOut ? 'running_timeout' : job.status,
        exit_code: job.exit_code,
        ...(job.lastText ? { result: scrubText(job.lastText, { ...scrubOpts, maxChars: 6000 }) } : {}),
        ...(snap.transcript ? { transcript: snap.transcript } : {}),
        ...(job.stderr.trim() && job.status === 'failed' ? { note: scrubText(job.stderr.trim(), { ...scrubOpts, maxChars: 2000 }) } : {}),
      };
    },

    async answer({ session_id, action, answers = [], reason = '' } = {}) {
      const sid = assertValidSessionId(session_id);
      const text =
        action === 'approve'
          ? reason || 'Approved. Please proceed.'
          : action === 'deny'
            ? reason || 'Denied. Please revise the plan.'
            : Array.isArray(answers) && answers.length
              ? answers.join('\n')
              : reason;
      if (!text) throw new Error('answer requires answers or reason.');
      return await this.send({ session_id: sid, prompt: text, wait_sec: 0 });
    },
  };
}
