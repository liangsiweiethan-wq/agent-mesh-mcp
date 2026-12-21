# Changelog

All notable changes to `agent-mesh-mcp` are documented in this file.

## [0.4.0] - 2026-12-21

### Added
- **7-Way Bidirectional Orchestration**: Extended supported targets and callers from 3 (`claude`, `codex`, `agy`) to 7 (`claude`, `codex`, `agy`, `dsh`, `pi`, `zcode`, `kimicode`) across all 7 existing MCP tools without breaking tool names.
- **DeepSeek Harness (`dsh`) adapter** (`src/adapters/dsh-store.mjs`, `src/adapters/dsh-adapter.mjs`): Read-only SQLite queries against `~/.dsh/session-index.sqlite` (`persisted_sessions` / `persisted_docs`), `session.lock` fail-closed occupancy checks, and headless dispatch via `dsh --profile <headlessProfile> --json --approval-policy never -` over stdin.
- **Pi Coding Agent (`pi`) adapter** (`src/adapters/pi-store.mjs`, `src/adapters/pi-rpc.mjs`, `src/adapters/pi-adapter.mjs`): Persistent `--mode rpc` child management supporting native mid-turn `steer`, `follow_up`, `abort`, and `agent_settled` waits, strict LF-only JSONL framing, plus generic `piProfiles` multi-environment support and optional `profile` parameter across all 7 tools.
- **ZCode (`zcode`) adapter** (`src/adapters/zcode-store.mjs`, `src/adapters/zcode-adapter.mjs`): Indexed read-only queries against `~/.zcode/cli/db/db.sqlite` (`message_session_sequence_idx` / `part_session_message_sequence_idx`), live `session_runtime_presence` + PID occupancy guards, and `zcode.cjs --prompt=<text> --mode yolo --json` dispatch (64 KiB argv cap).
- **Kimi Code (`kimicode`) adapter** (`src/adapters/kimi-store.mjs`, `src/adapters/kimi-adapter.mjs`): Read-only SQLite index queries (`session-index-v5.sqlite` `updated_at`), bounded `wire.jsonl` tail reads with `realpath` containment, `locks/sessions/<id>.lock` PID checks, and `kimi --output-format stream-json --prompt=<text>` dispatch (64 KiB argv cap).
- **Shared CLI runner & safety utilities** (`src/adapters/cli-utils.mjs`, `src/adapters/cli-job-runner.mjs`, `src/adapters/pi-pool.mjs`): Pre-open `O_NOFOLLOW` + `fstat` read-only SQLite verification, `StringDecoder('utf8')` LF-only streaming decoder, redact-before-slice buffers, spawn-confirmed child lifecycle with `SIGTERM -> SIGKILL` graceful shutdown, pending session-ID alias resolution, interrupt-generation fencing, and idle-TTL/LRU Pi RPC pooling.
- **New config keys, CLI flags & client templates**: Added `dsh*`, `pi*` (including `piProfiles`), `zcode*`, and `kimi*` config/env options, `--dsh-bin`/`--pi-bin`/`--zcode-bin`/`--kimi-bin` CLI flags, and generic example configs under `adapters/`.

## [0.3.1] - 2026-12-19

### Fixed
- Unwrap `{ turnId, item, startedAtMs, completedAtMs }` envelopes returned by Codex `thread/items/list` in `src/adapters/codex-rpc.mjs` so active and interrupted turns no longer collapse into `{ type: "unknown", status: null }`.
- Always fetch live `thread/items/list` details for `inProgress` Codex turns (even when `itemsView: "summary"` already contains a `userMessage`), while preserving the initiating `userMessage` when pushed out of the latest item window and enforcing `max_chars` within a single verbose turn.
- Added structured summaries for Codex `mcpToolCall`, `sleep` (`duration_ms`), `webSearch`, `collabAgentToolCall`, `contextCompaction`, `agentMessage.phase`, and active `reasoning` (`inProgress`) items.

## [0.3.0] - 2026-12-17

### Added
- Dual-source **Antigravity Desktop + Antigravity CLI** (`~/.gemini/antigravity-cli`) support in `src/adapters/agy-client.mjs`, `src/adapters/agy-store.mjs`, `src/adapters/agy-resolver.mjs`, `src/adapters/agy-list.mjs`, and `src/adapters/agy-desktop.mjs`:
  - Discovers live `daemon/cli_*.json` daemons (multi-instance aggregation, symlink-safe `daemon/` check + `O_NOFOLLOW` same-fd reads, PID-verified) alongside `daemon/hub_*.json` and read-only SQLite (`conversation_summaries.db`) + `brain/*/transcript.jsonl`.
  - Merges Desktop and CLI sessions in `agent_list` with `source: "desktop" | "cli"`, paginated multi-workspace `cwd` filtering, partial-error reporting, and unified dual-source running/ambiguity protection.
  - Supports `agent_read`, bounded-timeout `agent_wait` (snapshot-consistent, fail-closed on uncertain live daemon status), idle `agent_send` (`agy -r` with spawn confirmation), interrupt-generation-safe `agent_steer` (preserving `cwd`/`model`), and honest running-state boundary reporting for interactive CLI terminal sessions without requiring `Antigravity.app` to be open.
  - Pre-truncation secret redaction on SQLite titles/previews and modular child-process extraction (`src/adapters/agy-process.mjs`).
- Added `agyCliDataDir` config key (`~/.gemini/antigravity-cli`) and `AGENT_MESH_AGY_CLI_DATA_DIR` environment override, plus modular child-process extraction (`src/adapters/agy-process.mjs`).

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
