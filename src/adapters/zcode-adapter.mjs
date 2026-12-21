import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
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
import { checkZcodeLivePresence, getZcodeSessionMeta, listZcodeSessions, readZcodeSession } from './zcode-store.mjs';

const MAC_DEFAULT_ZCODE_CJS = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs';

export function resolveZcodeBin(configured) {
  if (configured && String(configured).trim()) return String(configured).trim();
  if (process.platform === 'darwin' && fs.existsSync(MAC_DEFAULT_ZCODE_CJS)) return MAC_DEFAULT_ZCODE_CJS;
  return 'zcode';
}

function buildZcodeChildEnv(resolvedBin) {
  const extra = {};
  if (!process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE && resolvedBin && path.basename(resolvedBin) === 'zcode.cjs') {
    const bundled = path.resolve(path.dirname(resolvedBin), '..', 'config', 'provider', 'zcode-builtin.json');
    if (fs.existsSync(bundled)) {
      extra.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = bundled;
      if (!process.env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE) {
        extra.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE = bundled;
      }
    }
  }
  return buildCliChildEnv(extra);
}

export function createZcodeAdapter({
  zcodeBin = '',
  dataDir = path.join(os.homedir(), '.zcode', 'cli'),
  defaultWaitSec = 45,
  maxWaitSec = 120,
  rpcTimeoutMs = 20000,
  cancelTimeoutMs = 3000,
  scrubOpts = {},
  spawnImpl = spawn,
  DatabaseSync,
} = {}) {
  const bin = resolveZcodeBin(zcodeBin);
  const jobs = createManagedJobStore({ label: 'zcode', cancelTimeoutMs, scrubOpts });

  function buildArgs({ prompt, session_id, cwd }) {
    // Use `--prompt=<text>` so prompts beginning with `-` can never be parsed as CLI flags.
    const args = [`--prompt=${prompt}`, '--mode', 'yolo', '--json', '--no-color'];
    if (session_id) args.push('--resume', session_id);
    if (cwd && typeof cwd === 'string' && fs.existsSync(cwd)) args.push('--cwd', cwd);
    return args;
  }

  function externalPresenceExcluding(sid, ownPid) {
    return checkZcodeLivePresence({ dataDir, session_id: sid, DatabaseSync }).filter((p) => p.pid !== ownPid);
  }

  function handleZcodeEvent(ev, job) {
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

  function handleStdoutLine(line, job) {
    if (line.trim() && !line.trim().startsWith('{')) {
      job.lastText = appendScrubbedTail(job.lastText, `${line}\n`, { maxChars: 24000, scrubOpts });
    }
  }

  return {
    name: 'zcode',

    resolveId(sessionId) {
      return jobs.resolveId(sessionId);
    },

    dispose() {
      return jobs.dispose();
    },

    async list({ cwd, limit = 15, include_archived = false } = {}) {
      const maxItems = clampInt(limit, 15, 1, 50);
      const res = listZcodeSessions({ dataDir, cwd, limit: maxItems, includeArchived: include_archived, scrubOpts, DatabaseSync });
      return {
        ...res,
        sessions: res.sessions.map((s) => (jobs.isAlive(s.id) ? { ...s, status: 'running' } : s)),
      };
    },

    async read({ session_id, last_n = 8, include_git_stat = true, max_chars = 8000 } = {}) {
      const sid = jobs.resolveId(assertValidSessionId(session_id));
      const n = clampInt(last_n, 8, 1, 30);
      const cap = clampInt(max_chars, 8000, 500, 20000);
      const snap = readZcodeSession({ dataDir, session_id: sid, lastN: n, maxChars: cap, scrubOpts, DatabaseSync });
      const extMs = snap.session?.updated_at ? Date.parse(snap.session.updated_at) : NaN;
      const job = jobs.pruneIfStale(sid, extMs);
      const alive = jobs.isAlive(sid);
      if (!snap.exists && !job) {
        throw new Error(`ZCode session not found: ${sid}`);
      }
      const external = snap.livePresence.filter((p) => p.pid !== job?.pid);
      const cwd = snap.session?.cwd || job?.cwd || null;
      const gitStat = include_git_stat && cwd ? await getGitDiffStat(cwd, { maxChars: 1500, ...scrubOpts }) : null;
      const state = alive ? 'running' : external.length > 0 ? 'running_external' : job?.status || 'idle';
      return {
        target: 'zcode',
        session_id: sid,
        state,
        ...(snap.session ? { session: snap.session } : {}),
        ...(external.length > 0 ? { external_pids: external.map((p) => p.pid) } : {}),
        transcript: snap.transcript || (job?.lastText ? scrubText(job.lastText, { ...scrubOpts, maxChars: cap }) : ''),
        ...(job ? { managed_job: { pid: job.pid, status: job.status, exit_code: job.exit_code } } : {}),
        ...(gitStat ? { git_stat: gitStat } : {}),
      };
    },

    async send({ prompt, session_id, cwd, wait_sec = 0, _expectedGen } = {}) {
      if (jobs.isDisposed()) throw new Error('ZCode adapter is shutting down.');
      const cleanPrompt = assertValidPrompt(prompt, 'prompt', { maxBytes: MAX_ARGV_PROMPT_BYTES });
      const sid = session_id ? jobs.assertResumableId(assertValidSessionId(session_id)) : null;
      let effectiveCwd = cwd;
      let expectedGen;

      if (sid) {
        expectedGen = _expectedGen !== undefined ? _expectedGen : jobs.getInterruptGen(sid);
        const active = jobs.get(sid);
        const external = externalPresenceExcluding(sid, active?.pid);
        if (external.length > 0) {
          throw new Error(
            `ZCode session ${sid} is active in external process pid=${external.map((p) => p.pid).join(',')}; refusing concurrent write.`,
          );
        }
        if (!effectiveCwd) {
          const meta = getZcodeSessionMeta({ dataDir, session_id: sid, DatabaseSync });
          if (meta?.cwd) effectiveCwd = meta.cwd;
        }
      }

      const { command, args } = resolveCommandAndArgs(bin, buildArgs({ prompt: cleanPrompt, session_id: sid, cwd: effectiveCwd }));
      const job = await jobs.spawnJob({
        command,
        args,
        cwd: effectiveCwd,
        env: buildZcodeChildEnv(bin),
        initialSessionId: sid,
        spawnImpl,
        onEvent: handleZcodeEvent,
        onStdoutLine: handleStdoutLine,
        expectedGen,
      });

      const resolvedId = sid || (await jobs.waitForSessionId(job, Math.min(3500, rpcTimeoutMs)));
      const dispatched = {
        target: 'zcode',
        session_id: resolvedId,
        mode: sid ? 'zcode_prompt_resume' : 'zcode_prompt_new',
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
      if (jobs.isDisposed()) throw new Error('ZCode adapter is shutting down.');
      const rawSid = assertValidSessionId(session_id);
      const cleanPrompt = assertValidPrompt(prompt, 'prompt', { maxBytes: MAX_ARGV_PROMPT_BYTES });
      const genBefore = jobs.getInterruptGen(rawSid);
      const sid = await jobs.resolveSteerId(rawSid, rpcTimeoutMs);
      if (jobs.isDisposed() || jobs.getInterruptGen(rawSid) !== genBefore || jobs.getInterruptGen(sid) !== genBefore) {
        throw new Error(`Steer aborted because ZCode session ${sid} was interrupted.`);
      }
      const active = jobs.get(sid);
      const external = externalPresenceExcluding(sid, active?.pid);
      if (external.length > 0) {
        return {
          target: 'zcode',
          session_id: sid,
          ok: false,
          mode: 'zcode_external_active',
          external_pids: external.map((p) => p.pid),
          note: `ZCode session ${sid} is running in external process pid=${external.map((p) => p.pid).join(',')}; wait or stop it there first.`,
        };
      }
      const { replaced } = await jobs.cancelForReplace(sid);
      if (jobs.isDisposed() || jobs.getInterruptGen(rawSid) !== genBefore || jobs.getInterruptGen(sid) !== genBefore) {
        throw new Error(`Steer aborted because ZCode session ${sid} was interrupted.`);
      }
      const res = await this.send({ session_id: sid, prompt: cleanPrompt, wait_sec: 0, _expectedGen: genBefore });
      return { ...res, ok: true, mode: replaced ? 'zcode_cancel_and_resume' : 'zcode_prompt_resume_idle' };
    },

    async interrupt({ session_id } = {}) {
      const sid = jobs.resolveId(assertValidSessionId(session_id));
      const res = jobs.interrupt(sid);
      if (res.signaled) {
        return { target: 'zcode', session_id: res.job.session_id, interrupted: true, mode: 'cli_sigterm', pid: res.job.pid };
      }
      const external = externalPresenceExcluding(sid, res.job?.pid);
      return {
        target: 'zcode',
        session_id: sid,
        interrupted: false,
        state: external.length > 0 ? 'running_external' : res.job?.status || 'idle',
        ...(external.length > 0 ? { external_pids: external.map((p) => p.pid) } : {}),
        note:
          external.length > 0
            ? `ZCode session ${sid} is running in external process pid=${external.map((p) => p.pid).join(',')}; stop it in ZCode UI/TUI.`
            : res.alreadyExited
              ? 'Managed ZCode process had already exited.'
              : 'No active managed ZCode job for this session.',
      };
    },

    async wait({ session_id, timeout_sec = defaultWaitSec } = {}) {
      const sid = jobs.resolveId(assertValidSessionId(session_id));
      const sec = clampInt(timeout_sec, defaultWaitSec, 5, maxWaitSec);
      const waited = await jobs.waitForJob(sid, sec * 1000);
      if (!waited) {
        const deadline = Date.now() + sec * 1000;
        const meta = getZcodeSessionMeta({ dataDir, session_id: sid, DatabaseSync });
        if (!meta) throw new Error(`ZCode session not found: ${sid}`);
        let live = checkZcodeLivePresence({ dataDir, session_id: sid, DatabaseSync });
        while (live.length > 0 && Date.now() < deadline && !jobs.isDisposed()) {
          await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(50, deadline - Date.now()))));
          live = checkZcodeLivePresence({ dataDir, session_id: sid, DatabaseSync });
        }
        const snap = readZcodeSession({ dataDir, session_id: sid, lastN: 4, maxChars: 6000, scrubOpts, DatabaseSync });
        return {
          target: 'zcode',
          session_id: sid,
          state: live.length > 0 ? 'running_external_timeout' : 'idle',
          ...(live.length > 0 ? { external_pids: live.map((p) => p.pid) } : {}),
          transcript: snap.transcript,
        };
      }
      const { job, timedOut } = waited;
      const snap = readZcodeSession({ dataDir, session_id: job.session_id, lastN: 4, maxChars: 6000, scrubOpts, DatabaseSync });
      return {
        target: 'zcode',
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
