# Changelog

All notable changes to `agent-mesh-mcp` are documented in this file.

## [0.2.0] - 2026-12-17

### Added
- Standalone zero-dependency repository layout with `src/config.mjs`, `src/ws-client.mjs`, `src/delivery-store.mjs`, and `src/adapters/agy-store.mjs`.
- Per-session write serialization mutex and TTL-bounded `idempotency_key` deduplication (`delivery_id` receipts) for `agent_send` and `agent_steer`.
- RFC 6455 `Sec-WebSocket-Accept` handshake verification, fragmented-frame 32 MiB byte cap, and loopback-only enforcement in `src/ws-client.mjs`.
- Strict validation for `session_id`, `turn_id`, `model`, `effort`, `ccdtServer`, unknown tool arguments, and 128 KiB prompt cap.
- Bounded 2 MiB tail reading with `realpath` containment for Antigravity `transcript.jsonl`, symlink rejection on `daemon/hub_*.json`, 3xx redirect rejection, and graceful `SIGTERM -> SIGKILL` cleanup on server shutdown.
- De-personalized `bin/codex-desktop-shared` launcher with proxy scrubbing, idempotent `--status`, and 2 MiB log rotation.
- Transactional installer (`scripts/install.mjs` with `--dry-run` and rollback), quality gate (`scripts/check.mjs`), zero-privacy scanner (`scripts/privacy-scan.mjs`), bilingual docs (`README.md` / `README.en.md`), client adapter templates, skill file, and GitHub Actions CI.

## [0.1.0] - 2026-12-17

### Added
- Initial 3-way local MCP bridge connecting Claude Code (`ccdt`), Codex Desktop (`app-server`), and Google Antigravity Desktop with 7 unified tools, self-dispatch blocking, and hop-count limiting.
