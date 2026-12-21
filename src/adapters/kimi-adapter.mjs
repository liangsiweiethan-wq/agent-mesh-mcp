import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  assertValidOptionalToken,
  assertValidPrompt,
  assertValidSessionId,
  clampInt,
  getGitDiffStat,
  MAX_ARGV_PROMPT_BYTES,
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
import { checkKimiLock, getKimiSessionMeta, listKimiSessions, readKimiSession } from './kimi-store.mjs';

export function createKimiAdapter({
  kimiBin = 'kimi',
  dataDir = path.join(os.homedir(), '.kimi-code'),
  defaultWaitSec = 45,
  maxWaitSec = 120,
  rpcTimeoutMs = 20000,
  cancelTimeoutMs = 3000,
  scrubOpts = {},
  spawnImpl = spawn,
  DatabaseSync,
} = {}) {
  const jobs = createManagedJobStore({ label: 'kimicode', cancelTimeoutMs, scrubOpts });
  const isExternalLock = (lock, ownPid) => Boolean(lock.locked && (lock.probeError || !ownPid || lock.pid !== ownPid));

  function buildArgs({ prompt, session_id, model }) {
    // Use `--prompt=<text>` so prompts beginning with `-` cannot be parsed as flags.
    // Note: kimi CLI rejects combining `--prompt` with interactive flags (`--auto`/`--yolo`).
    const args = ['--output-format', 'stream-json'];
    if (session_id) args.push('--session', session_id);
    if (model) args.push('--model', model);
    args.push(`--prompt=${prompt}`);
    return args;
  }

  function handleKimiEvent(ev, job) {
    const sid = extractSessionIdFromEvent(ev);
    if (sid && job.pending_session_id) job.registerSessionId(sid);
    const txt = extractAssistantTextFromEvent(ev);
    if (txt) {
      job.lastText = ev.type?.includes('delta')
        ? appendScrubbedTail(job.lastText, txt, { maxChars: 24000, scrubOpts })
        : scrubAndTail(txt, { maxChars: 24000, scrubOpts });
    }
    if (ev.type === 'error' || ev.error) {
      const msg = typeof ev.error === 'string' ? ev.error : ev.message || JSON.stringify(ev.error);
      job.stderr = appendScrubbedTail(job.stderr, `\n${msg}`, { maxChars: 8000, scrubOpts });
    }
  }

  return {
    name: 'kimicode',

    resolveId(sessionId) {
      return jobs.resolveId(sessionId);
    },

    dispose() {
      return jobs.dispose();
    },

    async list({ cwd, limit = 15, include_archived = false } = {}) {
      const maxItems = clampInt(limit, 15, 1, 50);
      const res = listKimiSessions({ dataDir, cwd, limit: maxItems, includeArchived: include_archived, scrubOpts, DatabaseSync });
      return {
        ...res,
        sessions: res.sessions.map((s) => (jobs.isAlive(s.id) ? { ...s, status: 'running' } : s)),
      };
    },

    async read({ session_id, last_n = 8, include_git_stat = true, max_chars = 8000 } = {}) {
      const sid = jobs.resolveId(assertValidSessionId(session_id));
      const n = clampInt(last_n, 8, 1, 30);
      const cap = clampInt(max_chars, 8000, 500, 20000);
      const snap = readKimiSession({ dataDir, session_id: sid, lastN: n, maxChars: cap, scrubOpts, DatabaseSync });
      const extMs = snap.session?.updated_at ? Date.parse(snap.session.updated_at) : NaN;
      const job = jobs.pruneIfStale(sid, extMs);
      const alive = jobs.isAlive(sid);
      if (!snap.exists && !job) {
        throw new Error(`Kimi session not found: ${sid}`);
      }
      const externalLocked = isExternalLock(snap.lock, job?.pid);
      const cwd = snap.session?.cwd || job?.cwd || null;
      const gitStat = include_git_stat && cwd ? await getGitDiffStat(cwd, { maxChars: 1500, ...scrubOpts }) : null;
      const state = alive ? 'running' : externalLocked ? 'running_external' : job?.status || 'idle';
      return {
        target: 'kimicode',
        session_id: sid,
        state,
        ...(snap.session ? { session: snap.session } : {}),
        ...(externalLocked && snap.lock.pid ? { external_lock_pid: snap.lock.pid, external_client: snap.lock.client } : {}),
        ...(externalLocked && snap.lock.probeError ? { lock_probe_error: snap.lock.probeError } : {}),
        transcript: snap.transcript || (job?.lastText ? scrubText(job.lastText, { ...scrubOpts, maxChars: cap }) : ''),
        ...(job ? { managed_job: { pid: job.pid, status: job.status, exit_code: job.exit_code } } : {}),
        ...(gitStat ? { git_stat: gitStat } : {}),
      };
    },

    async send({ prompt, session_id, cwd, model, wait_sec = 0, _expectedGen } = {}) {
      if (jobs.isDisposed()) throw new Error('Kimi adapter is shutting down.');
      const cleanPrompt = assertValidPrompt(prompt, 'prompt', { maxBytes: MAX_ARGV_PROMPT_BYTES });
      const cleanModel = assertValidOptionalToken(model, 'model');
      const sid = session_id ? jobs.assertResumableId(assertValidSessionId(session_id)) : null;
      let effectiveCwd = cwd;
      let expectedGen;

      if (sid) {
        expectedGen = _expectedGen !== undefined ? _expectedGen : jobs.getInterruptGen(sid);
        const active = jobs.get(sid);
        const lock = checkKimiLock(dataDir, sid);
        if (isExternalLock(lock, active?.pid)) {
          const detail = lock.probeError ? `lock check failed (${lock.probeError})` : `locked by external process pid=${lock.pid}`;
          throw new Error(`Kimi session ${sid} is ${detail}; refusing concurrent write.`);
        }
        if (!effectiveCwd) {
          const meta = getKimiSessionMeta({ dataDir, session_id: sid, DatabaseSync });
          if (meta?.cwd) effectiveCwd = meta.cwd;
        }
      }

      const { command, args } = resolveCommandAndArgs(kimiBin, buildArgs({ prompt: cleanPrompt, session_id: sid, model: cleanModel }));
      const job = await jobs.spawnJob({
        command,
        args,
        cwd: effectiveCwd,
        env: buildCliChildEnv(),
        initialSessionId: sid,
        spawnImpl,
        onEvent: handleKimiEvent,
        expectedGen,
      });

      const resolvedId = sid || (await jobs.waitForSessionId(job, Math.min(3500, rpcTimeoutMs)));
      const dispatched = {
        target: 'kimicode',
        session_id: resolvedId,
        mode: sid ? 'kimi_stream_resume' : 'kimi_stream_new',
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
      if (jobs.isDisposed()) throw new Error('Kimi adapter is shutting down.');
      const rawSid = assertValidSessionId(session_id);
      const cleanPrompt = assertValidPrompt(prompt, 'prompt', { maxBytes: MAX_ARGV_PROMPT_BYTES });
      const genBefore = jobs.getInterruptGen(rawSid);
      const sid = await jobs.resolveSteerId(rawSid, rpcTimeoutMs);
      if (jobs.isDisposed() || jobs.getInterruptGen(rawSid) !== genBefore || jobs.getInterruptGen(sid) !== genBefore) {
        throw new Error(`Steer aborted because Kimi session ${sid} was interrupted.`);
      }
      const active = jobs.get(sid);
      const lock = checkKimiLock(dataDir, sid);
      if (isExternalLock(lock, active?.pid)) {
        return {
          target: 'kimicode',
          session_id: sid,
          ok: false,
          mode: 'kimi_external_locked',
          ...(lock.pid ? { external_lock_pid: lock.pid } : {}),
          ...(lock.probeError ? { lock_probe_error: lock.probeError } : {}),
          note: lock.probeError
            ? `Unable to verify Kimi lock for ${sid} (${lock.probeError}); refusing concurrent steer.`
            : `Kimi session ${sid} is locked by external process pid=${lock.pid}; wait or stop it in Kimi Code first.`,
        };
      }
      const { replaced } = await jobs.cancelForReplace(sid);
      if (jobs.isDisposed() || jobs.getInterruptGen(rawSid) !== genBefore || jobs.getInterruptGen(sid) !== genBefore) {
        throw new Error(`Steer aborted because Kimi session ${sid} was interrupted.`);
      }
      const res = await this.send({ session_id: sid, prompt: cleanPrompt, wait_sec: 0, _expectedGen: genBefore });
      return { ...res, ok: true, mode: replaced ? 'kimi_cancel_and_resume' : 'kimi_stream_resume_idle' };
    },

    async interrupt({ session_id } = {}) {
      const sid = jobs.resolveId(assertValidSessionId(session_id));
      const res = jobs.interrupt(sid);
      if (res.signaled) {
        return { target: 'kimicode', session_id: res.job.session_id, interrupted: true, mode: 'cli_sigterm', pid: res.job.pid };
      }
      const lock = checkKimiLock(dataDir, sid);
      const externalLocked = isExternalLock(lock, res.job?.pid);
      return {
        target: 'kimicode',
        session_id: sid,
        interrupted: false,
        state: externalLocked ? 'running_external' : res.job?.status || 'idle',
        ...(externalLocked && lock.pid ? { external_lock_pid: lock.pid } : {}),
        ...(externalLocked && lock.probeError ? { lock_probe_error: lock.probeError } : {}),
        note: externalLocked
          ? lock.probeError
            ? `Unable to verify Kimi lock for ${sid} (${lock.probeError}).`
            : `Kimi session ${sid} is locked by external process pid=${lock.pid}; stop it in Kimi Code UI/CLI.`
          : res.alreadyExited
            ? 'Managed Kimi process had already exited.'
            : 'No active managed Kimi job for this session.',
      };
    },

    async wait({ session_id, timeout_sec = defaultWaitSec } = {}) {
      const sid = jobs.resolveId(assertValidSessionId(session_id));
      const sec = clampInt(timeout_sec, defaultWaitSec, 5, maxWaitSec);
      const waited = await jobs.waitForJob(sid, sec * 1000);
      if (!waited) {
        const deadline = Date.now() + sec * 1000;
        const meta = getKimiSessionMeta({ dataDir, session_id: sid, DatabaseSync });
        if (!meta) throw new Error(`Kimi session not found: ${sid}`);
        let lock = checkKimiLock(dataDir, sid);
        while (lock.locked && !lock.probeError && Date.now() < deadline && !jobs.isDisposed()) {
          await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(50, deadline - Date.now()))));
          lock = checkKimiLock(dataDir, sid);
        }
        if (lock.probeError) {
          return {
            target: 'kimicode',
            session_id: sid,
            state: 'lock_unverified',
            lock_probe_error: lock.probeError,
            note: `Unable to verify Kimi lock (${lock.probeError}); aborted wait.`,
          };
        }
        const snap = readKimiSession({ dataDir, session_id: sid, lastN: 4, maxChars: 6000, scrubOpts, DatabaseSync });
        return {
          target: 'kimicode',
          session_id: sid,
          state: lock.locked ? 'running_external_timeout' : 'idle',
          ...(lock.locked && lock.pid ? { external_lock_pid: lock.pid } : {}),
          transcript: snap.transcript,
        };
      }
      const { job, timedOut } = waited;
      const snap = readKimiSession({ dataDir, session_id: job.session_id, lastN: 4, maxChars: 6000, scrubOpts, DatabaseSync });
      return {
        target: 'kimicode',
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
