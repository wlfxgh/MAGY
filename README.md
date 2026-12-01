# MAGY

在 VS Code 与 Cursor 侧边栏中集成 Antigravity（反重力 / `agy`）与 ACP（Agent Client Protocol）的 AI 编程助手扩展，支持系统 `agy` CLI 集成、代码上下文引用、交互式问答、MCP 与 Skill 配置、用量与 Token/费用统计以及 Cursor 对话导入。

## 主要功能

- **侧边栏流式对话**：实时展示模型回复、思考过程、文件 Diff、终端执行与权限确认请求。
- **代码、图片与路径上下文**：支持快捷键、右键菜单、粘贴截图或拖拽添加代码选区、文件、目录与图片（`PNG / JPEG / WebP / GIF`）。每条消息的选区和路径引用合计最多 48,000 字符，超出时会提示跳过的附件数。
- **交互式问答**：支持代理发起的单选、多选、开关、文本/数值表单以及浏览器外链授权确认。
- **MCP 与 Skills 管理**：支持在侧边栏配置全局与工作区级 MCP 服务器（Stdio / HTTP）与 Agent Skills，并支持启用/禁用与快捷编辑。
- **用量与 Token 统计**：展示当前对话上下文窗口占用、累计轮次 Token 消耗、缓存命中率、API 估算花费以及账号各模型组剩余额度；当上下文达到 `300K / 600K / 900K` 等阈值时弹出压缩提示。
- **上下文开销优化**：内置 ACP 文件分段读写与终端输出限流（默认单次读文件 `600–800` 行 / `48,000` 字符、终端 `48 KB`），避免大文件与长日志撑爆上下文窗口。
- **统一 AGY 历史会话（对齐 `/resume`）**：历史对话直接通过 ACP `session/list` 与 `session/load` 同步本机 `agy` 会话记录（与命令行 `agy` `/resume` 完全互通），支持按「当前工作区」或「全部会话」筛选切换、实时刷新及通过 `agy conversations clean` 删除会话。
- **Cursor 对话导入**：支持只读扫描本机 Cursor 会话数据库与 Agent Transcript 记录，导入草稿后发送消息即可写入 AGY 会话延续上下文。
- **对话导出**：支持将当前或历史对话导出为 Markdown 或 JSON 文件，保留思考过程、代码块、Diff 与 Token 统计。
- **内置设置与账号管理**：支持 Google 账号登录、切换与退出登录，以及 API Key、自定义 HTTP 代理、字体大小、输出详细程度档位（`简洁 / 标准 / 详细 / 完整`）、沙盒模式、跳过权限确认和自定义 `agy` CLI 路径配置。

## 快速开始

1. 在系统环境中安装 Antigravity CLI（确保终端可执行 `agy`；也可在设置中通过 `magy.binaryPath` 指定路径）。
2. 安装扩展并在活动栏打开 **MAGY**。
3. 点击 **Log in with Google** 完成授权，或在设置面板中配置 Gemini API Key。
4. 在底部输入框直接发送任务。

## 常用操作

- **添加代码选区**：在编辑器中选中代码后右键点击「添加到 MAGY 对话」，或使用快捷键 `Ctrl+Alt+L`（macOS 为 `Cmd+Alt+L`）。
- **添加文件 / 目录 / 图片**：右键文件或目录选择「将路径添加到 MAGY 对话」，或直接拖拽文件/图片到输入框；图片还支持 `Ctrl+V` 直接粘贴截图或点击输入栏图片按钮选择。
- **管理 MCP 与 Skills**：点击顶栏「扩展」、发送 `/mcp` 或 `/skills`，或执行命令 `MAGY: 管理 MCP 与 Skills`。
- **调整输出详细程度**：在「设置 -> 外观与排版」或编辑器设置 `magy.outputDetail` 中切换 `简洁 / 标准 / 详细 / 完整`。
- **导入 Cursor 对话**：点击顶栏导入按钮或执行命令 `MAGY: 引入 Cursor 对话`。
- **导出对话**：点击顶栏或历史面板中的导出按钮，或执行命令 `MAGY: 导出当前对话`。
- **查看用量与压缩上下文**：点击顶栏「用量」、底部状态栏右侧用量指示器，或发送 `/usage`（`/quota`）；上下文较长时可在提醒卡片或用量面板点击一键发送 `/compact` 压缩早期对话。
- **检测系统 CLI**：在设置面板或命令面板执行 `MAGY: 检测系统 Antigravity CLI (agy)`。

> 对话历史由系统 `agy` 统一管理并与命令行 `/resume` 互通，MAGY 仅在编辑器状态中轻量缓存各会话的 Token/费用统计。执行与协议日志可在「输出 -> MAGY」及全局存储目录 `logs/acp.log` 查看。

## 配置项

| 设置项 | 说明 |
| --- | --- |
| `magy.proxy` | HTTP 代理地址（如 `http://127.0.0.1:7890`），作用于认证与代理进程；留空时继承编辑器 `http.proxy` 与系统环境变量 |
| `magy.noProxy` | 不走代理的主机列表，默认 `localhost,127.0.0.1,::1` |
| `magy.binaryPath` | 自定义系统 `agy` 可执行文件路径；留空时自动从系统 `PATH` 与常见安装目录探测 |
| `magy.sandbox` | 启动 `agy acp` 时附加 `--sandbox` 参数 |
| `magy.dangerouslySkipPermissions` | 启用后附加 `--dangerously-skip-permissions`，自动批准所有工具、编辑与命令确认 |
| `magy.extraArgs` | 附加在 `acp` 子命令后的自定义参数列表 |
| `magy.cursorDataDir` | 自定义本机 Cursor 用户数据目录；留空时按系统默认路径自动探测 |
| `magy.fontSize` | 侧边栏字体大小（px，范围 `11–22`，默认 `14`） |
| `magy.outputDetail` | 对话输出详细程度：`concise`（简洁）、`standard`（标准，默认）、`detailed`（详细）、`verbose`（完整） |

## License

[MIT](LICENSE)
