# Agent Mesh MCP (`agent-mesh-mcp`)

[简体中文](./README.md) | [Security Policy](./SECURITY.md) | [Changelog](./CHANGELOG.md) | [MIT License](./LICENSE)

A **zero-dependency** 7-way local Model Context Protocol (MCP) server (v0.4.0) enabling bidirectional real-time orchestration across **Claude Code (`ccdt` / CC Desk)**, **Codex Desktop (`ChatGPT.app` / `codex app-server`)**, **Google Antigravity (`Antigravity.app` + `agy` CLI)**, **DeepSeek Harness (`dsh`)**, **Pi Coding Agent (`pi`)**, **ZCode (`zcode`)**, and **Kimi Code (`kimi`)**.

Built strictly on Node.js `>= 24.0.0` built-in modules (`node:http`, `node:sqlite`, `node:child_process`, `node:crypto`). It performs **no reverse proxying, no credential extraction or forwarding, and no official binary patching**; it orchestrates your already signed-in local clients strictly over their official local interfaces.

---

## Key Capabilities

1. **7-Way Bidirectional Orchestration Across Native Desktop, RPC, and CLI Hosts**:
   - **Claude (`claude`)**: Bridges through `ccdt` CLI (local or remote containerized `CC Desk`) for `sessions`, `status`, `logs`, `-p --bg`, `tell` (mid-turn steer), `stop` (interrupt), `wait`, and `approve` / `deny` / `answer`.
   - **Codex (`codex`)**: Uses a zero-dependency RFC 6455 loopback WebSocket client (strict frame/UTF-8 validation, 32 MiB cap, loopback/Unix socket only) to connect to a shared `codex app-server` (default `ws://127.0.0.1:4591`) attached to `ChatGPT.app`. Supports native `turn/steer` and `turn/interrupt`, and ships with [`bin/codex-desktop-shared`](./bin/codex-desktop-shared).
   - **Antigravity (`agy`)**: Supports both **Antigravity Desktop** (`daemon/hub_*.json`) and **Antigravity CLI** (`daemon/cli_*.json`) with symlink rejection, PID/loopback checks, proxy-bypassing `DIRECT_AGENT` RPC, read-only SQLite, and bounded `transcript.jsonl` tail reads.
   - **DeepSeek Harness (`dsh`)**: Queries `~/.dsh/session-index.sqlite` (`persisted_sessions` + `persisted_docs`) read-only with platform-native 0-byte `flock(2)` `session.lock` probing (fail-closed on probe errors); dispatches via `dsh --profile <headlessProfile> --json --approval-policy never -` over stdin (autonomous headless mode) to avoid leading-dash argument injection.
   - **Pi Coding Agent (`pi`)**: Supports default `~/.pi/agent` plus generic multi-environment `piProfiles` (selectable via optional `profile` tool parameter); manages persistent `pi --mode rpc` processes (with idle-TTL/LRU eviction and crash tombstone retention) for native mid-turn `steer`, `follow_up`, `abort`, and `agent_settled` waits using `StringDecoder('utf8')` and strict LF-only JSONL framing.
   - **ZCode (`zcode`)**: Runs indexed read-only queries against `~/.zcode/cli/db/db.sqlite` (`message_session_sequence_idx` / `part_session_message_sequence_idx`, safe on multi-GB databases), enforces fail-closed protection on active `session_runtime_presence` PIDs, and dispatches autonomously via `node <zcode.cjs> --prompt=<text> --mode yolo --json` (64 KiB argv cap; visible in local `ps`).
   - **Kimi Code (`kimicode`)**: Queries `~/.kimi-code/database/session-index-v5.sqlite` (`session_summary.updated_at` index) plus bounded `wire.jsonl` tail reads, checks `locks/sessions/<id>.lock` PIDs, and dispatches autonomously via `kimi --output-format stream-json --prompt=<text>` (64 KiB argv cap; visible in local `ps`).
2. **Honest Capability Boundaries**:
   - `claude`, `codex`, and `pi` (managed RPC sessions) support true mid-turn `agent_steer` and `agent_interrupt`.
   - External running turns on `agy` (Desktop UI / interactive CLI), `dsh`, `zcode`, and `kimicode` never fake success: active locks or `RUN_STATE_RUNNING` states return explicit boundary responses, while bridge-managed headless child jobs support immediate `SIGTERM -> SIGKILL` cancellation and re-dispatch.
3. **Anti-Loop, Idempotency & Per-Session Serialization**:
   - `--caller` removes the calling agent from its own tool enum and enforces runtime self-dispatch blocking (`Blocked self-dispatch`).
   - Outbound messages carry `[agent-mesh caller=<c> hop=<n>]` markers and hard-stop relay chains exceeding `maxHops` (default `2`).
   - Built-in per-session write mutex and `idempotency_key` receipt cache (`delivery_id`) prevent double-dispatch on retries; `agent_send` waits outside the lock and `agent_interrupt` bypasses the write queue.
4. **Strict Input Validation & Layered Redaction**:
   - Validates `session_id`, `turn_id`, `model`, `effort`, `profile`, `dshHeadlessProfile`, and `piProfiles` keys against prototype-pollution keys, control characters, leading-dash CLI flag injection, `/` separators, and `..` traversal; caps prompts at 128 KiB (64 KiB for argv-passed `zcode`/`kimicode`).
   - Performs pre-open `O_NOFOLLOW` + `fstat` + `realpath` verification before `node:sqlite` opens databases read-only with `PRAGMA query_only = ON` and `busy_timeout = 1000`; enforces `realpath` containment and 2 MiB tail bounds on JSONL files; redacts streaming buffers before slicing and scrubs all outputs/errors via `scrubDeep`.

---

## Capability Matrix

| Tool | `claude` | `codex` | `agy` | `dsh` | `pi` | `zcode` | `kimicode` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `agent_list` | `ccdt sessions --all` | `thread/list` | Desktop + CLI dual-source | Read-only SQLite | Multi-profile JSONL scan | Read-only SQLite + presence | Read-only SQLite + locks |
| `agent_read` | `status` + `logs` | `thread/read` + `turns/list` | RPC + `transcript.jsonl` | Read-only `persisted_docs` | Bounded `.jsonl` tail | Indexed `message`/`part` | Bounded `wire.jsonl` tail |
| `agent_send` | `ccdt -p --bg` | `thread/start` + `turn/start` | RPC / idle `agy -r` | `dsh --profile headless` | Persistent `--mode rpc` | `zcode.cjs --prompt=` | `kimi --prompt=` |
| `agent_steer` | Native `ccdt tell` | Native `turn/steer` | Managed replace / boundary | Managed replace / lock guard | Native RPC `steer` | Managed replace / presence guard | Managed replace / lock guard |
| `agent_interrupt` | Native `ccdt stop` | Native `turn/interrupt` | Managed `SIGTERM->SIGKILL` | Managed `SIGTERM->SIGKILL` | Native RPC `abort` | Managed `SIGTERM->SIGKILL` | Managed `SIGTERM->SIGKILL` |
| `agent_wait` | `ccdt wait` | Polls `active_turn_id` | Polls `runState` | Child exit / lock release | RPC `agent_settled` | Child exit / presence release | Child exit / lock release |
| `agent_answer` | Native approve / answer | `turn/steer` / next turn | Idle resume turn | Resume turn | RPC `steer` / `prompt` | Resume turn | Resume turn |

---

## Installation & Deployment

```bash
# 1. Verify syntax, 400-LOC cap, forbidden sinks, and doc parity
npm run check

# 2. Run unit and MCP contract test suites
npm test

# 3. Run zero-privacy and artifact scan
npm run privacy-check

# 4. Preview deployment without modifying disk
node scripts/install.mjs --dry-run

# 5. Transactional per-entry staged deployment with rollback to ~/.local/share/agent-mesh-mcp (preserves config.json)
npm run deploy
```

> Requirements: **macOS / Linux** with Node.js `>= 24.0.0` (built-in `node:sqlite`).

---

## 7-Host Client Setup

> Note: MCP clients spawn `node` directly from an argv array without a shell, so `~` is **not** expanded. Always use a real absolute path in JSON/YAML/TOML config files (e.g., `/ABSOLUTE/PATH/TO/agent-mesh-mcp/server.mjs`). Shell commands below expand `"$HOME/..."` before registration.

- **Claude Code (`ccdt`)**: `ccdt mcp add agent-mesh -- node "$HOME/.local/share/agent-mesh-mcp/server.mjs" --caller claude` (see [`adapters/claude-ccdt.example.json`](./adapters/claude-ccdt.example.json)).
- **Codex (`~/.codex/config.toml`)**: Start `~/.local/share/agent-mesh-mcp/bin/codex-desktop-shared`, then configure `--caller codex` per [`adapters/codex.example.toml`](./adapters/codex.example.toml).
- **Antigravity (`agy`)**: `agy mcp add agent-mesh -- node "$HOME/.local/share/agent-mesh-mcp/server.mjs" --caller agy` (see [`adapters/antigravity.example.json`](./adapters/antigravity.example.json)).
- **DeepSeek Harness (`~/.dsh/cordis.patch.yml`)**: Mount via `@deepseek-ai/dsh-mcp-client` with `--caller dsh` (see [`adapters/dsh.example.yml`](./adapters/dsh.example.yml)).
- **Pi Coding Agent (`~/.pi/agent/mcp.json`)**: Mount `--caller pi` per [`adapters/pi.example.json`](./adapters/pi.example.json). Configure `piProfiles` in your local `config.json` to target multiple isolated Pi environments via `profile`.
- **ZCode (`~/.zcode/cli/config.json`)**: Add under `mcp.servers` with `--caller zcode` per [`adapters/zcode.example.json`](./adapters/zcode.example.json).
- **Kimi Code (`~/.kimi-code/mcp.json`)**: Add under `mcpServers` with `--caller kimicode` per [`adapters/kimicode.example.json`](./adapters/kimicode.example.json).
- **Optional Skill Template**: Copy [`skill/SKILL.md`](./skill/SKILL.md) into any compatible skills directory for standardized 7-way prompting.

---

## Configuration & Environment Variables

Load an optional config file via `--config <path>` or `AGENT_MESH_CONFIG`. When neither is specified, `agent-mesh-mcp` automatically loads a sibling `config.json` next to `server.mjs` (seeded and preserved across upgrades by `npm run deploy`), falling back to built-in defaults. Precedence: **CLI flags > environment variables > config file > defaults**.

| Key | Type | Default | Env Override | Description |
|---|---|---|---|---|
| `caller` | `string` | `"manual"` | `AGENT_MESH_CALLER` | Calling host identity: `claude`, `codex`, `agy`, `dsh`, `pi`, `zcode`, `kimicode`, or `manual` |
| `maxHops` | `integer` | `2` | `AGENT_MESH_MAX_HOPS` | Maximum cross-agent relay hop depth (`1`–`5`) |
| `ccdtBin` | `string` | `"ccdt"` | `AGENT_MESH_CCDT_BIN` | Executable path or command name for `ccdt` |
| `ccdtServer` | `string` | `""` | `AGENT_MESH_CCDT_SERVER` | Optional `ccdt --server` profile name (empty uses `ccdt` default) |
| `codexWsUrl` | `string` | `"ws://127.0.0.1:4591"` | `AGENT_MESH_CODEX_WS_URL` | Loopback WebSocket URL for shared `codex app-server` (loopback-only) |
| `codexSockPath` | `string` | `"~/.codex/app-server-control/app-server-control.sock"` | `AGENT_MESH_CODEX_SOCK` | Fallback Unix domain socket path |
| `codexBin` | `string` | `""` | `AGENT_MESH_CODEX_BIN` | Optional `codex` binary path override |
| `agyBin` | `string` | `"agy"` | `AGENT_MESH_AGY_BIN` | Executable path or command name for `agy` CLI |
| `agyAppDataDir` | `string` | `"~/.gemini/antigravity"` | `AGENT_MESH_AGY_DATA_DIR` | Antigravity Desktop data directory |
| `agyCliDataDir` | `string` | `"~/.gemini/antigravity-cli"` | `AGENT_MESH_AGY_CLI_DATA_DIR` | Antigravity CLI data directory (empty disables CLI discovery) |
| `dshBin` | `string` | `"dsh"` | `AGENT_MESH_DSH_BIN` | Executable path or command name for `dsh` CLI |
| `dshDataDir` | `string` | `"~/.dsh"` | `AGENT_MESH_DSH_DATA_DIR` | DeepSeek Harness data directory |
| `dshHeadlessProfile` | `string` | `"headless"` | `AGENT_MESH_DSH_HEADLESS_PROFILE` | Headless profile passed to `dsh --profile` |
| `piBin` | `string` | `"pi"` | `AGENT_MESH_PI_BIN` | Executable path or command name for `pi` CLI |
| `piAgentDir` | `string` | `"~/.pi/agent"` | `AGENT_MESH_PI_AGENT_DIR` | Default Pi `PI_CODING_AGENT_DIR` directory |
| `piProfiles` | `object` | `{}` | `AGENT_MESH_PI_PROFILES` | Multi-profile map `{ "<name>": { "bin": "...", "agentDir": "..." } }` (JSON string in env) |
| `zcodeBin` | `string` | `""` | `AGENT_MESH_ZCODE_BIN` | Optional `zcode` / `zcode.cjs` path (auto-detected when empty) |
| `zcodeDataDir` | `string` | `"~/.zcode/cli"` | `AGENT_MESH_ZCODE_DATA_DIR` | ZCode CLI data directory (containing `db/db.sqlite`) |
| `kimiBin` | `string` | `"kimi"` | `AGENT_MESH_KIMI_BIN` | Executable path or command name for `kimi` CLI |
| `kimiDataDir` | `string` | `"~/.kimi-code"` | `AGENT_MESH_KIMI_DATA_DIR` | Kimi Code data directory |
| `defaultWaitSec` | `integer` | `45` | — | Default wait duration in seconds for `agent_wait` |
| `maxWaitSec` | `integer` | `120` | — | Hard upper wait cap in seconds |
| `rpcTimeoutMs` | `integer` | `20000` | — | Per-RPC / subprocess timeout in milliseconds |
| `idempotencyTtlMs` | `integer` | `300000` | — | TTL in milliseconds for `idempotency_key` deduplication cache |
| `redactLoopbackPorts` | `array` | `[]` | `AGENT_MESH_REDACT_PORTS` | Comma-separated loopback ports to scrub from tool outputs |

---

## Security & Architecture Notes

`agent-mesh-mcp` is **not a reverse proxy**. It never reads, copies, or forwards OAuth tokens or cookies between providers and never patches official binaries. See [`SECURITY.md`](./SECURITY.md) for the full threat model and safety controls.
