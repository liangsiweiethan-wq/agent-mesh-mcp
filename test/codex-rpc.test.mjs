import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexDaemonAdapter } from '../src/adapters/codex-daemon.mjs';
import { extractTurnsSummary, fetchRecentTurns, summarizeItem, unwrapTurnItem } from '../src/adapters/codex-rpc.mjs';

test('unwrapTurnItem and summarizeItem handle thread/items/list envelopes and all Codex item types', () => {
  const wrappedCmd = {
    turnId: 'turn-1',
    startedAtMs: 1000,
    completedAtMs: 1200,
    item: {
      type: 'commandExecution',
      id: 'exec-1',
      command: 'echo hi',
      status: 'completed',
      exitCode: 0,
      aggregatedOutput: 'hi',
    },
  };
  const unwrapped = unwrapTurnItem(wrappedCmd);
  assert.equal(unwrapped.type, 'commandExecution');
  assert.equal(unwrapped.startedAtMs, 1000);
  assert.equal(unwrapped.completedAtMs, 1200);

  const cmdSummary = summarizeItem(wrappedCmd);
  assert.deepEqual(cmdSummary, {
    type: 'commandExecution',
    command: 'echo hi',
    status: 'completed',
    exitCode: 0,
    outputPreview: 'hi',
  });

  assert.deepEqual(
    summarizeItem({
      turnId: 'turn-1',
      item: { type: 'agentMessage', phase: 'commentary', text: 'Checking logs now.' },
    }),
    { type: 'agentMessage', phase: 'commentary', text: 'Checking logs now.' },
  );

  const mcpSummary = summarizeItem({
    turnId: 'turn-1',
    item: {
      type: 'mcpToolCall',
      server: 'codex_app',
      tool: 'update_up_next',
      status: 'completed',
      arguments: { status: 'checking', apiKey: 'secret-val-999' },
      error: null,
    },
  });
  assert.equal(mcpSummary.type, 'mcpToolCall');
  assert.equal(mcpSummary.server, 'codex_app');
  assert.equal(mcpSummary.tool, 'update_up_next');
  assert.equal(mcpSummary.status, 'completed');
  assert.doesNotMatch(mcpSummary.argsPreview, /secret-val-999/);

  assert.deepEqual(
    summarizeItem({
      turnId: 'turn-1',
      startedAtMs: 2000,
      item: { type: 'sleep', durationMs: 3600000 },
    }),
    { type: 'sleep', duration_ms: 3600000, status: 'inProgress' },
  );

  assert.deepEqual(
    summarizeItem({
      type: 'sleep',
      durationMs: 720000,
      startedAtMs: 1000,
      completedAtMs: 2000,
    }),
    { type: 'sleep', duration_ms: 720000, status: 'completed' },
  );

  assert.deepEqual(
    summarizeItem({
      type: 'webSearch',
      query: 'https://example.com/docs',
      completedAtMs: 3000,
    }),
    { type: 'webSearch', query: 'https://example.com/docs', status: 'completed' },
  );

  assert.deepEqual(
    summarizeItem({
      type: 'collabAgentToolCall',
      tool: 'spawnAgent',
      status: 'completed',
      receiverThreadIds: ['th-sub-1'],
      prompt: 'Audit docs',
    }),
    {
      type: 'collabAgentToolCall',
      tool: 'spawnAgent',
      status: 'completed',
      receivers: ['th-sub-1'],
      promptPreview: 'Audit docs',
    },
  );

  assert.deepEqual(
    summarizeItem({ type: 'contextCompaction', startedAtMs: 100, completedAtMs: 200 }),
    { type: 'contextCompaction', status: 'completed' },
  );

  assert.equal(summarizeItem({ type: 'reasoning', summary: [], startedAtMs: 10, completedAtMs: 20 }), null);
  assert.deepEqual(summarizeItem({ type: 'reasoning', summary: [], startedAtMs: 10 }), {
    type: 'reasoning',
    status: 'inProgress',
  });
});

test('fetchRecentTurns enriches inProgress turns with unwrapped items and preserves userMessage', async () => {
  const calls = [];
  const adapter = createCodexDaemonAdapter({
    rpcSessionImpl: async (_opts, fn) =>
      fn({
        request: async (method, params) => {
          calls.push({ method, params });
          if (method === 'thread/read') {
            return { thread: { id: 'th-live', name: 'Live Thread', status: { type: 'active' } } };
          }
          if (method === 'thread/turns/list') {
            return {
              data: [
                {
                  id: 'turn-live',
                  status: 'inProgress',
                  items: [{ type: 'userMessage', id: 'u-1', content: [{ type: 'text', text: 'Check progress' }] }],
                },
              ],
            };
          }
          if (method === 'thread/items/list') {
            return {
              data: [
                {
                  turnId: 'turn-live',
                  startedAtMs: 5000,
                  item: { type: 'sleep', id: 's-1', durationMs: 60000 },
                },
                {
                  turnId: 'turn-live',
                  startedAtMs: 4000,
                  completedAtMs: 4500,
                  item: {
                    type: 'commandExecution',
                    id: 'c-1',
                    command: 'ls -la',
                    status: 'completed',
                    exitCode: 0,
                    aggregatedOutput: 'ok',
                  },
                },
                {
                  turnId: 'turn-live',
                  startedAtMs: 3000,
                  completedAtMs: 3100,
                  item: {
                    type: 'agentMessage',
                    id: 'm-1',
                    phase: 'commentary',
                    text: 'Inspecting directory',
                  },
                },
              ],
            };
          }
          return {};
        },
      }),
  });

  const read = await adapter.read({ session_id: 'th-live', include_git_stat: false });
  assert.ok(calls.some((c) => c.method === 'thread/items/list' && c.params.turnId === 'turn-live'));
  assert.equal(read.active_turn_id, 'turn-live');
  assert.equal(read.recent_turns.length, 1);
  const items = read.recent_turns[0].items;
  assert.deepEqual(
    items.map((it) => it.type),
    ['userMessage', 'agentMessage', 'commandExecution', 'sleep'],
  );
  assert.equal(items[0].text, 'Check progress');
  assert.equal(items[1].phase, 'commentary');
  assert.equal(items[2].command, 'ls -la');
  assert.equal(items[3].duration_ms, 60000);
  assert.equal(items[3].status, 'inProgress');
});

test('fetchRecentTurns unwraps interrupted empty turn items and extractTurnsSummary caps verbose single turn', async () => {
  const turns = await fetchRecentTurns(
    async (method) => {
      if (method === 'thread/turns/list') {
        return { data: [{ id: 'turn-int', status: 'interrupted', items: [] }] };
      }
      if (method === 'thread/items/list') {
        return {
          data: [
            { turnId: 'turn-int', item: { type: 'sleep', id: 'sl-1', durationMs: 3600000 }, startedAtMs: 10 },
          ],
        };
      }
      return {};
    },
    'th-int',
    { limit: 3, itemsView: 'summary' },
  );
  assert.equal(turns[0].items[0].type, 'sleep');

  const bigItems = [
    { type: 'userMessage', content: [{ type: 'text', text: 'Keep this prompt' }] },
    ...Array.from({ length: 10 }, (_, idx) => ({
      type: 'commandExecution',
      command: `step-${idx}`,
      status: 'completed',
      exitCode: 0,
      aggregatedOutput: 'x'.repeat(250),
    })),
  ];
  const summary = extractTurnsSummary({ turns: [{ id: 'turn-big', status: 'inProgress', items: bigItems }] }, 5, 900);
  assert.ok(JSON.stringify(summary.recent_turns).length <= 900);
  assert.equal(summary.recent_turns[0].items[0].type, 'userMessage');
  assert.equal(summary.recent_turns[0].items[summary.recent_turns[0].items.length - 1].command, 'step-9');
});

test('codex daemon enriches thread-store writer conflict errors with re-attach guidance', async () => {
  const adapter = createCodexDaemonAdapter({
    wsUrl: 'ws://127.0.0.1:4591',
    rpcSessionImpl: async (_opts, fn) =>
      fn({
        request: async (method) => {
          if (method === 'thread/read') {
            return { thread: { id: 'th-locked', status: { type: 'notLoaded' } } };
          }
          if (method === 'thread/resume') {
            const err = new Error('thread-store conflict: thread th-locked already has an active writer');
            err.rpcCode = -32603;
            throw err;
          }
          return {};
        },
      }),
  });

  await assert.rejects(
    () => adapter.send({ session_id: 'th-locked', prompt: 'hello' }),
    (err) =>
      err.rpcCode === -32603 &&
      /locked by another local Codex app-server/.test(err.message) &&
      /already has an active writer/.test(err.message) &&
      /codex-desktop-shared --restart-all/.test(err.message),
  );

  await assert.rejects(
    () => adapter.steer({ session_id: 'th-locked', prompt: 'steer' }),
    (err) =>
      err.rpcCode === -32603 &&
      /ws:\/\/127\.0\.0\.1:4591/.test(err.message) &&
      /CODEX_APP_SERVER_WS_URL/.test(err.message),
  );
});
