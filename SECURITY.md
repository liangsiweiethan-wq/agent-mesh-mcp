# Security Policy

## Threat Model & Core Guarantees

`agent-mesh-mcp` is a strictly local MCP orchestration server intended for single-user developer workstations. It adheres to the following security invariants:

1. **Zero Credential Extraction or Reverse Proxying**:
   - Never reads provider OAuth tokens, cookies, Keychain entries, or `~/.codex/auth.json`.
   - Never issues direct HTTPS requests to provider cloud endpoints.
   - Delegates strictly to your locally installed, already signed-in official clients (`ccdt`, `codex app-server`, `Antigravity.app` / `agy`, `dsh`, `pi`, `zcode`, `kimi`).
2. **Loopback-Only Transport Boundaries**:
   - Codex WebSocket URLs are restricted to loopback (`ws://127.0.0.1`, `ws://localhost`, `ws://[::1]`) or local Unix domain sockets; non-loopback targets are rejected before opening a socket.
   - RFC 6455 `Sec-WebSocket-Accept` handshake digests are verified; masked server frames, non-zero RSV bits, reserved opcodes, fragmented or >125-byte control frames, malformed close frames (1-byte payloads, invalid close codes, invalid UTF-8 close reasons), and invalid UTF-8 text frames are rejected; single and fragmented frames are capped at 32 MiB.
   - Antigravity `ConversationService` calls use a direct `http.Agent` bound to `127.0.0.1`, reject 3xx redirects, reject symlinked `daemon/` directories and read `hub_*.json` (Desktop, `<agyAppDataDir>`) and `cli_*.json` (CLI, `<agyCliDataDir>`, opt-out via empty `agyCliDataDir` / `AGENT_MESH_AGY_CLI_DATA_DIR`) strictly via `O_NOFOLLOW` + same-fd `fstat`, cap responses at 8 MiB, redact CSRF tokens from full error bodies before truncation, and omit raw payload snippets on JSON parse errors.
3. **Input Validation & Injection Prevention**:
   - All subprocess invocations use `execFile` / `spawn` with explicit argument arrays (zero shell interpolation).
   - `session_id`, `turn_id`, `model`, `effort`, `profile`, `dshHeadlessProfile`, and `ccdtServer` reject NUL/control characters, `..` traversal, and leading `-` characters; `profile`, `dshHeadlessProfile`, and `piProfiles` keys additionally reject `/`, `:`, and prototype-pollution keys (`__proto__`, `constructor`, `prototype`); all `ccdt` subcommands place fixed options before a POSIX `--` delimiter; `dsh` receives task prompts over stdin (`-`); `zcode` and `kimi` pass prompts via `--prompt=<text>` option-value binding (capped at 64 KiB to avoid Linux `MAX_ARG_STRLEN` / `E2BIG` errors; note that argv-bound prompts are briefly visible in local `ps` listings on multi-user systems, so avoid embedding secrets in prompts and pass file paths for large inputs).
   - All local SQLite reads (`agy`, `dsh`, `zcode`, `kimicode`) perform pre-open verification via `O_NOFOLLOW | O_NONBLOCK` + `fstat` + `realpath` containment (rejecting symlinks and FIFOs without blocking) before `node:sqlite` opens the database read-only by path with `PRAGMA query_only = ON` and `PRAGMA busy_timeout = 1000` (note that `node:sqlite` accepts a filesystem path rather than an fd), and use indexed lookups on large databases (`zcode` `<dataDir>/db/db.sqlite` `message_session_sequence_idx` / `part_session_message_sequence_idx`, `kimicode` `session_summary_recent`).
   - File reads (`agy` `transcript.jsonl`, `pi` `sessions/*.jsonl`, `kimicode` `wire.jsonl`) enforce `realpath` containment within their configured data roots, reject non-regular files and FIFOs via `O_NOFOLLOW | O_NONBLOCK`, cap tail reads at 2 MiB, redact secrets before truncation/slicing (including streaming stdout/stderr buffers), and decode Pi/CLI JSONL with `StringDecoder('utf8')` strictly on LF (`\n`) boundaries so split multi-byte UTF-8 chunks and U+2028/U+2029 characters inside JSON strings cannot corrupt framing.
   - External active locks (`dsh` 0-byte `flock(2)` `session.lock` probed via `lsof -w` on macOS / `/proc/locks` fast-path + authoritative VFS `flock -n` on Linux for btrfs/overlayfs safety, `zcode` `session_runtime_presence` + live PID check, `kimicode` `locks/sessions/<id>.lock` `O_NOFOLLOW | O_NONBLOCK` + live PID check) fail closed on active holders, symlinks, malformed metadata, or probe failures rather than launching concurrent writers on an active session. Persistent Pi RPC children are bounded by idle TTL (5 min) and an LRU client cap (8). Set `agyCliDataDir` / `AGENT_MESH_AGY_CLI_DATA_DIR` to `""` to disable Antigravity CLI discovery and reads completely.
   - **Autonomous headless approval posture**: Dispatches to `dsh` (`--approval-policy never`), `zcode` (`--mode yolo`), `kimicode` (non-interactive `--prompt` print mode), and `pi` (`--mode rpc`) execute tools autonomously without interactive TUI approval prompts; `agent_answer(approve/deny)` on those targets sends a follow-up turn rather than gating mid-turn tool approvals. Run `agent-mesh-mcp` only between trusted local agents under your OS user.
4. **Anti-Loop & Output Redaction**:
   - Self-dispatch is blocked in both the MCP schema and runtime guard (`--caller`).
   - Cross-agent relay chains are bounded by `[agent-mesh caller=<c> hop=<n>]` (covering `agent_send`, `agent_steer`, and turn-dispatched `agent_answer` to all non-`claude` targets: `codex`, `agy`, `dsh`, `pi`, `zcode`, `kimicode`; `agent_answer` to `claude` replies directly to an existing `ccdt` approval/question prompt without spawning a new relay turn) with configurable `maxHops` (default `2`, max `5`).
   - All tool outputs and error strings pass through `scrubDeep`, redacting structured sensitive object keys (`csrfToken`, `x-antigravity-csrf-token`, `authorization`, `apiKey`, `secret`, `password`, etc.), serialized JSON secret values, common API keys, Bearer tokens, private keys, optional `redactLoopbackPorts`, and (for `caller=claude`) local `.codex`/`.claude` config paths.
5. **Helper Launcher Hardening (`bin/codex-desktop-shared`)**:
   - Writes logs under a private `0700` state directory (`${XDG_STATE_HOME:-$HOME/.local/state}/agent-mesh-mcp/`) with `O_NOFOLLOW`, `0600` permissions, and regular-file UID ownership checks (without mutating permissions on pre-existing custom log directories).
   - `--restart-all` reads real kernel process argument vectors (`KERN_PROCARGS2` on macOS, `/proc/<pid>/cmdline` on Linux) for processes owned by the current UID, verifying exact bundled `codex` executable identity, exact `app-server` subcommand position, and exact `--listen <ws_url>` tokens before signaling (refusing to signal when argv boundaries cannot be read).
   - `--status` reports only leaked proxy variable names (never values).

## Local Trust Boundary Note

- When running `bin/codex-desktop-shared`, `codex app-server` listens on `ws://127.0.0.1:4591` (loopback only). Any local process running under your OS user can reach local loopback sockets; run this only on trusted single-user machines.
- Keep cross-agent orchestration human-driven and low-frequency to stay within normal official client usage patterns.

## Reporting a Vulnerability

Please report security issues privately through GitHub Security Advisories on this repository rather than opening a public issue with sensitive details.
