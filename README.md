# Agent Mesh MCP (`agent-mesh-mcp`)

[English](./README.en.md) | [Security Policy](./SECURITY.md) | [Changelog](./CHANGELOG.md) | [MIT License](./LICENSE)

面向 **Claude Code (`ccdt` / CC Desk)**、**Codex Desktop (`ChatGPT.app` / `codex app-server`)**、**Google Antigravity (`Antigravity.app` + `agy` CLI)**、**DeepSeek Harness (`dsh`)**、**Pi Coding Agent (`pi`)**、**ZCode (`zcode`)** 与 **Kimi Code (`kimi`)** 的**零外部 npm 依赖** 7 端全双向实时互控 MCP 服务端（v0.4.0）。

纯 Node.js `>= 24.0.0` 内置模块构建（`node:http`、`node:sqlite`、`node:child_process`、`node:crypto`），**不做反代借壳、不抽取或转发任何账号凭据、不修补官方二进制文件**，只通过各端本地官方接口完成实时查看、派活、盘中插话（`steer`）、急停（`interrupt`）与审批回复。

---

## 核心特性

1. **7 端全双向实时互通，覆盖原生桌面、RPC 与 CLI 会话**：
   - **Claude (`claude`)**：对接 `ccdt` CLI（支持本地与远端容器化 `CC Desk` 服务端），覆盖 `sessions`、`status`、`logs`、`-p --bg`、`tell`（盘中插话）、`stop`（急停）、`wait`、`approve` / `deny` / `answer`。
   - **Codex (`codex`)**：内置零依赖 RFC 6455 环回 WebSocket 客户端（严格帧与 UTF-8 校验、32 MiB 上限、仅允许环回/Unix Socket），直连共享 `codex app-server`（默认 `ws://127.0.0.1:4591`），与附着的 `ChatGPT.app` 共用线程，支持原生 `turn/steer` 与 `turn/interrupt`。附带 [`bin/codex-desktop-shared`](./bin/codex-desktop-shared)。
   - **Antigravity (`agy`)**：同时支持 **Antigravity Desktop**（`daemon/hub_*.json`）与 **Antigravity CLI**（`daemon/cli_*.json`），拒绝软链、校验存活 PID 与环回地址，经代理旁路 `DIRECT_AGENT` 直连 `product.v1.ConversationService`，配合只读 SQLite 与有界 `transcript.jsonl` 尾部读取完成双源合并与续聊。
   - **DeepSeek Harness (`dsh`)**：只读查询 `~/.dsh/session-index.sqlite`（`persisted_sessions` + `persisted_docs`）并按平台探测 0 字节 `flock(2)` `session.lock` 占用（探测失败自动 fail-closed）；派活通过 `dsh --profile <headlessProfile> --json --approval-policy never -` 经 stdin 递送任务（自主执行模式），避免长文本与前导 `-` 参数注入。
   - **Pi Coding Agent (`pi`)**：支持默认 `~/.pi/agent` 与通用 `piProfiles` 多隔离环境（所有工具均支持可选 `profile` 参数）；原生常驻 `pi --mode rpc` 子进程（带空闲 TTL 与 LRU 回收、异常退出墓碑保留）支持真正盘中 `steer`、`follow_up`、`abort` 与 `agent_settled` 精准等待，并严格采用 `StringDecoder('utf8')` + LF-only JSONL 帧解析。
   - **ZCode (`zcode`)**：严格走索引只读查询 `~/.zcode/cli/db/db.sqlite`（`message_session_sequence_idx` / `part_session_message_sequence_idx`，兼容数 GB 级大库）并结合 `session_runtime_presence` + PID 存活检测实现外部活跃会话 fail-closed；通过 `node <zcode.cjs> --prompt=<text> --mode yolo --json` 自主派发（argv 上限 64 KiB，多用户机器上 `ps` 可见）。
   - **Kimi Code (`kimicode`)**：只读查询 `~/.kimi-code/database/session-index-v5.sqlite`（`session_summary.updated_at` 索引）与有界尾读 `wire.jsonl`，检测 `locks/sessions/<id>.lock` 存活 PID；通过 `kimi --output-format stream-json --prompt=<text>` 自主派发（argv 上限 64 KiB，多用户机器上 `ps` 可见）。
2. **明确诚实的能力边界**：
   - `claude`、`codex` 与 `pi`（受管 RPC 会话）支持真正的盘中实时 `agent_steer` 与 `agent_interrupt`。
   - `agy`（桌面 UI / 交互式终端）、`dsh`、`zcode`、`kimicode` 的外部运行中会话不假报成功：检测到外部锁或 `RUN_STATE_RUNNING` 时明确返回边界说明；对本桥启动的受管无头子进程均支持 `SIGTERM -> SIGKILL` 即时急停与取消重派。
3. **防循环、防重发与写串行化**：
   - 启动时通过 `--caller` 隐藏自身目标并在运行时硬拦截自调用（`Blocked self-dispatch`）。
   - 跨端消息自动写入 `[agent-mesh caller=<c> hop=<n>]` 接力标签，超过 `maxHops`（默认 `2`）直接阻断。
   - 内置每会话写串行锁与 `idempotency_key` 去重缓存（`delivery_id`）；`agent_send` 等待阶段在锁外执行，且 `agent_interrupt` 绕过写队列以确保急停即时响应。
4. **安全输入校验与分层脱敏**：
   - 严格校验 `session_id`、`turn_id`、`model`、`effort`、`profile`、`dshHeadlessProfile` 与 `piProfiles` 键名（拒绝原型污染键、控制字符、前导 `-` 参数注入、`/` 路径分隔与 `..` 路径穿越），限制单次 `prompt` 上限 128 KiB（argv 传参端 `zcode`/`kimicode` 上限 64 KiB）。
   - 所有只读 SQLite 在打开前均执行 `O_NOFOLLOW` + `fstat` + `realpath` 校验，再由 `node:sqlite` 以 `readOnly: true`、`PRAGMA query_only = ON` 与 `busy_timeout = 1000` 打开；所有 JSONL 读取施加 `realpath` 边界校验与 2 MiB 有界尾读；流式缓冲区与输出先脱敏再截断，并全量经 `scrubDeep` 过滤。

---

## 能力矩阵

| 能力 | `claude` | `codex` | `agy` | `dsh` | `pi` | `zcode` | `kimicode` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `agent_list` | `ccdt sessions --all` | `thread/list` | Desktop + CLI 双源 | 只读 SQLite | 多 profile JSONL 扫描 | 只读 SQLite + 在线表 | 只读 SQLite + 锁检测 |
| `agent_read` | `status` + `logs` | `thread/read` + `turns/list` | RPC + `transcript.jsonl` | 只读 `persisted_docs` | 有界尾读 `.jsonl` | 索引查 `message`/`part` | 有界尾读 `wire.jsonl` |
| `agent_send` | `ccdt -p --bg` | `thread/start` + `turn/start` | RPC / 空闲 `agy -r` | `dsh --profile headless` | 常驻 `--mode rpc` | `zcode.cjs --prompt=` | `kimi --prompt=` |
| `agent_steer` | 原生 `ccdt tell` | 原生 `turn/steer` | 受管取消重派 / 诚实边界 | 受管取消重派 / 锁保护 | 原生 RPC `steer` | 受管取消重派 / 在线保护 | 受管取消重派 / 锁保护 |
| `agent_interrupt` | 原生 `ccdt stop` | 原生 `turn/interrupt` | 受管 `SIGTERM->SIGKILL` | 受管 `SIGTERM->SIGKILL` | 原生 RPC `abort` | 受管 `SIGTERM->SIGKILL` | 受管 `SIGTERM->SIGKILL` |
| `agent_wait` | `ccdt wait` | 轮询 `active_turn_id` | 轮询 `runState` | 进程退出 / 锁释放 | RPC `agent_settled` | 进程退出 / 在线释放 | 进程退出 / 锁释放 |
| `agent_answer` | 原生审批 / 回答 | `turn/steer` / 下一轮 | 空闲续聊递送 | 续聊递送 | RPC `steer` / `prompt` | 续聊递送 | 续聊递送 |

---

## 快速安装与部署

```bash
# 1. 运行语法、400 行上限、不安全接口与文档一致性检查
npm run check

# 2. 运行全部单元与 MCP 协议契约测试
npm test

# 3. 运行零隐私与残留产物扫描
npm run privacy-check

# 4. 预演部署（不改磁盘）
node scripts/install.mjs --dry-run

# 5. 带回滚的事务式分项替换部署至 ~/.local/share/agent-mesh-mcp（保留已有 config.json）
npm run deploy
```

> 运行要求：**macOS / Linux**，Node.js `>= 24.0.0`（依赖内置 `node:sqlite`）。

---

## 7 端接入指南

> 注意：MCP 客户端通过 argv 数组直接启动 `node`，**不经过 Shell 展开 `~`**。在 JSON / YAML / TOML 配置文件中请务必填写真实绝对路径（例如 `/ABSOLUTE/PATH/TO/agent-mesh-mcp/server.mjs`）；命令行示例中的 `"$HOME/..."` 会由当前 Shell 展开。

- **Claude Code (`ccdt`)**：`ccdt mcp add agent-mesh -- node "$HOME/.local/share/agent-mesh-mcp/server.mjs" --caller claude`（示例见 [`adapters/claude-ccdt.example.json`](./adapters/claude-ccdt.example.json)）。
- **Codex (`~/.codex/config.toml`)**：先运行 `~/.local/share/agent-mesh-mcp/bin/codex-desktop-shared`，再按 [`adapters/codex.example.toml`](./adapters/codex.example.toml) 配置 `--caller codex`。
- **Antigravity (`agy`)**：`agy mcp add agent-mesh -- node "$HOME/.local/share/agent-mesh-mcp/server.mjs" --caller agy`（示例见 [`adapters/antigravity.example.json`](./adapters/antigravity.example.json)）。
- **DeepSeek Harness (`~/.dsh/cordis.patch.yml`)**：经 `@deepseek-ai/dsh-mcp-client` 挂载 `--caller dsh`，示例见 [`adapters/dsh.example.yml`](./adapters/dsh.example.yml)。
- **Pi Coding Agent (`~/.pi/agent/mcp.json`)**：按 [`adapters/pi.example.json`](./adapters/pi.example.json) 挂载 `--caller pi`；如需多隔离环境，在本地 `config.json` 中配置 `piProfiles` 并传 `profile` 参数。
- **ZCode (`~/.zcode/cli/config.json`)**：在 `mcp.servers` 中按 [`adapters/zcode.example.json`](./adapters/zcode.example.json) 挂载 `--caller zcode`。
- **Kimi Code (`~/.kimi-code/mcp.json`)**：在 `mcpServers` 中按 [`adapters/kimicode.example.json`](./adapters/kimicode.example.json) 挂载 `--caller kimicode`。
- **可选技能模板**：[`skill/SKILL.md`](./skill/SKILL.md) 可放入任意客户端技能目录，统一 7 端指挥约定。

---

## 配置项与环境变量

可通过 `--config <path>` 或 `AGENT_MESH_CONFIG` 加载指定配置文件；均未指定时自动读取 `server.mjs` 同级 `config.json`（由 `npm run deploy` 预置并升级保留）。优先级：**CLI 参数 > 环境变量 > 配置文件 > 默认值**。

| 配置键 | 类型 | 默认值 | 环境变量 | 说明 |
|---|---|---|---|---|
| `caller` | `string` | `"manual"` | `AGENT_MESH_CALLER` | 调用端身份：`claude` / `codex` / `agy` / `dsh` / `pi` / `zcode` / `kimicode` / `manual` |
| `maxHops` | `integer` | `2` | `AGENT_MESH_MAX_HOPS` | 跨端接力最大跳数（`1`–`5`） |
| `ccdtBin` | `string` | `"ccdt"` | `AGENT_MESH_CCDT_BIN` | `ccdt` 可执行文件路径或命令名 |
| `ccdtServer` | `string` | `""` | `AGENT_MESH_CCDT_SERVER` | 可选 `ccdt --server` 配置名（留空使用默认服务端） |
| `codexWsUrl` | `string` | `"ws://127.0.0.1:4591"` | `AGENT_MESH_CODEX_WS_URL` | 共享 `codex app-server` 环回 WebSocket 地址（仅允许环回） |
| `codexSockPath` | `string` | `"~/.codex/app-server-control/app-server-control.sock"` | `AGENT_MESH_CODEX_SOCK` | 备选 Unix Socket 路径 |
| `codexBin` | `string` | `""` | `AGENT_MESH_CODEX_BIN` | 可选 `codex` 可执行文件路径覆盖 |
| `agyBin` | `string` | `"agy"` | `AGENT_MESH_AGY_BIN` | `agy` CLI 可执行文件路径或命令名 |
| `agyAppDataDir` | `string` | `"~/.gemini/antigravity"` | `AGENT_MESH_AGY_DATA_DIR` | Antigravity Desktop 数据目录 |
| `agyCliDataDir` | `string` | `"~/.gemini/antigravity-cli"` | `AGENT_MESH_AGY_CLI_DATA_DIR` | Antigravity CLI 数据目录（留空可禁用 CLI 发现） |
| `dshBin` | `string` | `"dsh"` | `AGENT_MESH_DSH_BIN` | `dsh` CLI 可执行文件路径或命令名 |
| `dshDataDir` | `string` | `"~/.dsh"` | `AGENT_MESH_DSH_DATA_DIR` | DeepSeek Harness 数据目录 |
| `dshHeadlessProfile` | `string` | `"headless"` | `AGENT_MESH_DSH_HEADLESS_PROFILE` | `dsh --profile` 无头派活配置名 |
| `piBin` | `string` | `"pi"` | `AGENT_MESH_PI_BIN` | `pi` CLI 可执行文件路径或命令名 |
| `piAgentDir` | `string` | `"~/.pi/agent"` | `AGENT_MESH_PI_AGENT_DIR` | Pi 默认 `PI_CODING_AGENT_DIR` 目录 |
| `piProfiles` | `object` | `{}` | `AGENT_MESH_PI_PROFILES` | 多环境映射 `{ "<name>": { "bin": "...", "agentDir": "..." } }`（环境变量支持 JSON） |
| `zcodeBin` | `string` | `""` | `AGENT_MESH_ZCODE_BIN` | `zcode` / `zcode.cjs` 可执行路径（留空自动探测常见安装路径） |
| `zcodeDataDir` | `string` | `"~/.zcode/cli"` | `AGENT_MESH_ZCODE_DATA_DIR` | ZCode CLI 数据目录（含 `db/db.sqlite`） |
| `kimiBin` | `string` | `"kimi"` | `AGENT_MESH_KIMI_BIN` | `kimi` CLI 可执行文件路径或命令名 |
| `kimiDataDir` | `string` | `"~/.kimi-code"` | `AGENT_MESH_KIMI_DATA_DIR` | Kimi Code 数据目录 |
| `defaultWaitSec` | `integer` | `45` | — | `agent_wait` 默认等待秒数 |
| `maxWaitSec` | `integer` | `120` | — | 单次等待最大秒数上限 |
| `rpcTimeoutMs` | `integer` | `20000` | — | 适配器 RPC / CLI 单次调用超时（ms） |
| `idempotencyTtlMs` | `integer` | `300000` | — | `idempotency_key` 幂等去重缓存有效期（ms） |
| `redactLoopbackPorts` | `array` | `[]` | `AGENT_MESH_REDACT_PORTS` | 逗号分隔的本地环回端口列表，命中时输出自动脱敏 |

---

## 设计原则与安全说明

本工具**不是反向代理**，不会读取、复制或转发各家官方客户端的 OAuth Token 或 Cookie，仅在本机以原生协议编排已登录的官方客户端。详细威胁模型与边界见 [`SECURITY.md`](./SECURITY.md)。
