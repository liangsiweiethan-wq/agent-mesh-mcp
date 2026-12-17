# Agent Mesh MCP (`agent-mesh-mcp`)

[简体中文](./README.md) | [Security Policy](./SECURITY.md) | [Changelog](./CHANGELOG.md) | [MIT License](./LICENSE)

A **zero-dependency** 3-way local Model Context Protocol (MCP) server (v0.3.0) enabling real-time 6-direction orchestration across **Claude Code (`ccdt` / CC Desk)**, **Codex Desktop (`ChatGPT.app` / `codex app-server`)**, and **Google Antigravity (`Antigravity.app` + `agy` CLI)**.

Built strictly on Node.js `>= 24.0.0` built-in modules (`node:http`, `node:sqlite`, `node:child_process`, `node:crypto`). It performs **no reverse proxying, no credential extraction or forwarding, and no official binary patching**; it orchestrates your already signed-in local desktop clients strictly over their official local interfaces.

---

## Key Capabilities

1. **6-Direction Real-Time Orchestration Across Native Desktop Sessions**:
   - **Claude (`claude`)**: Bridges through `ccdt` CLI (supporting both local and remote containerized `CC Desk` servers) for `sessions`, `status`, `logs`, `-p --bg`, `tell` (mid-turn steer), `stop` (interrupt), `wait`, and `approve` / `deny` / `answer`.
   - **Codex (`codex`)**: Uses a zero-dependency RFC 6455 loopback WebSocket client (verifying `Sec-WebSocket-Accept`, rejecting masked server frames, non-zero RSV bits, reserved opcodes, and invalid UTF-8, capping single and fragmented frames at 32 MiB, and refusing non-loopback hosts) to connect to a shared `codex app-server` (default `ws://127.0.0.1:4591`) attached to `ChatGPT.app`. Supports native `turn/steer` (falling back to `turn/start` only when the thread is not active) and `turn/interrupt`. Ships with [`bin/codex-desktop-shared`](./bin/codex-desktop-shared) to launch the shared engine and attach Codex Desktop with scrubbed proxy variables.
   - **Antigravity (`agy`)**: Supports both **Antigravity Desktop** (`daemon/hub_*.json`) and **Antigravity CLI** (`~/.gemini/antigravity-cli/daemon/cli_*.json` + read-only SQLite and `brain/`). Rejects symlinks, verifies live PIDs and loopback hosts, calls `product.v1.ConversationService` via a proxy-bypassing `DIRECT_AGENT` (rejecting 3xx redirects, capping responses at 8 MiB, redacting CSRF tokens on error), merges Desktop and CLI sessions with `source: "desktop" | "cli"` and `cwd` filtering, and reads bounded tails of `transcript.jsonl` with realpath containment. Idle follow-ups use `agy -r` with graceful child termination on server shutdown.
2. **Honest Capability Boundaries**:
   - `claude` and `codex` support true mid-turn `agent_steer` and `agent_interrupt`.
   - Antigravity Desktop and interactive CLI `ConversationService` do not expose external mid-turn steer or cancel RPCs for externally running turns: when a target UI or interactive CLI conversation is `RUN_STATE_RUNNING`, `agent_steer` and `agent_interrupt` return explicit, honest boundary responses rather than faking success; bridge-launched `agy` resume jobs support immediate cancellation and re-dispatch.
3. **Anti-Loop, Idempotency & Per-Session Serialization**:
   - `--caller` removes the calling agent from its own tool enum and enforces hard runtime self-dispatch blocking (`Blocked self-dispatch`).
   - Outbound messages carry `[agent-mesh caller=<c> hop=<n>]` markers (covering `agent_send`, `agent_steer`, and `agent_answer` to `codex`/`agy`) and hard-stop relay chains exceeding `maxHops` (default `2`).
   - Built-in per-session write mutex and optional `idempotency_key` receipt cache (`delivery_id`) prevent double-dispatch on retries; `agent_send` waits outside the lock and `agent_interrupt` bypasses the write queue so emergency stops are never blocked.
4. **Strict Input Validation & Layered Redaction**:
   - Validates `session_id`, `turn_id`, `model`, and `effort` against control characters, leading-dash CLI flag injection, and `..` traversal; places a POSIX `--` option delimiter before all `ccdt` positional arguments; enforces a 128 KiB prompt byte limit.
   - Scrubs common API keys, Bearer tokens, structured sensitive keys (`csrfToken`, `authorization`, `apiKey`, etc.), and private key blocks from all tool outputs and error strings, redacting CSRF tokens before HTTP error truncation; supports configurable `redactLoopbackPorts` and automatically redacts local `.codex`/`.claude` config paths for `caller=claude`.

---

## Capability Matrix

| Tool | Claude (`ccdt`) | Codex Desktop (`app-server`) | Antigravity (`Antigravity.app` + `agy`) |
| :--- | :--- | :--- | :--- |
| `agent_list` | `ccdt sessions --all` | `thread/list` | Dual-source Desktop + CLI `ListConversations` + read-only SQLite + `cwd` filter |
| `agent_read` | `status` + `logs` + `git diff --stat` | `thread/read` + `turns/list` + `git diff --stat` | Desktop / CLI `GetConversation` + tail `transcript.jsonl` + `git diff --stat` |
| `agent_send` | `ccdt -p --bg` (new or `--session`) | `thread/start` / `resume` + `turn/start` | Desktop `CreateConversation` / idle `agy -r` (CLI-only resume supported) |
| `agent_steer` | Native mid-turn (`ccdt tell`) | Native mid-turn (`turn/steer`, idle fallback `turn/start`) | Managed resume cancel+re-dispatch; honest UI & interactive CLI boundary when running |
| `agent_interrupt` | Native stop (`ccdt stop`) | Native stop (`turn/interrupt`) | Managed resume `SIGTERM -> SIGKILL`; honest UI & interactive CLI notice |
| `agent_wait` | `ccdt wait --timeout` | Polls `active_turn_id` and approval flags | Polls `runState` and managed CLI state |
| `agent_answer` | Native `approve` / `deny` / `answer` | Delivered via `turn/steer` or next turn (modal approvals require UI click) | Delivered via idle resume turn |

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

## Client Setup

### 1. Start the Shared Codex Desktop Engine (macOS)

```bash
chmod +x ~/.local/share/agent-mesh-mcp/bin/codex-desktop-shared
~/.local/share/agent-mesh-mcp/bin/codex-desktop-shared
~/.local/share/agent-mesh-mcp/bin/codex-desktop-shared --status
```

### 2. Mount on Each Agent Host (with its own `--caller`)

> Note: MCP clients spawn `node` directly from an argv array without a shell, so `~` is **not** expanded. Always use a real absolute path in JSON/TOML config files (e.g., `/ABSOLUTE/PATH/TO/agent-mesh-mcp/server.mjs`). The shell commands below use `"$HOME/..."` which expands to an absolute path before registration.

- **Claude Code (`ccdt`)**:
  ```bash
  ccdt mcp add agent-mesh -- node "$HOME/.local/share/agent-mesh-mcp/server.mjs" --caller claude
  ```
  Append `--ccdt-server <profile>` if you manage multiple `ccdt` profiles. See [`adapters/claude-ccdt.example.json`](./adapters/claude-ccdt.example.json).

- **Codex (`~/.codex/config.toml`)**: See [`adapters/codex.example.toml`](./adapters/codex.example.toml) (`--caller codex`).

- **Antigravity (`agy`)**:
  ```bash
  agy mcp add agent-mesh -- node "$HOME/.local/share/agent-mesh-mcp/server.mjs" --caller agy
  ```
  See [`adapters/antigravity.example.json`](./adapters/antigravity.example.json).

- **Optional Skill Template**: Copy [`skill/SKILL.md`](./skill/SKILL.md) into any compatible skills directory for standardized cross-agent prompting.

---

## Configuration & Environment Variables

Load an optional config file via `--config <path>` or `AGENT_MESH_CONFIG`. When neither is specified, `agent-mesh-mcp` automatically loads a sibling `config.json` next to `server.mjs` (seeded and preserved across upgrades by `npm run deploy`), falling back to built-in defaults. Precedence: **CLI flags > environment variables > config file > defaults**.

| Key | Type | Default | Env Override | Description |
|---|---|---|---|---|
| `caller` | `string` | `"manual"` | `AGENT_MESH_CALLER` | Calling host identity: `claude`, `codex`, `agy`, or `manual` |
| `maxHops` | `integer` | `2` | `AGENT_MESH_MAX_HOPS` | Maximum cross-agent relay hop depth (`1`–`5`) |
| `ccdtBin` | `string` | `"ccdt"` | `AGENT_MESH_CCDT_BIN` | Executable path or command name for `ccdt` |
| `ccdtServer` | `string` | `""` | `AGENT_MESH_CCDT_SERVER` | Optional `ccdt --server` profile name (empty uses `ccdt` default) |
| `codexWsUrl` | `string` | `"ws://127.0.0.1:4591"` | `AGENT_MESH_CODEX_WS_URL` | Loopback WebSocket URL for shared `codex app-server` (loopback-only) |
| `codexSockPath` | `string` | `"~/.codex/app-server-control/app-server-control.sock"` | `AGENT_MESH_CODEX_SOCK` | Fallback Unix domain socket path |
| `codexBin` | `string` | `""` | `AGENT_MESH_CODEX_BIN` | Optional `codex` binary path override |
| `agyBin` | `string` | `"agy"` | `AGENT_MESH_AGY_BIN` | Executable path or command name for `agy` CLI |
| `agyAppDataDir` | `string` | `"~/.gemini/antigravity"` | `AGENT_MESH_AGY_DATA_DIR` | Antigravity Desktop data directory |
| `agyCliDataDir` | `string` | `"~/.gemini/antigravity-cli"` | `AGENT_MESH_AGY_CLI_DATA_DIR` | Antigravity CLI data directory (empty disables CLI discovery) |
| `defaultWaitSec` | `integer` | `45` | — | Default wait duration in seconds for `agent_wait` |
| `maxWaitSec` | `integer` | `120` | — | Hard upper wait cap in seconds |
| `rpcTimeoutMs` | `integer` | `20000` | — | Per-RPC / subprocess timeout in milliseconds |
| `idempotencyTtlMs` | `integer` | `300000` | — | TTL in milliseconds for `idempotency_key` deduplication cache |
| `redactLoopbackPorts` | `array` | `[]` | `AGENT_MESH_REDACT_PORTS` | Comma-separated loopback ports to scrub from tool outputs |

---

## Security & Architecture Notes

`agent-mesh-mcp` is **not a reverse proxy**. It never reads, copies, or forwards OAuth tokens or cookies between providers and never patches official binaries. See [`SECURITY.md`](./SECURITY.md) for the full threat model and safety controls.
