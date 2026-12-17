---
name: agent-mesh
description: "【三端互控指挥】通过 agent-mesh MCP 实时查看、派活、盘中插话或打断 Claude (ccdt)、Codex Desktop 与 Antigravity。Use to inspect, dispatch, steer mid-turn, interrupt, or review work across Claude Code (ccdt), Codex Desktop, and Google Antigravity."
---

# Agent Mesh 3-Way Orchestration Protocol

`agent-mesh-mcp` links three local agents (`claude`, `codex`, `agy` Desktop + CLI) into a 6-direction real-time collaboration mesh while blocking self-dispatch and bounding relay depth (`maxHops=2`).

## 7 Unified MCP Tools

| Tool | Purpose | Key Arguments |
| :--- | :--- | :--- |
| `agent_list` | List recent/active sessions on target agent (including `agy` Desktop + CLI) | `target`, `cwd?`, `limit?`, `include_archived?` |
| `agent_read` | Inspect progress, recent messages, and `git diff --stat` | `target`, `session_id`, `last_n?`, `max_chars?` |
| `agent_send` | Start a new session or send next turn (async by default, `wait_sec=0`) | `target`, `prompt`, `session_id?`, `cwd?`, `idempotency_key?` |
| `agent_steer` | Mid-turn steer (`claude`: `ccdt tell`; `codex`: `turn/steer`; `agy`: managed resume only — UI/interactive CLI running turns return honest boundary) | `target`, `session_id`, `prompt`, `idempotency_key?` |
| `agent_interrupt` | Stop an active turn (`ccdt stop` / `turn/interrupt`; `agy`: managed resume only — UI/interactive CLI running turns require manual stop) | `target`, `session_id`, `turn_id?` |
| `agent_wait` | Bounded short wait (`5-120s`, default `45s`) for turn completion or approval | `target`, `session_id`, `timeout_sec?` |
| `agent_answer` | Approve, deny, or answer a waiting prompt/request | `target`, `session_id`, `action` (`approve`/`deny`/`answer`) |

## Operating Discipline

1. Inspect before dispatching: call `agent_list` + `agent_read` first to inspect active turns and `git diff --stat`.
2. Send bounded increments with clear scope and pass `idempotency_key` if retrying uncertain deliveries.
3. Use `agent_steer` to course-correct running `claude`/`codex` turns without losing context, and `agent_interrupt` to halt runaway work; for running `agy` Desktop UI or interactive CLI terminal turns, wait via `agent_wait` (or stop manually) before dispatching a follow-up `agent_send`.
4. Keep credentials and proxy environments isolated per client; never forward secrets across agents.
