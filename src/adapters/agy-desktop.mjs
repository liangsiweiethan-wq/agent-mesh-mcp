import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  assertValidOptionalToken,
  assertValidPrompt,
  assertValidSessionId,
  clampInt,
} from '../guards.mjs';
import {
  callConversationService,
  discoverAntigravityCliDaemons,
  discoverAntigravityDesktop,
  isTimeoutRpcError,
} from './agy-client.mjs';
import { listDualSourceSessions } from './agy-list.mjs';
import { isJobAlive, pruneStaleExitedJob, spawnAgyResumeJob, terminateChild, terminateChildAndWait } from './agy-process.mjs';
import { assertSafeToWrite, buildReadSnapshot, resolveAgySession } from './agy-resolver.mjs';
import { lookupConversationWorkspace, readRecentTranscriptSteps, resolveProjectIdForCwd } from './agy-store.mjs';

export { callConversationService, discoverAntigravityCliDaemons, discoverAntigravityDesktop };

export function createAgyDesktopAdapter({
  appDataDir,
  cliDataDir,
  agyBin = 'agy',
  defaultWaitSec = 45,
  maxWaitSec = 120,
  rpcTimeoutMs = 10000,
  cancelTimeoutMs = 3000,
  pollIntervalMs = 1500,
  scrubOpts = {},
  discoverImpl = discoverAntigravityDesktop,
  discoverCliImpl = discoverAntigravityCliDaemons,
  rpcImpl = callConversationService,
  spawnImpl = spawn,
} = {}) {
  const desktopDir = appDataDir === undefined ? path.join(os.homedir(), '.gemini', 'antigravity') : appDataDir;
  const cliDir =
    cliDataDir !== undefined
      ? cliDataDir || ''
      : appDataDir === undefined &&
          discoverImpl === discoverAntigravityDesktop &&
          discoverCliImpl === discoverAntigravityCliDaemons
        ? path.join(os.homedir(), '.gemini', 'antigravity-cli')
        : '';

  const activeCliJobs = new Map();
  const interruptGenerations = new Map();
  let disposed = false;

  const getDesktopServer = () => discoverImpl({ appDataDir: desktopDir });
  const getCliServers = () => (cliDir ? discoverCliImpl({ cliDataDir: cliDir }) || [] : []);
  const getInterruptGen = (sid) => interruptGenerations.get(sid) || 0;
  const bumpInterruptGen = (sid) => {
    const next = getInterruptGen(sid) + 1;
    interruptGenerations.set(sid, next);
    return next;
  };

  function requireDesktop() {
    const server = getDesktopServer();
    if (!server) {
      throw new Error('Antigravity.app is not running (headed Desktop required; headless mode is forbidden). Open Antigravity.app first.');
    }
    return server;
  }

  const resolverCtx = { desktopDir, cliDir, getDesktopServer, getCliServers, rpcImpl, activeCliJobs, requireDesktop, scrubOpts, rpcTimeoutMs };
  const snapshot = (sid, resolved, opts) => buildReadSnapshot(sid, resolved, { activeCliJobs, scrubOpts, ...opts });

  async function launchResume({ session_id, prompt, cwd, model, source, expectedGen }) {
    if (disposed) throw new Error('Antigravity adapter is shutting down.');
    if (expectedGen !== undefined && getInterruptGen(session_id) !== expectedGen) {
      throw new Error(`Aborted resume for conversation ${session_id} because it was interrupted.`);
    }
    if (source === 'desktop') requireDesktop();
    const existing = activeCliJobs.get(session_id);
    if (isJobAlive(existing)) {
      throw new Error(
        `An active agy resume job (pid=${existing.pid}) is still running or exiting for conversation ${session_id}. Wait for it to exit before launching a replacement.`,
      );
    }
    // Preserve v0.2.0 Desktop cwd fallback while auto-resolving workspace for CLI sessions.
    const dataDir = source === 'cli' ? cliDir : desktopDir;
    const effectiveCwd = source === 'cli' ? cwd || lookupConversationWorkspace(session_id, cliDir) || undefined : cwd;
    const job = await spawnAgyResumeJob({
      agyBin,
      spawnImpl,
      session_id,
      prompt,
      cwd: effectiveCwd,
      model,
      source,
      onExit: (exitedJob) => {
        exitedJob.exitStepCount = readRecentTranscriptSteps(dataDir, session_id, { lastN: 1, scrubOpts }).step_count;
      },
    });
    if (disposed || (expectedGen !== undefined && getInterruptGen(session_id) !== expectedGen)) {
      job.cancelRequested = true;
      terminateChild(job.child);
      throw new Error(
        disposed
          ? 'Antigravity adapter is shutting down.'
          : `Aborted resume for conversation ${session_id} because it was interrupted.`,
      );
    }
    activeCliJobs.set(session_id, job);
    return {
      target: 'agy',
      source,
      session_id,
      mode: source === 'cli' ? 'cli_resume' : 'headed_cli_resume',
      pid: job.pid,
      state: 'running',
    };
  }

  return {
    name: 'agy',

    dispose() {
      disposed = true;
      const alive = [];
      for (const job of activeCliJobs.values()) {
        if (isJobAlive(job)) alive.push(job);
      }
      activeCliJobs.clear();
      if (alive.length === 0) return Promise.resolve();
      return Promise.allSettled(alive.map((job) => terminateChildAndWait(job, cancelTimeoutMs))).then(() => undefined);
    },

    async list({ cwd, limit = 15, include_archived = false } = {}) {
      const maxItems = clampInt(limit, 15, 1, 50);
      return await listDualSourceSessions({ cwd, maxItems, includeArchived: include_archived }, resolverCtx);
    },

    async read({ session_id, last_n = 8, include_git_stat = true, max_chars = 8000 } = {}) {
      const sid = assertValidSessionId(session_id);
      const n = clampInt(last_n, 8, 1, 30);
      const cap = clampInt(max_chars, 8000, 500, 20000);
      const resolved = await resolveAgySession(sid, resolverCtx, { timeoutMs: rpcTimeoutMs });
      return await snapshot(sid, resolved, { lastN: n, maxChars: cap, includeGitStat: include_git_stat });
    },

    async send({ prompt, session_id, cwd, title, model, wait_sec = 0 } = {}) {
      if (disposed) throw new Error('Antigravity adapter is shutting down.');
      const cleanPrompt = assertValidPrompt(prompt);
      const cleanModel = assertValidOptionalToken(model, 'model');
      let dispatched;
      if (session_id) {
        const sid = assertValidSessionId(session_id);
        const genBefore = getInterruptGen(sid);
        const resolved = await resolveAgySession(sid, resolverCtx, { timeoutMs: rpcTimeoutMs });
        pruneStaleExitedJob(activeCliJobs, sid, resolved);
        if (resolved.conv?.state?.runState === 'RUN_STATE_RUNNING') {
          const surface = resolved.source === 'cli' ? 'Antigravity CLI' : 'Antigravity Desktop';
          const stopHint = resolved.source === 'cli' ? 'stop it in the terminal' : 'stop it in Antigravity UI';
          throw new Error(
            `${surface} conversation ${sid} is currently RUN_STATE_RUNNING. Wait for RUN_STATE_IDLE or ${stopHint} before sending a follow-up turn.`,
          );
        }
        assertSafeToWrite(sid, resolved);
        dispatched = await launchResume({
          session_id: sid,
          prompt: cleanPrompt,
          cwd,
          model: cleanModel,
          source: resolved.source,
          expectedGen: genBefore,
        });
      } else {
        const server = requireDesktop();
        const projectId = cwd ? resolveProjectIdForCwd(cwd, desktopDir) : null;
        const firstLine = cleanPrompt.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || 'Task';
        const created = await rpcImpl(
          server,
          'CreateConversation',
          {
            title: title ? String(title).replace(/[\r\n\x00]/g, ' ').trim().slice(0, 120) : `[Mesh] ${firstLine.slice(0, 60)}`,
            tags: ['agent-mesh'],
            prompt: [{ text: cleanPrompt }],
            ...(projectId ? { projectId } : {}),
            ...(cleanModel ? { model: cleanModel } : {}),
          },
          { timeoutMs: rpcTimeoutMs },
        );
        const conv = created?.conversation || created;
        if (!conv?.id) throw new Error('Antigravity CreateConversation returned no conversation ID.');
        dispatched = {
          target: 'agy',
          source: 'desktop',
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
      const genBefore = getInterruptGen(sid);
      const cliJob = activeCliJobs.get(sid);
      let replacedJob = false;
      let prevCwd;
      let prevModel;
      if (isJobAlive(cliJob)) {
        const jobSource = cliJob.source || 'desktop';
        prevCwd = cliJob.cwd || undefined;
        prevModel = cliJob.model || undefined;
        if (jobSource === 'desktop') requireDesktop();
        const exited = await terminateChildAndWait(cliJob, cancelTimeoutMs);
        if (!exited) {
          throw new Error(`Previous agy resume process (pid=${cliJob.pid}) did not exit within ${cancelTimeoutMs}ms; refusing concurrent resume.`);
        }
        if (disposed || getInterruptGen(sid) !== genBefore) {
          throw new Error(`Steer aborted because conversation ${sid} was interrupted while stopping the previous process.`);
        }
        replacedJob = true;
      }

      const resolved = await resolveAgySession(sid, resolverCtx, { timeoutMs: rpcTimeoutMs });
      if (disposed || getInterruptGen(sid) !== genBefore) {
        throw new Error(`Steer aborted because conversation ${sid} was interrupted.`);
      }
      pruneStaleExitedJob(activeCliJobs, sid, resolved);
      const runState = resolved.conv?.state?.runState;
      if (runState === 'RUN_STATE_RUNNING') {
        const isCli = resolved.source === 'cli';
        return {
          target: 'agy',
          source: resolved.source,
          session_id: sid,
          ok: false,
          mode: isCli ? 'cli_running_no_midturn_steer' : 'desktop_running_no_midturn_steer',
          state: runState,
          note: isCli
            ? 'Antigravity CLI interactive session does not expose a mid-turn steer or remote cancel RPC. Wait for RUN_STATE_IDLE via agent_wait or interrupt it in the terminal, then call agent_send.'
            : 'Antigravity Desktop ConversationService does not expose a mid-turn steer or remote cancel RPC for UI-running turns. Wait for RUN_STATE_IDLE via agent_wait or click Stop in Antigravity.app, then call agent_send.',
        };
      }

      assertSafeToWrite(sid, resolved);
      const resumed = await launchResume({
        session_id: sid,
        prompt: cleanPrompt,
        cwd: prevCwd,
        model: prevModel,
        source: resolved.source,
        expectedGen: genBefore,
      });
      return {
        ...resumed,
        mode: replacedJob ? 'cli_cancel_and_resume' : resolved.source === 'cli' ? 'cli_resume_idle' : 'headed_cli_resume_idle',
        ok: true,
      };
    },

    async interrupt({ session_id } = {}) {
      const sid = assertValidSessionId(session_id);
      bumpInterruptGen(sid);
      const cliJob = activeCliJobs.get(sid);
      if (isJobAlive(cliJob)) {
        const term = terminateChild(cliJob.child);
        if (term.error) {
          throw new Error(`Failed to interrupt agy resume process (pid=${cliJob.pid}): ${term.error.message}`);
        }
        if (term.alreadyExited) {
          cliJob.exited = true;
          return {
            target: 'agy',
            source: cliJob.source || 'desktop',
            session_id: sid,
            interrupted: false,
            state: cliJob.status,
            note: 'Managed agy resume process had already exited.',
          };
        }
        cliJob.cancelRequested = true;
        return { target: 'agy', source: cliJob.source || 'desktop', session_id: sid, interrupted: true, mode: 'cli_sigterm', pid: cliJob.pid };
      }
      const resolved = await resolveAgySession(sid, resolverCtx, { timeoutMs: rpcTimeoutMs });
      pruneStaleExitedJob(activeCliJobs, sid, resolved);
      const runState = resolved.conv?.state?.runState || 'UNKNOWN';
      const isCli = resolved.source === 'cli';
      return {
        target: 'agy',
        source: resolved.source,
        session_id: sid,
        interrupted: false,
        state: runState,
        ...(resolved.statusUncertain ? { status_uncertain: true, status_warnings: resolved.statusWarnings } : {}),
        note: resolved.statusUncertain
          ? 'Live Antigravity daemon query failed; cannot verify whether the conversation is running.'
          : runState === 'RUN_STATE_RUNNING'
            ? isCli
              ? 'Conversation is running inside an interactive Antigravity CLI terminal (no external cancel RPC); interrupt it in that terminal.'
              : 'Conversation is running inside Antigravity Desktop UI (no external cancel RPC); click Stop in Antigravity.app.'
            : 'Conversation is already idle.',
      };
    },

    async wait({ session_id, timeout_sec = defaultWaitSec } = {}) {
      const sid = assertValidSessionId(session_id);
      const sec = clampInt(timeout_sec, defaultWaitSec, 5, maxWaitSec);
      const deadline = Date.now() + sec * 1000;
      let lastResolved = null;

      while (true) {
        if (disposed) {
          return { target: 'agy', session_id: sid, state: 'cancelled', note: 'Antigravity adapter disposed.' };
        }
        const remainingMs = deadline - Date.now();
        if (lastResolved && remainingMs <= 0) {
          const snap = await snapshot(sid, lastResolved, { lastN: 4, includeGitStat: false, maxChars: 6000 });
          return { ...snap, state: 'running_timeout' };
        }

        const attemptTimeoutMs = Math.max(50, Math.min(rpcTimeoutMs, remainingMs > 0 ? remainingMs : 50));
        let resolved;
        try {
          resolved = await resolveAgySession(sid, resolverCtx, { timeoutMs: attemptTimeoutMs });
        } catch (err) {
          if (Date.now() >= deadline && isTimeoutRpcError(err)) {
            if (lastResolved) {
              const snap = await snapshot(sid, lastResolved, { lastN: 4, includeGitStat: false, maxChars: 6000 });
              return { ...snap, state: 'running_timeout', status_uncertain: true };
            }
            return { target: 'agy', session_id: sid, state: 'running_timeout', status_uncertain: true, note: err.message };
          }
          throw err;
        }

        lastResolved = resolved;
        const runState = resolved.conv?.state?.runState || 'UNKNOWN';
        const cliJob = pruneStaleExitedJob(activeCliJobs, sid, resolved);
        const cliRunning = isJobAlive(cliJob);

        if (!cliRunning && runState === 'RUN_STATE_IDLE' && !resolved.statusUncertain) {
          const snap = await snapshot(sid, resolved, { lastN: 4, includeGitStat: false, maxChars: 6000 });
          const finalJob = pruneStaleExitedJob(activeCliJobs, sid, resolved, snap.step_count);
          const state = finalJob?.status === 'cancelled' ? 'cancelled' : finalJob?.status === 'failed' ? 'failed' : 'completed';
          if (finalJob && !isJobAlive(finalJob)) activeCliJobs.delete(sid);
          return { ...snap, state };
        }

        const leftAfterPoll = deadline - Date.now();
        if (leftAfterPoll <= 0) {
          const snap = await snapshot(sid, resolved, { lastN: 4, includeGitStat: false, maxChars: 6000 });
          return { ...snap, state: 'running_timeout' };
        }
        await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, leftAfterPoll)));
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
