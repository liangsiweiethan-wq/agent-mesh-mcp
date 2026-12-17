# Security Policy

## Threat Model & Core Guarantees

`agent-mesh-mcp` is a strictly local MCP orchestration server intended for single-user developer workstations. It adheres to the following security invariants:

1. **Zero Credential Extraction or Reverse Proxying**:
   - Never reads provider OAuth tokens, cookies, Keychain entries, or `~/.codex/auth.json`.
   - Never issues direct HTTPS requests to Anthropic, OpenAI, or Google cloud endpoints.
   - Delegates strictly to your locally installed, already signed-in official clients (`ccdt`, `codex app-server`, `Antigravity.app` / `agy`).
2. **Loopback-Only Transport Boundaries**:
   - Codex WebSocket URLs are restricted to loopback (`ws://127.0.0.1`, `ws://localhost`, `ws://[::1]`) or local Unix domain sockets; non-loopback targets are rejected before opening a socket.
   - RFC 6455 `Sec-WebSocket-Accept` handshake digests are verified and both single and fragmented frames are capped at 32 MiB.
   - Antigravity `ConversationService` calls use a direct `http.Agent` bound to `127.0.0.1`, reject 3xx redirects, reject symlinked `hub_*.json` files, cap responses at 8 MiB, and scrub CSRF tokens from all errors.
3. **Input Validation & Injection Prevention**:
   - All subprocess invocations use `execFile` / `spawn` with explicit argument arrays (zero shell interpolation).
   - `session_id`, `turn_id`, `model`, `effort`, and `ccdtServer` reject NUL/control characters, `..` traversal, and leading `-` characters to prevent CLI flag injection.
   - Transcript reads enforce `realpath` containment within `<agyAppDataDir>/brain/` and cap tail reads at 2 MiB.
4. **Anti-Loop & Output Redaction**:
   - Self-dispatch is blocked in both the MCP schema and runtime guard (`--caller`).
   - Cross-agent relay chains are bounded by `[agent-mesh caller=<c> hop=<n>]` with configurable `maxHops` (default `2`, max `5`).
   - All tool outputs and error strings pass through `scrubDeep`, redacting common API keys, Bearer tokens, CSRF tokens, private keys, optional `redactLoopbackPorts`, and (for `caller=claude`) local `.codex`/`.claude` config paths.

## Local Trust Boundary Note

- When running `bin/codex-desktop-shared`, `codex app-server` listens on `ws://127.0.0.1:4591` (loopback only). Any local process running under your OS user can reach local loopback sockets; run this only on trusted single-user machines.
- Keep cross-agent orchestration human-driven and low-frequency to stay within normal official client usage patterns.

## Reporting a Vulnerability

Please report security issues privately through GitHub Security Advisories on this repository rather than opening a public issue with sensitive details.
