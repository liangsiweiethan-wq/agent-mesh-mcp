# Agent Mesh MCP (`agent-mesh-mcp`)

[English](./README.en.md) | [Security Policy](./SECURITY.md) | [Changelog](./CHANGELOG.md) | [MIT License](./LICENSE)

面向 **Claude Code (`ccdt` / CC Desk)**、**Codex Desktop (`ChatGPT.app` / `codex app-server`)** 与 **Google Antigravity (`Antigravity.app` + `agy` CLI)** 的**零外部 npm 依赖**三端 6 向实时互控 MCP 服务端（v0.3.0）。

纯 Node.js `>= 24.0.0` 内置模块构建（`node:http`、`node:sqlite`、`node:child_process`、`node:crypto`），**不做反代借壳、不抽取或转发任何账号凭据、不修补官方二进制文件**，只通过各端本地官方接口完成实时查看、派活、盘中插话（`steer`）、急停（`interrupt`）与审批回复。

---

## 核心特性

1. **三端 6 向互通，共用原生桌面会话**：
   - **Claude (`claude`)**：对接 `ccdt` CLI（支持本地与远端容器化 `CC Desk` 服务端），覆盖 `sessions`、`status`、`logs`、`-p --bg`、`tell`（盘中插话）、`stop`（急停）、`wait`、`approve` / `deny` / `answer`。
   - **Codex (`codex`)**：内置零依赖 RFC 6455 环回 WebSocket 客户端（校验 `Sec-WebSocket-Accept`、拒绝服务端掩码/非零 RSV/保留操作码/非法 UTF-8、32 MiB 帧与分片上限、仅允许环回/Unix Socket），直连共享 `codex app-server`（默认 `ws://127.0.0.1:4591`），与附着的 `ChatGPT.app`（Codex Desktop）共用线程，支持原生 `turn/steer`（盘中插话，仅在非活跃态回退 `turn/start`）与 `turn/interrupt`。附带 [`bin/codex-desktop-shared`](./bin/codex-desktop-shared) 一键拉起共享引擎并以干净代理环境附着桌面端。
   - **Antigravity (`agy`)**：同时支持 **Antigravity Desktop**（`daemon/hub_*.json`）与 **Antigravity CLI**（`~/.gemini/antigravity-cli/daemon/cli_*.json` + 同构 SQLite / `brain/`），拒绝软链、校验存活 PID 与环回地址，经代理旁路 `DIRECT_AGENT` 直连 `product.v1.ConversationService`（拒绝 3xx 重定向、8 MiB 响应上限、错误中自动脱敏 CSRF Token），合并按 `cwd` 过滤并标明 `source: "desktop" | "cli"`；配合只读 `node:sqlite` 与有界尾部 `transcript.jsonl` 读取（realpath 逃逸防线）完成查看、等待与续聊，并在服务端退出时优雅回收受管子进程。
2. **明确诚实的能力边界**：
   - `claude` 与 `codex` 支持真正的盘中实时 `agent_steer` 与 `agent_interrupt`。
   - `agy` 桌面端与交互式终端 CLI 的 `ConversationService` 暂未暴露运行中轮次的外部 `steer` / `cancel` RPC：当目标为 `RUN_STATE_RUNNING` 的 UI 或交互终端会话时，`agent_steer` 与 `agent_interrupt` 会明确返回边界说明而不假报成功；对本桥启动的 `agy` 续聊子进程则支持即时终止与重派。
3. **防循环、防重发与写串行化**：
   - 启动时通过 `--caller` 隐藏自身目标并在运行时硬拦截自调用（`Blocked self-dispatch`）。
   - 跨端消息自动写入 `[agent-mesh caller=<c> hop=<n>]` 接力标签（覆盖 `agent_send`、`agent_steer` 及发往 `codex`/`agy` 的 `agent_answer`），超过 `maxHops`（默认 `2`）直接阻断。
   - 内置每会话写串行锁与 `idempotency_key` 去重缓存（超时重试不重复派活，返回同一 `delivery_id`）；`agent_send` 等待阶段在锁外执行，且 `agent_interrupt` 绕过写队列以确保急停即时响应。
4. **安全输入校验与分层脱敏**：
   - 严格校验 `session_id`、`turn_id`、`model`、`effort`（拒绝控制字符、前导 `-` 参数注入与 `..` 路径穿越），对 `ccdt` 全部位置参数统一加 `--` 选项隔离符，限制单次 `prompt` 上限 128 KiB。
   - 所有工具输出、结构化敏感字段（`csrfToken`、`authorization`、`apiKey` 等）与错误信息均自动脱敏，并在 HTTP 错误截断前先行擦除 CSRF Token；支持通过 `redactLoopbackPorts` 按需屏蔽本地网关端口，对 `caller=claude` 额外屏蔽本地 `.codex`/`.claude` 敏感配置路径。

---

## 能力矩阵

| 能力 | Claude (`ccdt`) | Codex Desktop (`app-server`) | Antigravity (`Antigravity.app` + `agy`) |
| :--- | :--- | :--- | :--- |
| `agent_list` | `ccdt sessions --all` | `thread/list` | Desktop + CLI 双源 `ListConversations` + 只读 SQLite + `cwd` 过滤 |
| `agent_read` | `status` + `logs` + `git diff --stat` | `thread/read` + `turns/list` + `git diff --stat` | Desktop / CLI `GetConversation` + `transcript.jsonl` 尾读 + `git diff --stat` |
| `agent_send` | `ccdt -p --bg`（新建或 `--session`） | `thread/start` / `resume` + `turn/start` | Desktop `CreateConversation` / 空闲 `agy -r`（支持纯 CLI 续聊） |
| `agent_steer` | 原生盘中插话（`ccdt tell`） | 原生盘中插话（`turn/steer`，空闲回退 `turn/start`） | 受管续聊子进程取消重派；UI 与交互式 CLI 运行中诚实返回边界 |
| `agent_interrupt` | 原生急停（`ccdt stop`） | 原生急停（`turn/interrupt`） | 受管续聊子进程 `SIGTERM -> SIGKILL`；UI 与交互式 CLI 运行中返回提示 |
| `agent_wait` | `ccdt wait --timeout` | 轮询 `active_turn_id` 与审批标记 | 轮询 `runState` 与受管 CLI 状态 |
| `agent_answer` | 原生 `approve` / `deny` / `answer` | 经 `turn/steer` 或下一轮递送（原生弹窗需点 UI） | 经空闲续聊递送 |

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

## 三端接入指南

### 1. 启动 Codex Desktop 共享引擎（macOS）

```bash
# 安装辅助脚本（或直接运行 ~/.local/share/agent-mesh-mcp/bin/codex-desktop-shared）
chmod +x ~/.local/share/agent-mesh-mcp/bin/codex-desktop-shared
~/.local/share/agent-mesh-mcp/bin/codex-desktop-shared
~/.local/share/agent-mesh-mcp/bin/codex-desktop-shared --status
```

### 2. 在三个客户端分别挂载（传入各自 `--caller`）

> 注意：MCP 客户端通过 argv 数组直接启动 `node`，**不经过 Shell 展开 `~`**。在 JSON / TOML 配置文件中请务必填写真实绝对路径（例如 `/ABSOLUTE/PATH/TO/agent-mesh-mcp/server.mjs`）；下方的命令行示例使用 `"$HOME/..."`，会由当前 Shell 展开为绝对路径。

- **Claude Code (`ccdt`)**：
  ```bash
  ccdt mcp add agent-mesh -- node "$HOME/.local/share/agent-mesh-mcp/server.mjs" --caller claude
  ```
  如连接多个 `ccdt` 服务端，可追加 `--ccdt-server <profile>`。示例见 [`adapters/claude-ccdt.example.json`](./adapters/claude-ccdt.example.json)。

- **Codex (`~/.codex/config.toml`)**：参考 [`adapters/codex.example.toml`](./adapters/codex.example.toml)，设置 `--caller codex`。

- **Antigravity (`agy`)**：
  ```bash
  agy mcp add agent-mesh -- node "$HOME/.local/share/agent-mesh-mcp/server.mjs" --caller agy
  ```
  示例见 [`adapters/antigravity.example.json`](./adapters/antigravity.example.json)。

- **可选技能模板**：[`skill/SKILL.md`](./skill/SKILL.md) 可放入任意客户端技能目录，用于统一指挥习惯。

---

## 配置项与环境变量

可通过 `--config <path>` 或 `AGENT_MESH_CONFIG` 加载指定配置文件；若两者均未指定，会自动读取 `server.mjs` 同级目录下的 `config.json`（由 `npm run deploy` 预置并升级保留），均不存在时回退内置安全默认值。优先级：**CLI 参数 > 环境变量 > 配置文件 > 默认值**。

| 配置键 | 类型 | 默认值 | 环境变量 | 说明 |
|---|---|---|---|---|
| `caller` | `string` | `"manual"` | `AGENT_MESH_CALLER` | 调用端身份：`claude` / `codex` / `agy` / `manual` |
| `maxHops` | `integer` | `2` | `AGENT_MESH_MAX_HOPS` | 跨端接力最大跳数（`1`–`5`） |
| `ccdtBin` | `string` | `"ccdt"` | `AGENT_MESH_CCDT_BIN` | `ccdt` 可执行文件路径或命令名 |
| `ccdtServer` | `string` | `""` | `AGENT_MESH_CCDT_SERVER` | 可选 `ccdt --server` 配置名（留空使用 `ccdt` 默认服务端） |
| `codexWsUrl` | `string` | `"ws://127.0.0.1:4591"` | `AGENT_MESH_CODEX_WS_URL` | 共享 `codex app-server` 环回 WebSocket 地址（仅允许环回） |
| `codexSockPath` | `string` | `"~/.codex/app-server-control/app-server-control.sock"` | `AGENT_MESH_CODEX_SOCK` | 备选 Unix Socket 路径 |
| `codexBin` | `string` | `""` | `AGENT_MESH_CODEX_BIN` | 可选 `codex` 可执行文件路径覆盖 |
| `agyBin` | `string` | `"agy"` | `AGENT_MESH_AGY_BIN` | `agy` CLI 可执行文件路径或命令名 |
| `agyAppDataDir` | `string` | `"~/.gemini/antigravity"` | `AGENT_MESH_AGY_DATA_DIR` | Antigravity Desktop 数据目录 |
| `agyCliDataDir` | `string` | `"~/.gemini/antigravity-cli"` | `AGENT_MESH_AGY_CLI_DATA_DIR` | Antigravity CLI 数据目录（留空可禁用 CLI 发现） |
| `defaultWaitSec` | `integer` | `45` | — | `agent_wait` 默认等待秒数 |
| `maxWaitSec` | `integer` | `120` | — | 单次等待最大秒数上限 |
| `rpcTimeoutMs` | `integer` | `20000` | — | 适配器 RPC / CLI 单次调用超时（ms） |
| `idempotencyTtlMs` | `integer` | `300000` | — | `idempotency_key` 幂等去重缓存有效期（ms） |
| `redactLoopbackPorts` | `array` | `[]` | `AGENT_MESH_REDACT_PORTS` | 逗号分隔的本地环回端口列表，命中时输出自动脱敏 |

---

## 设计原则与安全说明

本工具**不是反向代理**，不会读取、复制或转发三家官方客户端的 OAuth Token 或 Cookie，仅在本机以原生协议编排已登录的官方客户端。详细威胁模型与边界见 [`SECURITY.md`](./SECURITY.md)。
