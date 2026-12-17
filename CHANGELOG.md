# Changelog

All notable changes to `agent-mesh-mcp` are documented in this file.

## [0.2.0] - 2026-12-17

### Added
- Standalone zero-dependency repository layout with `src/config.mjs`, `src/ws-client.mjs`, `src/delivery-store.mjs`, and `src/adapters/agy-store.mjs`.
- Per-session write serialization mutex and TTL-bounded `idempotency_key` deduplication (`delivery_id` receipts) for `agent_send` and `agent_steer`.
- RFC 6455 strict frame validation (accept digest, masked server frame / RSV / reserved opcode / control-frame / UTF-8 checks), 32 MiB cap, and loopback-only enforcement in `src/ws-client.mjs`.
- Strict validation for `session_id`, `turn_id`, `model`, `effort`, `ccdtServer`, unknown tool arguments, POSIX `--` argument barriers on `ccdt`, structured sensitive-key redaction, and 128 KiB prompt cap.
- Bounded 2 MiB tail reading with `realpath` containment for Antigravity `transcript.jsonl`, symlink rejection on `daemon/hub_*.json`, 3xx redirect rejection, pre-truncation CSRF redaction, and shutdown-safe `SIGTERM -> SIGKILL` child management.
- De-personalized `bin/codex-desktop-shared` launcher with proxy scrubbing, name-only `--status` reporting, exact UID/binary/token matching on `--restart-all`, and `0600` `O_NOFOLLOW` XDG state logs with 2 MiB rotation.
- Transactional per-entry staged installer (`scripts/install.mjs` with `--dry-run`, canonical overlap guards, recursive payload validation, and rollback), automatic sibling `config.json` loading, quality gate (`scripts/check.mjs`), zero-privacy scanner (`scripts/privacy-scan.mjs`), bilingual docs (`README.md` / `README.en.md`), client adapter templates, skill file, and GitHub Actions CI.

## [0.1.0] - 2026-12-17

### Added
- Initial 3-way local MCP bridge connecting Claude Code (`ccdt`), Codex Desktop (`app-server`), and Google Antigravity Desktop with 7 unified tools, self-dispatch blocking, and hop-count limiting.
