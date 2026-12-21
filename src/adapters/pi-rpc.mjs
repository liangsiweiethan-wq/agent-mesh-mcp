import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { scrubText } from '../guards.mjs';
import { isChildExited, terminateChild, terminateChildAndWait } from './cli-job-runner.mjs';
import {
  appendScrubbedTail,
  buildCliChildEnv,
  createLfLineDecoder,
  parseJsonLine,
  resolveCommandAndArgs,
  scrubAndTail,
  summarizeContentBlocks,
} from './cli-utils.mjs';

export function createPiRpcClient({
  profile,
  sessionFile = null,
  cwd = null,
  model = null,
  effort = null,
  rpcTimeoutMs = 20000,
  cancelTimeoutMs = 3000,
  scrubOpts = {},
  spawnImpl = spawn,
  onSessionResolved = null,
  onActivity = null,
  onExit = null,
}) {
  const args = ['--mode', 'rpc'];
  if (sessionFile) args.push('--session', sessionFile);
  if (model) args.push('--model', model);
  if (effort) args.push('--thinking', effort);

  const extraEnv = profile.agentDir ? { PI_CODING_AGENT_DIR: profile.agentDir } : {};
  const { command, args: cmdArgs } = resolveCommandAndArgs(profile.bin, args);
  const resolvedCwd = cwd && typeof cwd === 'string' && fs.existsSync(cwd) ? cwd : os.homedir();

  let child = null;
  let seq = 0;
  let exited = false;
  let disposing = false;
  let isStreaming = false;
  let lastAborted = false;
  let settledEpoch = 0;
  let lastExitCode = null;
  let lastSignal = null;
  let sessionId = null;
  let currentSessionFile = sessionFile || null;
  let lastAssistantText = '';
  let stderr = '';
  const stderrDecoder = new StringDecoder('utf8');
  const pending = new Map();
  const settledWaiters = new Set();

  function failAllPending(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  }

  function resolveSettledWaiters(outcome) {
    for (const w of [...settledWaiters]) {
      settledWaiters.delete(w);
      w(outcome);
    }
  }

  function handleRecord(rec) {
    if (!rec || typeof rec !== 'object') return;
    if (rec.type === 'response' && rec.id !== undefined) {
      const entry = pending.get(String(rec.id));
      if (!entry) return;
      pending.delete(String(rec.id));
      clearTimeout(entry.timer);
      if (rec.success === false) {
        entry.reject(new Error(rec.error || `pi RPC command "${rec.command}" failed.`));
      } else {
        entry.resolve(rec.data ?? {});
      }
      return;
    }
    if (rec.type === 'agent_start') {
      isStreaming = true;
      lastAborted = false;
    } else if (rec.type === 'message_end' && rec.message?.role === 'assistant') {
      const txt = summarizeContentBlocks(rec.message.content);
      if (txt.trim()) lastAssistantText = scrubAndTail(txt, { maxChars: 24000, scrubOpts });
      else if (rec.message.errorMessage) {
        lastAssistantText = scrubAndTail(`[error] ${rec.message.errorMessage}`, { maxChars: 24000, scrubOpts });
      }
    } else if (rec.type === 'agent_settled') {
      isStreaming = false;
      settledEpoch += 1;
      lastAborted = Boolean(rec.aborted);
      try { onActivity?.(); } catch { /* ignore */ }
      resolveSettledWaiters({ settled: true, aborted: lastAborted, exited: false });
    }
  }

  const decoder = createLfLineDecoder((line) => {
    const rec = parseJsonLine(line);
    if (rec) handleRecord(rec);
  });

  async function start() {
    child = spawnImpl(command, cmdArgs, {
      cwd: resolvedCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildCliChildEnv(extraEnv),
    });

    child.stdout?.on('data', (chunk) => decoder.push(chunk));
    child.stderr?.on('data', (chunk) => {
      const txt = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      stderr = appendScrubbedTail(stderr, txt, { maxChars: 8000, scrubOpts });
    });
    child.stdin?.on?.('error', () => {
      // ignore EPIPE on fast exit
    });
    child.on('error', (err) => {
      stderr = appendScrubbedTail(stderr, `\n${err.message}`, { maxChars: 8000, scrubOpts });
      if (!child.pid) {
        exited = true;
        isStreaming = false;
        failAllPending(err);
        resolveSettledWaiters({ settled: false, aborted: false, exited: true, error: err.message });
      }
    });
    child.on('exit', (code, sig) => {
      decoder.flush();
      const remErr = stderrDecoder.end();
      if (remErr) stderr = appendScrubbedTail(stderr, remErr, { maxChars: 8000, scrubOpts });
      exited = true;
      isStreaming = false;
      lastExitCode = code;
      lastSignal = sig || null;
      const errMsg = `pi RPC exited (code=${code}, signal=${sig || 'none'})${stderr.trim() ? `: ${stderr.trim().slice(-400)}` : ''}`;
      failAllPending(new Error(errMsg));
      resolveSettledWaiters({ settled: false, aborted: lastAborted, exited: true, exitCode: code, signal: sig || null });
      try {
        onExit?.({
          sessionId,
          exitCode: code,
          signal: sig || null,
          aborted: lastAborted,
          intentionalDispose: disposing,
          stderr: stderr.trim() ? scrubText(stderr.trim(), { ...scrubOpts, maxChars: 2000 }) : '',
          lastText: lastAssistantText ? scrubText(lastAssistantText, { ...scrubOpts, maxChars: 6000 }) : '',
        });
      } catch {
        // ignore exit observer errors
      }
    });

    await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer) clearImmediate(timer);
        child.off?.('spawn', onSpawn);
        child.off?.('error', onErr);
        child.off?.('exit', onPreExit);
      };
      const doneOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const doneErr = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        exited = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const onSpawn = () => doneOk();
      const onErr = (err) => doneErr(err);
      const onPreExit = () => doneOk();
      child.once?.('spawn', onSpawn);
      child.once?.('error', onErr);
      child.once?.('exit', onPreExit);
      const isRealChild = child instanceof ChildProcess;
      if (!isRealChild && typeof child.pid === 'number' && child.pid > 0) {
        timer = setImmediate(doneOk);
      }
    });

    return await getState();
  }

  function request(payload, timeoutMs = rpcTimeoutMs) {
    if (exited || !child || isChildExited(child)) {
      return Promise.reject(new Error('pi RPC process is not running.'));
    }
    const id = `mesh-${++seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`pi RPC command "${payload.type}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  async function getState() {
    const data = await request({ type: 'get_state' });
    if (data?.sessionId) {
      sessionId = String(data.sessionId);
      onSessionResolved?.(sessionId);
    }
    if (data?.sessionFile) currentSessionFile = String(data.sessionFile);
    if (typeof data?.isStreaming === 'boolean') isStreaming = data.isStreaming;
    return data;
  }

  async function prompt(message, streamingBehavior = null) {
    const epochBefore = settledEpoch;
    const cmd = { type: 'prompt', message };
    if (streamingBehavior) cmd.streamingBehavior = streamingBehavior;
    const data = await request(cmd);
    if (data?.disposition === 'started' && settledEpoch === epochBefore && !exited) {
      isStreaming = true;
      lastAborted = false;
    }
    return data;
  }

  async function steer(message) {
    return await request({ type: 'steer', message });
  }

  async function abort() {
    return await request({ type: 'abort' }, Math.max(5000, cancelTimeoutMs + 2000));
  }

  function waitForSettled(timeoutMs) {
    if (!isStreaming || exited) {
      return Promise.resolve({
        settled: !exited,
        aborted: lastAborted,
        exited,
        ...(exited ? { exitCode: lastExitCode, signal: lastSignal } : {}),
      });
    }
    return new Promise((resolve) => {
      const waiter = (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      };
      const timer = setTimeout(() => {
        settledWaiters.delete(waiter);
        resolve({ settled: false, aborted: lastAborted, exited, timedOut: true });
      }, Math.max(50, timeoutMs));
      timer.unref?.();
      settledWaiters.add(waiter);
    });
  }

  function dispose() {
    disposing = true;
    if (exited || !child || isChildExited(child)) return Promise.resolve();
    const job = { child, exited, cancelRequested: false };
    return terminateChildAndWait(job, cancelTimeoutMs).then((done) => {
      if (!done) terminateChild(child);
      exited = true;
    });
  }

  return {
    profile,
    cwd: resolvedCwd,
    start,
    request,
    getState,
    prompt,
    steer,
    abort,
    waitForSettled,
    dispose,
    isAlive: () => !exited && !isChildExited(child),
    isStreaming: () => isStreaming && !exited && !isChildExited(child),
    getSessionId: () => sessionId,
    getSessionFile: () => currentSessionFile,
    getLastText: () => (lastAssistantText ? scrubText(lastAssistantText, { ...scrubOpts, maxChars: 6000 }) : ''),
    getStderr: () => (stderr.trim() ? scrubText(stderr.trim(), { ...scrubOpts, maxChars: 2000 }) : ''),
    getPid: () => child?.pid ?? null,
    getLastAborted: () => lastAborted,
  };
}
