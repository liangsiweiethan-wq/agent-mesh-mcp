import fs from 'node:fs';
import { PACKAGE_VERSION } from '../config.mjs';
import { scrubText } from '../guards.mjs';
import { connectLoopbackWebSocket } from '../ws-client.mjs';

export function summarizeItem(item) {
  if (!item || typeof item !== 'object') return null;
  const type = item.type || 'unknown';
  if (type === 'userMessage') {
    const text = Array.isArray(item.content)
      ? item.content.map((c) => c?.text || '').filter(Boolean).join('\n')
      : String(item.text || '');
    return { type, text: scrubText(text, { maxChars: 800 }) };
  }
  if (type === 'agentMessage') {
    return { type, text: scrubText(item.text || item.content || '', { maxChars: 2400 }) };
  }
  if (type === 'commandExecution') {
    return {
      type,
      command: scrubText(item.command || '', { maxChars: 240 }),
      status: item.status || null,
      exitCode: item.exitCode ?? null,
      outputPreview: scrubText(item.aggregatedOutput || '', { maxChars: 600 }),
    };
  }
  if (type === 'fileChange') {
    const files = Array.isArray(item.changes) ? item.changes.map((c) => c.path || c.file || '').filter(Boolean) : [];
    return { type, status: item.status || null, files: files.slice(0, 20) };
  }
  if (type === 'reasoning') {
    const summary = Array.isArray(item.summary) ? item.summary.join(' ') : String(item.summary || '');
    return summary ? { type, summary: scrubText(summary, { maxChars: 400 }) } : null;
  }
  if (type === 'plan') {
    return { type, text: scrubText(item.text || '', { maxChars: 600 }) };
  }
  return { type, status: item.status || null };
}

export function extractTurnsSummary(thread, lastN, maxChars) {
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  const activeTurn = [...turns].reverse().find((t) => t?.status === 'inProgress') || null;
  const recent = turns.slice(-lastN).map((turn) => {
    const items = (Array.isArray(turn.items) ? turn.items : []).map(summarizeItem).filter(Boolean);
    return {
      id: turn.id,
      status: turn.status,
      ...(turn.error ? { error: scrubText(JSON.stringify(turn.error), { maxChars: 400 }) } : {}),
      items,
    };
  });

  let total = JSON.stringify(recent).length;
  while (total > maxChars && recent.length > 1) {
    recent.shift();
    total = JSON.stringify(recent).length;
  }
  return {
    total_turns: turns.length,
    active_turn_id: activeTurn?.id || null,
    recent_turns: recent,
  };
}

export async function withCodexRpcSession({ wsUrl, sockPath, timeoutMs = 20000 }, fn) {
  let ws = null;
  let lastErr = null;
  if (wsUrl) {
    try {
      ws = await connectLoopbackWebSocket({ wsUrl }, Math.min(timeoutMs, 5000));
    } catch (err) {
      lastErr = err;
    }
  }
  if (!ws && sockPath && fs.existsSync(sockPath)) {
    try {
      ws = await connectLoopbackWebSocket({ sockPath }, Math.min(timeoutMs, 5000));
    } catch (err) {
      lastErr = err;
    }
  }
  if (!ws) {
    throw new Error(
      `Cannot connect to shared Codex app-server (${wsUrl || sockPath}): ${lastErr?.message || 'not running'}. Run "codex-desktop-shared" to start the shared engine and attach Codex Desktop.`,
    );
  }

  let nextId = 1;
  const pending = new Map();
  let closed = false;

  const failAll = (err) => {
    if (closed) return;
    closed = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  ws.onMessage((text) => {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg && msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const e = new Error(msg.error.message || JSON.stringify(msg.error));
        e.rpcCode = msg.error.code;
        entry.reject(e);
      } else {
        entry.resolve(msg.result);
      }
    }
  });

  ws.onClose((err) => failAll(err || new Error('Codex daemon WebSocket closed unexpectedly.')));

  const request = (method, params = {}, reqTimeoutMs = timeoutMs) =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error('Codex RPC session already closed.'));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Codex RPC ${method} timed out (${reqTimeoutMs}ms)`));
      }, reqTimeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        ws.sendText(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });

  const notify = (method, params = {}) => {
    if (!closed) {
      try {
        ws.sendText(JSON.stringify({ jsonrpc: '2.0', method, params }));
      } catch {
        // ignore notify on closing socket
      }
    }
  };

  try {
    await request('initialize', {
      clientInfo: { name: 'agent-mesh-mcp', title: 'Agent Mesh MCP', version: PACKAGE_VERSION },
      capabilities: {},
    });
    notify('initialized', {});
    return await fn({ request, notify });
  } finally {
    closed = true;
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    ws.close();
  }
}

export async function fetchRecentTurns(request, threadId, { limit = 8, itemsView = 'summary' } = {}) {
  try {
    const res = await request('thread/turns/list', {
      threadId,
      limit,
      sortDirection: 'desc',
      itemsView,
    });
    if (!Array.isArray(res?.data)) throw new Error('thread/turns/list returned non-array data');
    const list = [...res.data].reverse();
    if (itemsView === 'summary' && list.length > 0) {
      const latest = list[list.length - 1];
      if (!Array.isArray(latest.items) || latest.items.length === 0) {
        try {
          const itemRes = await request('thread/items/list', {
            threadId,
            turnId: latest.id,
            limit: 12,
            sortDirection: 'desc',
          });
          if (Array.isArray(itemRes?.data)) latest.items = [...itemRes.data].reverse();
        } catch {
          // keep summary view as-is
        }
      }
    }
    return list;
  } catch {
    const fallback = await request('thread/read', { threadId, includeTurns: true });
    const turns = Array.isArray(fallback?.thread?.turns) ? fallback.thread.turns : [];
    return turns.slice(-limit);
  }
}
