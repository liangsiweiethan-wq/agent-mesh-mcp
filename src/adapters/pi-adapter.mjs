import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  assertValidOptionalToken,
  assertValidProfileName,
  assertValidPrompt,
  assertValidSessionId,
  clampInt,
  getGitDiffStat,
} from '../guards.mjs';
import { createPiRpcPool } from './pi-pool.mjs';
import { findPiSession, listPiSessions, readPiSession, resolvePiProfiles, selectPiProfiles } from './pi-store.mjs';

export function createPiAdapter({
  piBin = 'pi',
  agentDir = path.join(os.homedir(), '.pi', 'agent'),
  piProfiles = {},
  defaultWaitSec = 45,
  maxWaitSec = 120,
  rpcTimeoutMs = 20000,
  cancelTimeoutMs = 3000,
  rpcIdleTtlMs = 300000,
  maxRpcClients = 8,
  scrubOpts = {},
  spawnImpl = spawn,
} = {}) {
  const profilesMap = resolvePiProfiles({ piBin, piAgentDir: agentDir, piProfiles });
  const pool = createPiRpcPool({ rpcTimeoutMs, cancelTimeoutMs, rpcIdleTtlMs, maxRpcClients, scrubOpts, spawnImpl });

  return {
    name: 'pi',

    dispose() {
      return pool.dispose();
    },

    async list({ profile, cwd, limit = 15 } = {}) {
      const profileFilter = assertValidProfileName(profile, 'profile');
      const maxItems = clampInt(limit, 15, 1, 50);
      const res = listPiSessions({ profilesMap, profileFilter, cwd, limit: maxItems });
      return {
        ...res,
        sessions: res.sessions.map((s) => {
          const c = pool.getLiveClient(s.id, s.profile);
          return c?.isStreaming() ? { ...s, status: 'running' } : s;
        }),
      };
    },

    async read({ profile, session_id, last_n = 8, include_git_stat = true, max_chars = 8000 } = {}) {
      const profileFilter = assertValidProfileName(profile, 'profile');
      const sid = assertValidSessionId(session_id);
      const n = clampInt(last_n, 8, 1, 30);
      const cap = clampInt(max_chars, 8000, 500, 20000);
      const live = pool.getLiveClient(sid, profileFilter, { touch: true });
      const tomb = !live ? pool.getTombstone(sid, profileFilter) : null;
      const found = findPiSession({ profilesMap, profileFilter: profileFilter || live?.profile?.name || tomb?.profile, session_id: sid });
      if (!found && !live && !tomb) {
        throw new Error(`Pi session not found: ${sid}`);
      }
      const snap = found
        ? readPiSession({
            filePath: found.filePath,
            sessionsRoot: found.sessionsRoot,
            header: found.header,
            lastN: n,
            maxChars: cap,
            scrubOpts,
          })
        : { messages: [], transcript: '', cwd: live?.cwd || null, sessionName: null, truncated: false };
      const effectiveCwd = snap.cwd || live?.cwd || null;
      const gitStat = include_git_stat && effectiveCwd ? await getGitDiffStat(effectiveCwd, { maxChars: 1500, ...scrubOpts }) : null;
      const lastText = live?.getLastText() || tomb?.lastText || '';
      const state = live?.isStreaming() ? 'running' : live?.getLastAborted() ? 'cancelled' : tomb ? 'failed' : 'idle';
      return {
        target: 'pi',
        profile: found?.profile?.name || live?.profile?.name || tomb?.profile || 'default',
        session_id: sid,
        state,
        ...(snap.sessionName ? { title: snap.sessionName } : {}),
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(live ? { pid: live.getPid(), mode: 'rpc' } : {}),
        ...(tomb ? { exit_code: tomb.exitCode, ...(tomb.signal ? { signal: tomb.signal } : {}), ...(tomb.stderr ? { stderr_tail: tomb.stderr } : {}) } : {}),
        transcript: snap.transcript || lastText,
        ...(lastText && snap.transcript ? { last_assistant_text: lastText } : {}),
        ...(gitStat ? { git_stat: gitStat } : {}),
      };
    },

    async send({ profile, prompt, session_id, cwd, model, effort, wait_sec = 0 } = {}) {
      if (pool.isDisposed()) throw new Error('Pi adapter is shutting down.');
      const profileFilter = assertValidProfileName(profile, 'profile');
      const cleanPrompt = assertValidPrompt(prompt);
      const cleanModel = assertValidOptionalToken(model, 'model');
      const cleanEffort = assertValidOptionalToken(effort, 'effort');
      const sid = session_id ? assertValidSessionId(session_id) : null;

      let client;
      let resolvedId;
      let resolvedProfileName;
      let disposition;

      if (sid) {
        const genBefore = pool.getInterruptGen(sid);
        const live = pool.getLiveClient(sid, profileFilter, { touch: true });
        if (live) {
          if (profileFilter && live.profile.name !== profileFilter) {
            throw new Error(`Pi session ${sid} is active under profile "${live.profile.name}", not "${profileFilter}".`);
          }
          pool.clearTombstone(live.profile.name, sid);
          client = live;
          resolvedId = sid;
          resolvedProfileName = live.profile.name;
          const behavior = client.isStreaming() ? 'followUp' : null;
          const resp = await client.prompt(cleanPrompt, behavior);
          disposition = resp?.disposition || (behavior ? 'queued' : 'started');
        } else {
          const found = findPiSession({ profilesMap, profileFilter, session_id: sid });
          if (!found) throw new Error(`Pi session not found: ${sid}`);
          pool.clearTombstone(found.profile.name, sid);
          let ensured;
          try {
            ensured = await pool.ensureRpcClient({
              profile: found.profile,
              sessionFile: found.filePath,
              cwd: cwd || found.header.cwd,
              model: cleanModel,
              effort: cleanEffort,
              trackSid: sid,
            });
          } catch (err) {
            if (pool.getInterruptGen(sid) !== genBefore) {
              throw new Error(`Aborted launch for pi session ${sid} because it was interrupted.`);
            }
            throw err;
          }
          if (pool.isDisposed() || pool.getInterruptGen(sid) !== genBefore) {
            await pool.removeAndDispose(found.profile.name, ensured.sessionId, ensured.client);
            throw new Error(`Aborted launch for pi session ${sid} because it was interrupted.`);
          }
          client = ensured.client;
          resolvedId = ensured.sessionId;
          resolvedProfileName = found.profile.name;
          const resp = await client.prompt(cleanPrompt);
          disposition = resp?.disposition || 'started';
        }
      } else {
        const [selectedProfile] = selectPiProfiles(profilesMap, profileFilter || 'default');
        const ensured = await pool.ensureRpcClient({
          profile: selectedProfile,
          sessionFile: null,
          cwd,
          model: cleanModel,
          effort: cleanEffort,
        });
        client = ensured.client;
        resolvedId = ensured.sessionId;
        resolvedProfileName = selectedProfile.name;
        const resp = await client.prompt(cleanPrompt);
        disposition = resp?.disposition || 'started';
      }

      const dispatched = {
        target: 'pi',
        profile: resolvedProfileName,
        session_id: resolvedId,
        mode: 'rpc',
        pid: client.getPid(),
        disposition,
        state: disposition === 'handled' ? 'idle' : disposition === 'queued' ? 'queued' : 'running',
      };

      const waitSec = clampInt(wait_sec, 0, 0, maxWaitSec);
      if (waitSec > 0 && dispatched.state !== 'idle') {
        return await this.wait({ profile: resolvedProfileName, session_id: resolvedId, timeout_sec: waitSec });
      }
      return dispatched;
    },

    async steer({ profile, session_id, prompt } = {}) {
      if (pool.isDisposed()) throw new Error('Pi adapter is shutting down.');
      const profileFilter = assertValidProfileName(profile, 'profile');
      const sid = assertValidSessionId(session_id);
      const cleanPrompt = assertValidPrompt(prompt);
      const live = pool.getLiveClient(sid, profileFilter, { touch: true });
      if (live && live.isStreaming()) {
        const resp = await live.steer(cleanPrompt);
        return {
          target: 'pi',
          profile: live.profile.name,
          session_id: sid,
          ok: true,
          mode: 'rpc_steer',
          disposition: resp?.disposition || 'queued',
        };
      }
      const res = await this.send({ profile: profileFilter || live?.profile?.name, session_id: sid, prompt: cleanPrompt, wait_sec: 0 });
      return { ...res, ok: true, mode: 'rpc_prompt_idle' };
    },

    async interrupt({ profile, session_id } = {}) {
      const profileFilter = assertValidProfileName(profile, 'profile');
      const sid = assertValidSessionId(session_id);
      pool.bumpInterruptGen(sid);
      const abortedStartup = await pool.abortStarting(sid, profileFilter);
      if (abortedStartup) {
        return {
          target: 'pi',
          profile: abortedStartup.profile,
          session_id: sid,
          interrupted: true,
          mode: 'rpc_abort_startup',
          pid: abortedStartup.pid,
        };
      }
      const live = pool.getLiveClient(sid, profileFilter, { touch: true });
      if (!live) {
        const tomb = pool.getTombstone(sid, profileFilter);
        return {
          target: 'pi',
          ...(profileFilter ? { profile: profileFilter } : tomb ? { profile: tomb.profile } : {}),
          session_id: sid,
          interrupted: false,
          state: tomb ? 'failed' : 'idle',
          note: tomb ? 'Pi RPC process already exited with failure.' : 'No active managed Pi RPC session.',
        };
      }
      if (!live.isStreaming()) {
        return { target: 'pi', profile: live.profile.name, session_id: sid, interrupted: false, state: 'idle', note: 'Pi RPC session is already idle.' };
      }
      await live.abort();
      return { target: 'pi', profile: live.profile.name, session_id: sid, interrupted: true, mode: 'rpc_abort', pid: live.getPid() };
    },

    async wait({ profile, session_id, timeout_sec = defaultWaitSec } = {}) {
      const profileFilter = assertValidProfileName(profile, 'profile');
      const sid = assertValidSessionId(session_id);
      const sec = clampInt(timeout_sec, defaultWaitSec, 5, maxWaitSec);
      const live = pool.getLiveClient(sid, profileFilter, { touch: true });
      if (!live) {
        const tomb = pool.getTombstone(sid, profileFilter);
        if (tomb) {
          const snap = await this.read({ profile: tomb.profile, session_id: sid, last_n: 4, include_git_stat: false, max_chars: 6000 }).catch(() => ({
            target: 'pi',
            profile: tomb.profile,
            session_id: sid,
            transcript: '',
          }));
          return {
            ...snap,
            state: 'failed',
            exit_code: tomb.exitCode,
            ...(tomb.signal ? { signal: tomb.signal } : {}),
            ...(tomb.lastText ? { result: tomb.lastText } : {}),
            ...(tomb.stderr ? { note: tomb.stderr } : {}),
          };
        }
        const snap = await this.read({ profile: profileFilter, session_id: sid, last_n: 4, include_git_stat: false, max_chars: 6000 });
        return { ...snap, state: 'idle' };
      }
      const outcome = await live.waitForSettled(sec * 1000);
      pool.touchClient(pool.clientKey(live.profile.name, sid));
      const snap = await this.read({ profile: live.profile.name, session_id: sid, last_n: 4, include_git_stat: false, max_chars: 6000 }).catch(() => ({
        target: 'pi',
        profile: live.profile.name,
        session_id: sid,
        transcript: '',
      }));
      const failedExit = Boolean(outcome.exited && (outcome.error || (outcome.exitCode !== 0 && !outcome.aborted)));
      const state = outcome.timedOut ? 'running_timeout' : outcome.aborted ? 'cancelled' : failedExit ? 'failed' : 'completed';
      return {
        ...snap,
        state,
        ...(outcome.exited ? { exit_code: outcome.exitCode } : {}),
        ...(live.getLastText() ? { result: live.getLastText() } : {}),
        ...(live.getStderr() && outcome.exited ? { note: live.getStderr() } : {}),
      };
    },

    async answer({ profile, session_id, action, answers = [], reason = '' } = {}) {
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
      return await this.send({ profile, session_id: sid, prompt: text, wait_sec: 0 });
    },
  };
}
