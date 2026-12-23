import fs from 'node:fs';
import path from 'node:path';
import {
  assertValidOptionalToken,
  assertValidPrompt,
  assertValidSessionId,
  clampInt,
  getGitDiffStat,
  scrubText,
} from '../guards.mjs';
import { extractTurnsSummary, fetchRecentTurns, withCodexRpcSession } from './codex-rpc.mjs';

export { withCodexRpcSession };

const BUNDLED_CODEX_BIN = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

const WRITER_CONFLICT_RE = /already has an active writer|thread-store conflict/i;

function enrichCodexWriterConflictError(err, { sessionId, endpoint }) {
  const msg = String(err?.message || err || '');
  if (!WRITER_CONFLICT_RE.test(msg)) return err;
  const wrapped = new Error(
    `Codex thread ${sessionId || '(unknown)'} is locked by another local Codex app-server (${msg}). ` +
      `Codex Desktop is likely running detached from ${endpoint} (e.g. after an auto-update or Dock launch without CODEX_APP_SERVER_WS_URL). ` +
      `Run "codex-desktop-shared --restart-all" (or relaunch via your shared launcher) so Codex Desktop re-attaches, then retry.`,
  );
  if (err?.rpcCode !== undefined) wrapped.rpcCode = err.rpcCode;
  return wrapped;
}

export function resolveCodexBin(explicitBin) {
  if (explicitBin && fs.existsSync(explicitBin)) return explicitBin;
  if (fs.existsSync(BUNDLED_CODEX_BIN)) return BUNDLED_CODEX_BIN;
  return explicitBin || 'codex';
}

export function createCodexDaemonAdapter({
  codexBin = '',
  wsUrl = 'ws://127.0.0.1:4591',
  sockPath = '',
  defaultWaitSec = 45,
  maxWaitSec = 120,
  rpcTimeoutMs = 20000,
  pollIntervalMs = 1500,
  rpcSessionImpl = withCodexRpcSession,
} = {}) {
  const resolvedBin = resolveCodexBin(codexBin);
  const rpc = (fn, timeoutMs = rpcTimeoutMs) =>
    rpcSessionImpl({ codexBin: resolvedBin, wsUrl, sockPath, timeoutMs }, fn);

  return {
    name: 'codex',

    async list({ cwd, limit = 15, include_archived = false } = {}) {
      const maxItems = clampInt(limit, 15, 1, 50);
      return await rpc(async ({ request }) => {
        const res = await request('thread/list', {
          limit: maxItems,
          archived: Boolean(include_archived),
          sortKey: 'updated_at',
          ...(cwd && typeof cwd === 'string' ? { cwd: path.resolve(cwd) } : {}),
        });
        const rows = Array.isArray(res?.data) ? res.data : [];
        const sessions = rows.map((th) => ({
          id: th.id,
          title: th.name || scrubText(th.preview || '(untitled)', { maxChars: 120 }),
          status: th.status?.type || 'unknown',
          active_flags: th.status?.activeFlags || [],
          cwd: th.cwd || null,
          model: th.model || null,
          effort: th.reasoningEffort || null,
          updated_at: th.updatedAt ? new Date(th.updatedAt * 1000).toISOString() : null,
        }));
        return { target: 'codex', endpoint: wsUrl || sockPath, count: sessions.length, sessions };
      });
    },

    async read({ session_id, last_n = 8, include_git_stat = true, max_chars = 8000 } = {}) {
      const sid = assertValidSessionId(session_id);
      const n = clampInt(last_n, 8, 1, 30);
      const cap = clampInt(max_chars, 8000, 500, 20000);
      const { meta, turns } = await rpc(async ({ request }) => {
        const readRes = await request('thread/read', { threadId: sid, includeTurns: false });
        const threadMeta = readRes?.thread || readRes;
        const recentTurns = await fetchRecentTurns(request, sid, { limit: n, itemsView: 'summary' });
        return { meta: threadMeta, turns: recentTurns };
      });
      const turnsInfo = extractTurnsSummary({ turns }, n, cap);
      const gitStat = include_git_stat && meta?.cwd ? await getGitDiffStat(meta.cwd) : null;
      return {
        target: 'codex',
        session_id: meta?.id || sid,
        title: meta?.name || scrubText(meta?.preview || '', { maxChars: 120 }),
        status: meta?.status?.type || 'unknown',
        active_flags: meta?.status?.activeFlags || [],
        cwd: meta?.cwd || null,
        model: meta?.model || null,
        effort: meta?.reasoningEffort || null,
        ...turnsInfo,
        ...(gitStat ? { git_stat: gitStat } : {}),
      };
    },

    async send({ prompt, session_id, cwd, model, effort, wait_sec = 0 } = {}) {
      const cleanPrompt = assertValidPrompt(prompt);
      const sid = session_id ? assertValidSessionId(session_id) : undefined;
      const cleanModel = assertValidOptionalToken(model, 'model');
      const cleanEffort = assertValidOptionalToken(effort, 'effort');

      let dispatch;
      try {
        dispatch = await rpc(async ({ request }) => {
          let threadId = sid;
          if (!threadId) {
            const started = await request('thread/start', {
              ...(cwd && typeof cwd === 'string' ? { cwd: path.resolve(cwd) } : {}),
              ...(cleanModel ? { model: cleanModel } : {}),
            });
            threadId = started?.thread?.id || started?.threadId;
            if (!threadId) throw new Error('Codex thread/start returned no thread id.');
          } else {
            const current = await request('thread/read', { threadId, includeTurns: false });
            if (current?.thread?.status?.type === 'notLoaded') {
              await request('thread/resume', { threadId });
            }
          }
          const turnRes = await request('turn/start', {
            threadId,
            input: [{ type: 'text', text: cleanPrompt }],
            ...(cwd && typeof cwd === 'string' ? { cwd: path.resolve(cwd) } : {}),
            ...(cleanModel ? { model: cleanModel } : {}),
            ...(cleanEffort ? { effort: cleanEffort } : {}),
          });
          return {
            target: 'codex',
            session_id: threadId,
            turn_id: turnRes?.turn?.id || null,
            state: turnRes?.turn?.status || 'inProgress',
          };
        });
      } catch (err) {
        throw enrichCodexWriterConflictError(err, { sessionId: sid, endpoint: wsUrl || sockPath });
      }

      const waitSec = clampInt(wait_sec, 0, 0, maxWaitSec);
      if (waitSec > 0 && dispatch.session_id) {
        return await this.wait({
          session_id: dispatch.session_id,
          timeout_sec: waitSec,
          ...(dispatch.turn_id ? { expected_turn_id: dispatch.turn_id } : {}),
        });
      }
      return dispatch;
    },

    async steer({ session_id, prompt, turn_id } = {}) {
      const sid = assertValidSessionId(session_id);
      const cleanPrompt = assertValidPrompt(prompt);
      const explicitTurnId = assertValidOptionalToken(turn_id, 'turn_id');

      try {
        return await rpc(async ({ request }) => {
          const readRes = await request('thread/read', { threadId: sid, includeTurns: false });
          const thread = readRes?.thread || readRes;
          if (thread?.status?.type === 'notLoaded') {
            await request('thread/resume', { threadId: sid });
          }
          let activeId = explicitTurnId || null;
          if (!activeId) {
            const recent = await fetchRecentTurns(request, sid, { limit: 3, itemsView: 'notLoaded' });
            const active = [...recent].reverse().find((t) => t?.status === 'inProgress');
            activeId = active?.id || null;
          }

          if (activeId) {
            const steerRes = await request('turn/steer', {
              threadId: sid,
              expectedTurnId: activeId,
              input: [{ type: 'text', text: cleanPrompt }],
            });
            return {
              target: 'codex',
              session_id: sid,
              turn_id: steerRes?.turnId || activeId,
              mode: 'turn_steer',
              ok: true,
            };
          }

          if (thread?.status?.type === 'active') {
            throw new Error(
              `Codex thread ${sid} is active, but no inProgress turn_id was found in recent turns; refusing to start a concurrent turn.`,
            );
          }

          const startRes = await request('turn/start', {
            threadId: sid,
            input: [{ type: 'text', text: cleanPrompt }],
          });
          return {
            target: 'codex',
            session_id: sid,
            turn_id: startRes?.turn?.id || null,
            mode: 'turn_start_idle',
            ok: true,
          };
        });
      } catch (err) {
        throw enrichCodexWriterConflictError(err, { sessionId: sid, endpoint: wsUrl || sockPath });
      }
    },

    async interrupt({ session_id, turn_id } = {}) {
      const sid = assertValidSessionId(session_id);
      const explicitTurnId = assertValidOptionalToken(turn_id, 'turn_id');

      return await rpc(async ({ request }) => {
        let targetTurnId = explicitTurnId || null;
        if (!targetTurnId) {
          const recent = await fetchRecentTurns(request, sid, { limit: 3, itemsView: 'notLoaded' });
          const active = [...recent].reverse().find((t) => t?.status === 'inProgress');
          targetTurnId = active?.id || null;
        }
        if (!targetTurnId) {
          return { target: 'codex', session_id: sid, interrupted: false, note: 'No active inProgress turn found.' };
        }
        await request('turn/interrupt', { threadId: sid, turnId: targetTurnId });
        return { target: 'codex', session_id: sid, turn_id: targetTurnId, interrupted: true };
      });
    },

    async wait({ session_id, timeout_sec = defaultWaitSec, expected_turn_id } = {}) {
      const sid = assertValidSessionId(session_id);
      const expectedTurnId = assertValidOptionalToken(expected_turn_id, 'expected_turn_id');
      const sec = clampInt(timeout_sec, defaultWaitSec, 5, maxWaitSec);
      const deadline = Date.now() + sec * 1000;
      let latest = null;
      while (true) {
        latest = await this.read({ session_id: sid, last_n: 10, include_git_stat: false, max_chars: 10000 });
        const turns = Array.isArray(latest.recent_turns) ? latest.recent_turns : [];
        const waitingInput =
          Array.isArray(latest.active_flags) &&
          (latest.active_flags.includes('waitingOnApproval') || latest.active_flags.includes('waitingOnUserInput'));

        if (expectedTurnId) {
          const matchedTurn = turns.find((t) => t?.id === expectedTurnId);
          if (matchedTurn && matchedTurn.status !== 'inProgress') {
            return { ...latest, state: matchedTurn.status || latest.status };
          }
          if (waitingInput && (!latest.active_turn_id || latest.active_turn_id === expectedTurnId)) {
            return { ...latest, state: 'awaiting_input' };
          }
        } else {
          const lastTurn = turns[turns.length - 1];
          if (waitingInput || !latest.active_turn_id || (lastTurn && lastTurn.status !== 'inProgress')) {
            return {
              ...latest,
              state: waitingInput ? 'awaiting_input' : lastTurn?.status || latest.status,
            };
          }
        }
        if (Date.now() >= deadline) {
          return { ...latest, state: 'running_timeout' };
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
            ? reason || 'Denied. Please stop and revise the plan.'
            : Array.isArray(answers) && answers.length
              ? answers.join('\n')
              : reason;
      if (!text) throw new Error('answer requires answers or reason.');
      const res = await this.steer({ session_id: sid, prompt: text });
      return {
        ...res,
        action,
        note: 'Delivered via Codex turn steer/start (native Desktop modal approval prompts still require a UI click when blocked).',
      };
    },
  };
}
