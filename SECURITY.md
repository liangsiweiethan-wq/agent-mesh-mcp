# Security Policy

## Threat Model & Core Guarantees

`agent-mesh-mcp` is a strictly local MCP orchestration server intended for single-user developer workstations. It adheres to the following security invariants:

1. **Zero Credential Extraction or Reverse Proxying**:
   - Never reads provider OAuth tokens, cookies, Keychain entries, or `~/.codex/auth.json`.
   - Never issues direct HTTPS requests to Anthropic, OpenAI, or Google cloud endpoints.
   - Delegates strictly to your locally installed, already signed-in official clients (`ccdt`, `codex app-server`, `Antigravity.app` / `agy`).
2. **Loopback-Only Transport Boundaries**:
   - Codex WebSocket URLs are restricted to loopback (`ws://127.0.0.1`, `ws://localhost`, `ws://[::1]`) or local Unix domain sockets; non-loopback targets are rejected before opening a socket.
   - RFC 6455 `Sec-WebSocket-Accept` handshake digests are verified; masked server frames, non-zero RSV bits, reserved opcodes, fragmented or >125-byte control frames, and invalid UTF-8 text frames are rejected; single and fragmented frames are capped at 32 MiB.
   - Antigravity `ConversationService` calls use a direct `http.Agent` bound to `127.0.0.1`, reject 3xx redirects, reject symlinked `hub_*.json` files, cap responses at 8 MiB, and redact CSRF tokens from full error bodies before truncation.
3. **Input Validation & Injection Prevention**:
   - All subprocess invocations use `execFile` / `spawn` with explicit argument arrays (zero shell interpolation).
   - `session_id`, `turn_id`, `model`, `effort`, and `ccdtServer` reject NUL/control characters, `..` traversal, and leading `-` characters; all `ccdt` subcommands place fixed options before a POSIX `--` delimiter so user prompts, reasons, and answers cannot inject CLI flags.
   - Transcript reads enforce `realpath` containment within `<agyAppDataDir>/brain/` and cap tail reads at 2 MiB.
4. **Anti-Loop & Output Redaction**:
   - Self-dispatch is blocked in both the MCP schema and runtime guard (`--caller`).
   - Cross-agent relay chains are bounded by `[agent-mesh caller=<c> hop=<n>]` (including `agent_answer` to `codex`/`agy`) with configurable `maxHops` (default `2`, max `5`).
   - All tool outputs and error strings pass through `scrubDeep`, redacting structured sensitive object keys (`csrfToken`, `x-antigravity-csrf-token`, `authorization`, `apiKey`, `secret`, `password`, etc.), common API keys, Bearer tokens, private keys, optional `redactLoopbackPorts`, and (for `caller=claude`) local `.codex`/`.claude` config paths.
5. **Helper Launcher Hardening (`bin/codex-desktop-shared`)**:
   - Writes logs under a private `0700` state directory (`${XDG_STATE_HOME:-$HOME/.local/state}/agent-mesh-mcp/`) with `O_NOFOLLOW`, `0600` permissions, and regular-file UID ownership checks.
   - `--restart-all` targets only processes owned by the current UID whose executable and exact argv tokens match the bundled `codex` binary, `app-server`, and `--listen <ws_url>`.
   - `--status` reports only leaked proxy variable names (never values).

## Local Trust Boundary Note

- When running `bin/codex-desktop-shared`, `codex app-server` listens on `ws://127.0.0.1:4591` (loopback only). Any local process running under your OS user can reach local loopback sockets; run this only on trusted single-user machines.
- Keep cross-agent orchestration human-driven and low-frequency to stay within normal official client usage patterns.

## Reporting a Vulnerability

Please report security issues privately through GitHub Security Advisories on this repository rather than opening a public issue with sensitive details.
