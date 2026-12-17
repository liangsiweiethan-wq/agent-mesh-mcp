import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertValidOptionalToken,
  assertValidPrompt,
  assertValidSessionId,
  clampInt,
  getGitDiffStat,
  scrubText,
} from '../guards.mjs';
import { callConversationService, discoverAntigravityDesktop } from './agy-client.mjs';
import { lookupConversationWorkspace, readRecentTranscriptSteps, resolveProjectIdForCwd } from './agy-store.mjs';

export { callConversationService, discoverAntigravityDesktop };

const isChildExited = (child) =>
  !child || (child.exitCode !== null && child.exitCode !== undefined) || (child.signalCode !== null && child.signalCode !== undefined);
const isJobAlive = (job) => Boolean(job && !job.exited && !isChildExited(job.child));

function terminateChild(child) {
  if (isChildExited(child)) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    if (!isChildExited(child)) {
      try { child.kill('SIGKILL'); } catch {}
    }
  }, 2000);
  killTimer.unref?.();
}

function terminateChildAndWait(job, timeoutMs = 3000) {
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
      child.kill('SIGTERM');
    } catch (err) {
      if (err?.code === 'ESRCH') {
        job.exited = true;
        finish(true);
        return;
      }
      // Do not treat arbitrary kill errors as confirmed process exit; wait for exit or timeout.
    }
    const sigkillDelay = Math.min(2000, Math.max(20, Math.floor(timeoutMs * 0.6)));
    killTimer = setTimeout(() => {
      if (!isJobAlive(job)) return;
      try {
        child.kill('SIGKILL');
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

export function createAgyDesktopAdapter({
  appDataDir = path.join(os.homedir(), '.gemini', 'antigravity'),
  agyBin = 'agy',
  defaultWaitSec = 45,
  maxWaitSec = 120,
  cancelTimeoutMs = 3000,
  pollIntervalMs = 1500,
  discoverImpl = discoverAntigravityDesktop,
  rpcImpl = callConversationService,
  spawnImpl = spawn,
} = {}) {
  const activeCliJobs = new Map();
  let disposed = false;

  function requireDesktop() {
    const server = discoverImpl({ appDataDir });
    if (!server) {
      throw new Error('Antigravity.app is not running (headed Desktop required; headless mode is forbidden). Open Antigravity.app first.');
    }
    return server;
  }

  function launchHeadedResume({ session_id, prompt, cwd, model }) {
    if (disposed) {
      throw new Error('Antigravity adapter is shutting down.');
    }
    requireDesktop();
    const existing = activeCliJobs.get(session_id);
    if (isJobAlive(existing)) {
      throw new Error(
        `An active agy resume job (pid=${existing.pid}) is still running or exiting for conversation ${session_id}. Wait for it to exit before launching a replacement.`,
      );
    }

    const args = ['-r', session_id];
    const cleanModel = assertValidOptionalToken(model, 'model');
    if (cleanModel) args.push('--model', cleanModel);
    args.push('-p', prompt);

    const env = { ...process.env };
    delete env.CODEX_SHELL;

    const child = spawnImpl(agyBin, args, {
      cwd: cwd && typeof cwd === 'string' && fs.existsSync(cwd) ? cwd : os.homedir(),
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });

    const job = {
      session_id,
      pid: child.pid,
      status: 'running',
      cancelRequested: false,
      exited: false,
      stdout: '',
      stderr: '',
      exit_code: null,
      started_at: new Date().toISOString(),
      finished_at: null,
      child,
    };
    activeCliJobs.set(session_id, job);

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
      }
    });
    child.on('exit', (code, sig) => {
      job.exited = true;
      job.exit_code = code;
      job.status = job.cancelRequested ? 'cancelled' : code === 0 ? 'completed' : 'failed';
      if (sig && job.status === 'failed') job.stderr += `\nsignal=${sig}`;
      job.finished_at = new Date().toISOString();
    });

    return { target: 'agy', session_id, mode: 'headed_cli_resume', pid: job.pid, state: 'running' };
  }

  return {
    name: 'agy',

    dispose() {
      disposed = true;
      const alive = [];
      for (const job of activeCliJobs.values()) {
        if (isJobAlive(job)) {
          job.cancelRequested = true;
          alive.push(job);
        }
      }
      activeCliJobs.clear();
      if (alive.length === 0) return Promise.resolve();
      return Promise.allSettled(alive.map((job) => terminateChildAndWait(job, cancelTimeoutMs))).then(() => undefined);
    },

    async list({ cwd, limit = 15, include_archived = false } = {}) {
      const server = requireDesktop();
      const maxItems = clampInt(limit, 15, 1, 50);
      const projectId = cwd ? resolveProjectIdForCwd(cwd, appDataDir) : null;
      const res = await rpcImpl(server, 'ListConversations', {
        pageSize: maxItems,
        includeArchived: Boolean(include_archived),
        ...(projectId ? { projectId } : {}),
      });
      const convs = Array.isArray(res?.conversations) ? res.conversations : [];
      const sessions = convs.slice(0, maxItems).map((c) => {
        const cliJob = activeCliJobs.get(c.id);
        return {
          id: c.id,
          title: c.annotations?.title || c.state?.summary || '(untitled)',
          status: isJobAlive(cliJob) ? 'running_cli_resume' : c.state?.runState || 'UNKNOWN',
          project_id: c.metadata?.projectId || null,
          tags: c.annotations?.tags || c.metadata?.tags || [],
          updated_at: c.state?.updateTime || c.metadata?.createTime || null,
        };
      });
      return { target: 'agy', count: sessions.length, ...(projectId ? { project_id: projectId } : {}), sessions };
    },

    async read({ session_id, last_n = 8, include_git_stat = true, max_chars = 8000 } = {}) {
      const sid = assertValidSessionId(session_id);
      const server = requireDesktop();
      const n = clampInt(last_n, 8, 1, 30);
      const cap = clampInt(max_chars, 8000, 500, 20000);
      const res = await rpcImpl(server, 'GetConversation', { conversationId: sid });
      const conv = res?.conversation || res || {};
      const transcript = readRecentTranscriptSteps(appDataDir, sid, { lastN: n, maxChars: cap });
      const wsDir = lookupConversationWorkspace(sid, appDataDir);
      const gitStat = include_git_stat && wsDir ? await getGitDiffStat(wsDir) : null;
      const cliJob = activeCliJobs.get(sid);

      return {
        target: 'agy',
        session_id: sid,
        title: conv.annotations?.title || conv.state?.summary || '(untitled)',
        status: isJobAlive(cliJob) ? 'running_cli_resume' : conv.state?.runState || 'UNKNOWN',
        project_id: conv.metadata?.projectId || null,
        cwd: wsDir,
        step_count: transcript.step_count,
        steps: transcript.steps,
        ...(cliJob && cliJob.stdout ? { cli_output_preview: scrubText(cliJob.stdout, { maxChars: 2000 }) } : {}),
        ...(gitStat ? { git_stat: gitStat } : {}),
      };
    },

    async send({ prompt, session_id, cwd, title, model, wait_sec = 0 } = {}) {
      if (disposed) throw new Error('Antigravity adapter is shutting down.');
      const cleanPrompt = assertValidPrompt(prompt);
      const cleanModel = assertValidOptionalToken(model, 'model');
      const server = requireDesktop();
      let dispatched;
      if (session_id) {
        const sid = assertValidSessionId(session_id);
        const res = await rpcImpl(server, 'GetConversation', { conversationId: sid });
        const runState = res?.conversation?.state?.runState;
        if (runState === 'RUN_STATE_RUNNING') {
          throw new Error(
            `Antigravity Desktop conversation ${sid} is currently RUN_STATE_RUNNING. Wait for RUN_STATE_IDLE or stop it in Antigravity UI before sending a follow-up turn.`,
          );
        }
        dispatched = launchHeadedResume({ session_id: sid, prompt: cleanPrompt, cwd, model: cleanModel });
      } else {
        const projectId = cwd ? resolveProjectIdForCwd(cwd, appDataDir) : null;
        const firstLine = cleanPrompt.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || 'Task';
        const created = await rpcImpl(server, 'CreateConversation', {
          title: title ? String(title).replace(/[\r\n\x00]/g, ' ').trim().slice(0, 120) : `[Mesh] ${firstLine.slice(0, 60)}`,
          tags: ['agent-mesh'],
          prompt: [{ text: cleanPrompt }],
          ...(projectId ? { projectId } : {}),
          ...(cleanModel ? { model: cleanModel } : {}),
        });
        const conv = created?.conversation || created;
        if (!conv?.id) throw new Error('Antigravity CreateConversation returned no conversation ID.');
        dispatched = {
          target: 'agy',
          session_id: conv.id,
          mode: 'desktop_create',
          state: conv.state?.runState || 'RUN_STATE_RUNNING',
          project_id: conv.metadata?.projectId || projectId || null,
        };
      }

      const waitSec = clampInt(wait_sec, 0, 0, maxWaitSec);
      if (waitSec > 0 && dispatched.session_id) {
        return await this.wait({ session_id: dispatched.session_id, timeout_sec: waitSec });
      }
      return dispatched;
    },

    async steer({ session_id, prompt } = {}) {
      if (disposed) throw new Error('Antigravity adapter is shutting down.');
      const sid = assertValidSessionId(session_id);
      const cleanPrompt = assertValidPrompt(prompt);
      const server = requireDesktop();
      const cliJob = activeCliJobs.get(sid);
      if (isJobAlive(cliJob)) {
        cliJob.cancelRequested = true;
        const exited = await terminateChildAndWait(cliJob, cancelTimeoutMs);
        if (!exited) {
          throw new Error(`Previous agy resume process (pid=${cliJob.pid}) did not exit within ${cancelTimeoutMs}ms; refusing concurrent resume.`);
        }
        const resumed = launchHeadedResume({ session_id: sid, prompt: cleanPrompt });
        return { ...resumed, mode: 'cli_cancel_and_resume', ok: true };
      }

      const res = await rpcImpl(server, 'GetConversation', { conversationId: sid });
      const runState = res?.conversation?.state?.runState;
      if (runState === 'RUN_STATE_RUNNING') {
        return {
          target: 'agy',
          session_id: sid,
          ok: false,
          mode: 'desktop_running_no_midturn_steer',
          state: runState,
          note: 'Antigravity Desktop ConversationService does not expose a mid-turn steer or remote cancel RPC for UI-running turns. Wait for RUN_STATE_IDLE via agent_wait or click Stop in Antigravity.app, then call agent_send.',
        };
      }

      const resumed = launchHeadedResume({ session_id: sid, prompt: cleanPrompt });
      return { ...resumed, mode: 'headed_cli_resume_idle', ok: true };
    },

    async interrupt({ session_id } = {}) {
      const sid = assertValidSessionId(session_id);
      const cliJob = activeCliJobs.get(sid);
      if (isJobAlive(cliJob)) {
        cliJob.cancelRequested = true;
        terminateChild(cliJob.child);
        return { target: 'agy', session_id: sid, interrupted: true, mode: 'cli_sigterm', pid: cliJob.pid };
      }
      const server = requireDesktop();
      const res = await rpcImpl(server, 'GetConversation', { conversationId: sid });
      const runState = res?.conversation?.state?.runState || 'UNKNOWN';
      return {
        target: 'agy',
        session_id: sid,
        interrupted: false,
        state: runState,
        note:
          runState === 'RUN_STATE_RUNNING'
            ? 'Conversation is running inside Antigravity Desktop UI (no external cancel RPC); click Stop in Antigravity.app.'
            : 'Conversation is already idle.',
      };
    },

    async wait({ session_id, timeout_sec = defaultWaitSec } = {}) {
      const sid = assertValidSessionId(session_id);
      const sec = clampInt(timeout_sec, defaultWaitSec, 5, maxWaitSec);
      const deadline = Date.now() + sec * 1000;
      const server = requireDesktop();
      while (true) {
        if (disposed) {
          return { target: 'agy', session_id: sid, state: 'cancelled', note: 'Antigravity adapter disposed.' };
        }
        const cliJob = activeCliJobs.get(sid);
        const res = await rpcImpl(server, 'GetConversation', { conversationId: sid });
        const runState = res?.conversation?.state?.runState || 'UNKNOWN';
        const cliRunning = isJobAlive(cliJob);

        if (!cliRunning && runState !== 'RUN_STATE_RUNNING') {
          const snapshot = await this.read({ session_id: sid, last_n: 4, include_git_stat: false, max_chars: 6000 });
          const state =
            cliJob?.status === 'cancelled'
              ? 'cancelled'
              : cliJob?.status === 'failed'
                ? 'failed'
                : 'completed';
          return { ...snapshot, state };
        }
        if (Date.now() >= deadline) {
          const snapshot = await this.read({ session_id: sid, last_n: 4, include_git_stat: false, max_chars: 6000 });
          return { ...snapshot, state: 'running_timeout' };
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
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
