# Security Policy

## Threat Model & Core Guarantees

`agent-mesh-mcp` is a strictly local MCP orchestration server intended for single-user developer workstations. It adheres to the following security invariants:

1. **Zero Credential Extraction or Reverse Proxying**:
   - Never reads provider OAuth tokens, cookies, Keychain entries, or `~/.codex/auth.json`.
   - Never issues direct HTTPS requests to Anthropic, OpenAI, or Google cloud endpoints.
   - Delegates strictly to your locally installed, already signed-in official clients (`ccdt`, `codex app-server`, `Antigravity.app` / `agy`).
2. **Loopback-Only Transport Boundaries**:
   - Codex WebSocket URLs are restricted to loopback (`ws://127.0.0.1`, `ws://localhost`, `ws://[::1]`) or local Unix domain sockets; non-loopback targets are rejected before opening a socket.
   - RFC 6455 `Sec-WebSocket-Accept` handshake digests are verified; masked server frames, non-zero RSV bits, reserved opcodes, fragmented or >125-byte control frames, malformed close frames (1-byte payloads, invalid close codes, invalid UTF-8 close reasons), and invalid UTF-8 text frames are rejected; single and fragmented frames are capped at 32 MiB.
   - Antigravity `ConversationService` calls use a direct `http.Agent` bound to `127.0.0.1`, reject 3xx redirects, reject symlinked `daemon/` directories and read `hub_*.json` (Desktop, `<agyAppDataDir>`) and `cli_*.json` (CLI, `<agyCliDataDir>`, opt-out via empty `agyCliDataDir` / `AGENT_MESH_AGY_CLI_DATA_DIR`) strictly via `O_NOFOLLOW` + same-fd `fstat`, cap responses at 8 MiB, redact CSRF tokens from full error bodies before truncation, and omit raw payload snippets on JSON parse errors.
3. **Input Validation & Injection Prevention**:
   - All subprocess invocations use `execFile` / `spawn` with explicit argument arrays (zero shell interpolation).
   - `session_id`, `turn_id`, `model`, `effort`, and `ccdtServer` reject NUL/control characters, `..` traversal, and leading `-` characters; all `ccdt` subcommands place fixed options before a POSIX `--` delimiter so user prompts, reasons, and answers cannot inject CLI flags.
   - Transcript reads enforce `realpath` containment within `<agyAppDataDir>/brain/` and `<agyCliDataDir>/brain/` (plus read-only `conversation_summaries.db` reads in both data directories, with pre-truncation redaction of stored titles/previews) and cap tail reads at 2 MiB. Set `agyCliDataDir` / `AGENT_MESH_AGY_CLI_DATA_DIR` to `""` to disable CLI discovery and reads completely.
4. **Anti-Loop & Output Redaction**:
   - Self-dispatch is blocked in both the MCP schema and runtime guard (`--caller`).
   - Cross-agent relay chains are bounded by `[agent-mesh caller=<c> hop=<n>]` (covering `agent_send`, `agent_steer`, and turn-dispatched `agent_answer` to `codex`/`agy`; `agent_answer` to `claude` replies directly to an existing `ccdt` approval/question prompt without spawning a new relay turn) with configurable `maxHops` (default `2`, max `5`).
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
