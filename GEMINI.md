# MAGY 仓库开发指南

MAGY 是一个 VS Code / Cursor 侧边栏扩展，通过 ACP（`agy acp`）集成系统 Antigravity CLI（`agy`），提供对话流、文件/选区上下文引用、权限/交互表单、MCP 与 Skills 管理、Token/缓存/花费统计与 Cursor 历史导入。

## 目录与核心模块

### Extension Host (`src/`)
- `src/extension.ts`：扩展激活入口，注册侧边栏视图 `magy.chat`、全部 `magy.*` 命令、配置变更与 MCP/Skill 保存监听。
- `src/settings.ts`：读取 `magy.*` 与代理配置，构造 `agentEnv`。
- `src/util.ts`：通用工具函数（JSON/Record 安全读取、字符串截断、代理标准化、Diff 行统计）。
- `src/acp/`：
  - `connection.ts`：启动系统 `agy acp` 子进程并处理 JSON-RPC 请求/通知。
  - `framer.ts`：NDJSON / Content-Length 帧编解码。
  - `content.ts`：提取消息文本、内联图片、Diff、模型/模式选项、能力标志与 Turn Token 用量。
  - `elicitation.ts`：解析与构造 `elicitation/create` 表单响应。
  - `tools.ts`：托管 ACP `fs/*` 与 `terminal/*` 客户端工具（默认单次读文件上限 600–800 行 / 48K 字符，终端输出默认 48KB）。
- `src/agent/`:
  - `runtime.ts`：解析系统 `agy`（`magy.binaryPath` -> `%LOCALAPPDATA%/agy/bin/agy.exe` 等标准目录 -> `PATH`）。
  - `quota.ts`：调用 `agy` 查询账号剩余用量与 AI 积分。
  - `extensions.ts`：管理全局/工作区 `mcp_config.json` 与 `SKILL.md` / `skills.json` 的读写、开关与 ACP `mcpServers` 载荷转换。
- `src/chat/`:
  - `controller.ts`：主协调器（ACP 会话生命周期、流式消息更新、权限与表单排队、消息转发）。
  - `store.ts`：AGY ACP 会话列表解析、工作区路径匹配、`TokenStatsCache` 轻量缓存及 `agy conversations clean` 删除封装。
  - `sessionReplay.ts`：ACP `session/load` 历史回放与工具更新规范化重建。
  - `prompt.ts`：格式化代码选区/文件/目录附件到 Prompt，校验与封装多模态图片 `image` 内容块。
  - `outputDetail.ts`：规范化输出详细程度档位（`concise / standard / detailed / verbose`）及卡片可见性/默认折叠策略。
  - `pricing.ts`：计算缓存命中率、模型 API 参考花费与缓存节省额度。
  - `tokenStats.ts`：维护对话上下文占用与累计 Token/花费统计。
  - `toolFormat.ts`：格式化工具卡片标题、路径、Diff 统计与命令输出解析。
  - `quotaCache.ts`：缓存和恢复 `globalState` 中的账号配额。
  - `cursorBridge.ts`：Cursor 对话发现缓存与 QuickPick 选择器。
  - `extensionHandlers.ts`：MCP / Skill 面板 RPC 操作桥接。
  - `fileLinks.ts`：解析编辑器文件跳转与资源管理器定位。
  - `export.ts`：导出 Markdown / JSON 对话记录。
  - `viewHtml.ts`：生成 Webview HTML 骨架并加载 `out/webview/ui.js` 与 `out/webview/ui.css`。
  - `types.ts`：前后端共享状态与消息类型定义。
- `src/cursor/`：`discover.ts`、`parse.ts`、`paths.ts`、`scanner.ts`、`worker.ts`（只读扫描 Cursor SQLite/transcript 并生成 `buildContinuation` 续接上下文）。

### Webview UI (`src/webview/`)
- `src/webview/main.ts`：Webview 主入口，消息监听、输入框、Slash 命令、Diff 与选择器渲染。
- `src/webview/usage.ts`：顶部用量胶囊与 `#usage-panel`（上下文窗口、命中率、花费、压缩提示与账号配额）。
- `src/webview/extensions.ts`：`#extensions-panel`（MCP 与 Skills 的浏览、启停、增删改与上下文开销提示）。
- `src/webview/settings.ts`、`history.ts`、`setup.ts`、`elicitation.ts`、`markdown.ts`、`diff.ts`、`dnd.ts`、`icons.ts`、`utils.ts`、`types.ts`。
- `src/webview/styles/`：拆分的模块化 CSS（`index.css` 汇总导入，由 `esbuild` 打包至 `out/webview/ui.css`）。

## 上下文读取约定
- 请按需精准检索后分段读取相关文件（特别是 `src/chat/controller.ts` 仅读取目标方法所在行段），避免无目的地全量读取大文件或重复阅读。
- 不要读取 `node_modules/`、`out/`、`package-lock.json` 或 `.vsix` 构建产物。

## 构建与校验命令
- 编译（Extension + Webview 类型检查 + `esbuild` 打包 JS/CSS）：`npm run compile`
- 代码规范检查：`npm run lint`
- 运行单元测试：`node --test out/selftest.js`
