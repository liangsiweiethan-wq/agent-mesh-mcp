import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  assertValidOptionalToken,
  assertValidPrompt,
  assertValidSessionId,
  clampInt,
  getGitDiffStat,
  scrubText,
} from '../guards.mjs';

const execFileAsync = promisify(execFile);
const VALID_APPROVE_MODES = new Set(['auto', 'acceptEdits', 'default']);

function parseJsonLoose(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(lines[i]);
      } catch {
        // continue scanning
      }
    }
    return null;
  }
}

function buildChildEnv() {
  const env = { ...process.env };
  delete env.CODEX_SHELL;
  return env;
}

export function createClaudeCcdtAdapter({
  ccdtBin = 'ccdt',
  defaultServer = '',
  defaultWaitSec = 45,
  maxWaitSec = 120,
  rpcTimeoutMs = 20000,
  execFileImpl = execFileAsync,
} = {}) {
  const serverName = defaultServer ? assertValidOptionalToken(defaultServer, 'ccdtServer') : '';

  async function runCcdt(args, { cwd = undefined, timeoutMs = rpcTimeoutMs, allowExitCodes = [0] } = {}) {
    const fullArgs = serverName ? ['--server', serverName, ...args] : [...args];
    const opts = {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: buildChildEnv(),
      ...(cwd && typeof cwd === 'string' && fs.existsSync(cwd) ? { cwd } : {}),
    };
    try {
      const { stdout, stderr } = await execFileImpl(ccdtBin, fullArgs, opts);
      return { code: 0, stdout: String(stdout || ''), stderr: String(stderr || '') };
    } catch (err) {
      const code = typeof err?.code === 'number' ? err.code : 1;
      const stdout = String(err?.stdout || '');
      const stderr = String(err?.stderr || err?.message || '');
      if (allowExitCodes.includes(code)) {
        return { code, stdout, stderr };
      }
      throw new Error(`ccdt ${args[0] || ''} failed (exit ${code}): ${(stderr || stdout).trim().slice(0, 400)}`);
    }
  }

  return {
    name: 'claude',

    async list({ cwd, limit = 15 } = {}) {
      const maxItems = clampInt(limit, 15, 1, 50);
      const res = await runCcdt(['sessions', '--all', '--json'], { timeoutMs: Math.min(rpcTimeoutMs, 15000) });
      const parsed = parseJsonLoose(res.stdout);
      const rawList = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.sessions)
          ? parsed.sessions
          : [];

      const normFilter = cwd && typeof cwd === 'string' ? path.resolve(cwd) : null;
      const sessions = rawList
        .map((s) => ({
          id: s.id || s.session_id || s.sessionId || '',
          title: s.title || s.name || s.preview || '(untitled)',
          status: s.state || s.status || (s.running ? 'running' : 'idle'),
          cwd: s.cwd || s.project || s.project_path || s.projectPath || s.path || null,
          updated_at: s.updated_at || s.updatedAt || s.last_active_at || null,
        }))
        .filter((s) => s.id)
        .filter((s) => {
          if (!normFilter) return true;
          if (!s.cwd) return false;
          const resolved = path.resolve(s.cwd);
          return resolved === normFilter || resolved.startsWith(`${normFilter}${path.sep}`);
        })
        .slice(0, maxItems);

      return {
        target: 'claude',
        ...(serverName ? { server: serverName } : {}),
        count: sessions.length,
        sessions,
      };
    },

    async read({ session_id, last_n = 8, include_git_stat = true, max_chars = 8000 } = {}) {
      const sid = assertValidSessionId(session_id);
      const n = clampInt(last_n, 8, 1, 30);
      const cap = clampInt(max_chars, 8000, 500, 20000);
      const [statusRes, logsRes] = await Promise.all([
        runCcdt(['status', '--json', '--', sid], { timeoutMs: Math.min(rpcTimeoutMs, 15000), allowExitCodes: [0, 2] }),
        runCcdt(['logs', '--last', String(n), '--json', '--', sid], { timeoutMs: Math.min(rpcTimeoutMs, 15000), allowExitCodes: [0, 2] }),
      ]);
      const statusObj = parseJsonLoose(statusRes.stdout) || { raw: statusRes.stdout.trim() };
      const logsObj = parseJsonLoose(logsRes.stdout) || { raw: logsRes.stdout.trim() };
      const sessionCwd = statusObj?.cwd || statusObj?.project || statusObj?.project_path || statusObj?.projectPath || null;
      const gitStat = include_git_stat && sessionCwd ? await getGitDiffStat(sessionCwd) : null;

      return {
        target: 'claude',
        ...(serverName ? { server: serverName } : {}),
        session_id: sid,
        status: statusObj,
        logs: scrubText(typeof logsObj === 'string' ? logsObj : JSON.stringify(logsObj), { maxChars: cap }),
        ...(gitStat ? { git_stat: gitStat } : {}),
      };
    },

    async send({ prompt, session_id, cwd, title, model, effort, wait_sec = 0 } = {}) {
      const cleanPrompt = assertValidPrompt(prompt);
      const sid = session_id ? assertValidSessionId(session_id) : undefined;
      const cleanModel = assertValidOptionalToken(model, 'model');
      const cleanEffort = assertValidOptionalToken(effort, 'effort');

      const args = ['-p', '--bg', '--output-format', 'json'];
      if (sid) args.push('--session', sid);
      if (title && !sid) {
        const cleanTitle = String(title).replace(/[\r\n\x00]/g, ' ').trim().slice(0, 120);
        if (cleanTitle) args.push(`--title=${cleanTitle}`);
      }
      if (cleanModel) args.push('--model', cleanModel);
      if (cleanEffort) args.push('--effort', cleanEffort);
      args.push('--', cleanPrompt);

      const res = await runCcdt(args, { cwd, timeoutMs: Math.max(rpcTimeoutMs, 30000), allowExitCodes: [0, 2] });
      const parsed = parseJsonLoose(res.stdout) || {};
      const resolvedId = parsed.session_id || parsed.id || sid || res.stdout.trim();
      const base = {
        target: 'claude',
        ...(serverName ? { server: serverName } : {}),
        session_id: resolvedId,
        state: parsed.state || (res.code === 2 ? 'awaiting_approval' : 'running'),
        ...(parsed.approval ? { approval: parsed.approval } : {}),
        ...(parsed.result ? { result: scrubText(parsed.result, { maxChars: 6000 }) } : {}),
      };

      const waitSec = clampInt(wait_sec, 0, 0, maxWaitSec);
      if (waitSec > 0 && resolvedId && base.state === 'running') {
        return await this.wait({ session_id: resolvedId, timeout_sec: waitSec });
      }
      return base;
    },

    async steer({ session_id, prompt } = {}) {
      const sid = assertValidSessionId(session_id);
      const cleanPrompt = assertValidPrompt(prompt);
      const res = await runCcdt(['tell', '--json', '--', sid, cleanPrompt], { timeoutMs: rpcTimeoutMs, allowExitCodes: [0, 2] });
      return {
        target: 'claude',
        ...(serverName ? { server: serverName } : {}),
        session_id: sid,
        mode: 'ccdt_tell',
        ok: true,
        output: scrubText(res.stdout.trim() || res.stderr.trim(), { maxChars: 2000 }),
      };
    },

    async interrupt({ session_id } = {}) {
      const sid = assertValidSessionId(session_id);
      const res = await runCcdt(['stop', '--json', '--', sid], { timeoutMs: Math.min(rpcTimeoutMs, 15000), allowExitCodes: [0, 4] });
      const parsed = parseJsonLoose(res.stdout);
      const stopped = Boolean(parsed?.stopped);
      return {
        target: 'claude',
        ...(serverName ? { server: serverName } : {}),
        session_id: parsed?.session_id || sid,
        interrupted: stopped,
        ...(!stopped ? { note: scrubText(res.stderr.trim() || 'Session was not running.', { maxChars: 1000 }) } : {}),
        output: scrubText(res.stdout.trim() || res.stderr.trim(), { maxChars: 1000 }),
      };
    },

    async wait({ session_id, timeout_sec = defaultWaitSec } = {}) {
      const sid = assertValidSessionId(session_id);
      const sec = clampInt(timeout_sec, defaultWaitSec, 5, maxWaitSec);
      const res = await runCcdt(['wait', '--timeout', String(sec), '--output-format', 'json', '--', sid], {
        timeoutMs: (sec + 15) * 1000,
        allowExitCodes: [0, 2, 4, 6],
      });
      const parsed = parseJsonLoose(res.stdout) || {};
      const stateMap = { 0: 'completed', 2: 'awaiting_input', 4: 'stopped', 6: 'running_timeout' };
      return {
        target: 'claude',
        ...(serverName ? { server: serverName } : {}),
        session_id: parsed.session_id || sid,
        exit_code: res.code,
        state: parsed.state || stateMap[res.code] || 'unknown',
        ...(parsed.approval ? { approval: parsed.approval } : {}),
        ...(parsed.queued ? { queued: parsed.queued } : {}),
        ...(parsed.result ? { result: scrubText(parsed.result, { maxChars: 8000 }) } : {}),
        ...(res.stderr.trim() && !parsed.result ? { note: scrubText(res.stderr.trim(), { maxChars: 1000 }) } : {}),
      };
    },

    async answer({ session_id, action, answers = [], reason = '', mode } = {}) {
      const sid = assertValidSessionId(session_id);
      let args;
      if (action === 'approve') {
        args = ['approve', '--bg'];
        if (mode !== undefined) {
          if (!VALID_APPROVE_MODES.has(mode)) {
            throw new Error(`Invalid approve mode "${mode}". Expected one of: auto, acceptEdits, default.`);
          }
          args.push('--mode', mode);
        }
        args.push('--', sid);
      } else if (action === 'deny') {
        args = ['deny', '--bg', '--', sid];
        if (reason) args.push(assertValidPrompt(reason, 'reason'));
      } else if (action === 'answer') {
        const list = Array.isArray(answers) && answers.length > 0 ? answers : reason ? [reason] : [];
        if (list.length === 0) {
          throw new Error('action="answer" requires non-empty "answers" array or "reason".');
        }
        args = ['answer', '--bg', '--', sid, ...list.map((item, idx) => assertValidPrompt(item, `answers[${idx}]`))];
      } else {
        throw new Error(`Unsupported action "${action}".`);
      }

      const res = await runCcdt(args, { timeoutMs: rpcTimeoutMs, allowExitCodes: [0, 2] });
      return {
        target: 'claude',
        ...(serverName ? { server: serverName } : {}),
        session_id: sid,
        action,
        ok: true,
        output: scrubText(res.stdout.trim() || res.stderr.trim(), { maxChars: 2000 }),
      };
    },
  };
}
