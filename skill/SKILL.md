---
name: agent-mesh
description: "【七端互控指挥】通过 agent-mesh MCP 实时查看、派活、盘中插话或打断 Claude (ccdt)、Codex Desktop、Antigravity、DeepSeek Harness (dsh)、Pi、ZCode 与 Kimi Code。Use to inspect, dispatch, steer mid-turn, interrupt, or review work across Claude Code, Codex Desktop, Antigravity, DSH, Pi, ZCode, and Kimi Code."
---

# Agent Mesh 7-Way Orchestration Protocol

`agent-mesh-mcp` links seven local agents (`claude`, `codex`, `agy`, `dsh`, `pi`, `zcode`, `kimicode`) into a bidirectional real-time collaboration mesh while blocking self-dispatch and bounding relay depth (`maxHops=2`).

## 7 Unified MCP Tools

| Tool | Purpose | Key Arguments |
| :--- | :--- | :--- |
| `agent_list` | List recent/active sessions on target agent (`agy` Desktop + CLI; `pi` default + configured `piProfiles`) | `target`, `profile?`, `cwd?`, `limit?`, `include_archived?` |
| `agent_read` | Inspect progress, recent messages, and `git diff --stat` | `target`, `session_id`, `profile?`, `last_n?`, `max_chars?` |
| `agent_send` | Start a new session or send next turn (async by default, `wait_sec=0`) | `target`, `prompt`, `session_id?`, `profile?`, `cwd?`, `idempotency_key?` |
| `agent_steer` | Mid-turn steer (`claude`/`codex`/`pi`: native mid-turn; `agy`/`dsh`/`zcode`/`kimicode`: managed child cancel+re-dispatch, external active turns return honest boundary) | `target`, `session_id`, `prompt`, `profile?`, `idempotency_key?` |
| `agent_interrupt` | Stop an active turn (`claude`/`codex`/`pi`: native stop/abort; others: managed child `SIGTERM -> SIGKILL`, external active turns return notice) | `target`, `session_id`, `profile?`, `turn_id?` |
| `agent_wait` | Bounded short wait (`5-120s`, default `45s`) for turn completion or approval | `target`, `session_id`, `profile?`, `timeout_sec?` |
| `agent_answer` | Approve, deny, or answer a waiting prompt/request | `target`, `session_id`, `action` (`approve`/`deny`/`answer`), `profile?` |

## Operating Discipline

1. Inspect before dispatching: call `agent_list` + `agent_read` first to inspect active turns, locks, and `git diff --stat`.
2. For multi-profile `pi` setups, pass `profile` whenever creating a session or disambiguating an existing session ID across configured `piProfiles`.
3. Send bounded increments with clear scope and pass `idempotency_key` when retrying uncertain deliveries.
4. Use `agent_steer` to course-correct running `claude`/`codex`/`pi` turns without losing context, and `agent_interrupt` to halt runaway work; for externally locked `agy`/`dsh`/`zcode`/`kimicode` sessions, wait via `agent_wait` (or stop manually) before dispatching a follow-up `agent_send`.
5. Keep credentials and proxy environments isolated per client; never forward secrets across agents (note that `dsh`, `zcode`, `kimicode`, and `pi` run autonomously without interactive approval prompts, and `zcode`/`kimicode` pass prompts via `--prompt=` argv capped at 64 KiB).
