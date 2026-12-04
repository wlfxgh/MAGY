# MAGY

在 VS Code 与 Cursor 侧边栏中集成系统 Antigravity CLI（`agy`）的 AI 编程助手扩展。基于 ACP（Agent Client Protocol）协议，提供流式对话、代码与图片上下文、逐轮改动审查、MCP / Skills 管理以及用量与费用统计。

> 需要本机已安装 Antigravity CLI（`agy`），支持 VS Code 与 Cursor。

## 核心功能

- **侧边栏流式对话与交互确认**：实时展示模型回复、思考过程、文件 Diff、终端输出与权限确认请求，支持代理发起的交互式表单与授权操作，并提供 `简洁 / 标准 / 详细 / 完整` 四档输出详细程度。
- **代码、路径与图片上下文**：支持通过快捷键、右键菜单、拖拽或直接粘贴添加代码选区、文件、目录与图片（`PNG / JPEG / WebP / GIF`，单张上限 `10 MB`、单条最多 `8` 张；选区与路径合计上限 `48,000` 字符）。支持发送前预览完整请求上下文并按需移除附件。
- **逐轮明细与改动审查**：每条回复下可展开查看本轮 Token 构成、工具调用与文件读取区间，并按文件查看 Diff；具备完整写前与写后快照的编辑支持逐文件撤销（包括删除本轮新建的文件），遇到后续磁盘修改或未保存编辑时保留当前内容并提供对比入口。
- **原生历史互通与会话交接**：直接通过 ACP 读写本机 `agy` 会话，与命令行 `/resume` 互通，支持按「当前工作区」或「全部会话」筛选、搜索与清理；支持生成可编辑的 Markdown 交接摘要并带入新会话，同时支持只读导入本机 Cursor 对话续接以及导出为 Markdown / JSON。
- **MCP 与 Skills 管理**：在侧边栏统一查看、创建、编辑与启停全局及工作区级 MCP 服务器（Stdio / HTTP）与 Agent Skills（`SKILL.md` / `skills.json`），支持通过 `/mcp` 与 `/skills` 快捷打开。
- **用量统计与上下文控制**：展示上下文窗口占用、累计 Token 消耗、缓存命中率、主流模型 API 参考花费与账号各模型组剩余额度；内置文件分段读取（默认单次 `600–800` 行 / `48,000` 字符）与终端输出限流（默认 `48 KB`），高上下文占用时提示一键 `/compact` 压缩。

## 快速开始

1. 在系统中安装 Antigravity CLI，确保终端可执行 `agy`（也可稍后在设置中通过 `magy.binaryPath` 指定路径）。
2. 安装扩展，在活动栏打开 **MAGY**（可通过视图标题栏「移动视图位置」移至右侧辅助侧边栏）。
3. 点击 **Log in with Google** 完成授权，或在顶栏「更多 -> 设置」中配置 Gemini API Key 与代理（见下方「代理要求」）。
4. 在底部输入框输入任务并按 `Enter` 发送。

## 常用操作

- **添加代码选区**：选中代码后按 `Ctrl+Alt+L`（macOS 为 `Cmd+Alt+L`），或在编辑器右键选择「添加到 MAGY 对话」。
- **添加文件、目录与图片**：右键文件或目录选择「将路径添加到 MAGY 对话」，或直接拖拽到输入框；图片支持 `Ctrl+V` 粘贴截图或点击输入栏图片按钮选择。
- **发送前预览上下文**：点击输入栏眼睛图标，核对内联选区、文件与目录路径、图片及附带历史，并可直接移除附件。
- **新建与切换历史**：点击顶栏「新建」开启新对话；点击「历史」搜索、切换或删除本机 AGY 会话。
- **交接、导入与导出**：打开顶栏「更多」菜单，可选择「交接到新会话」、「引入 Cursor 对话」或「导出当前对话」（历史面板同样支持导出）。
- **管理 MCP 与 Skills**：打开顶栏「更多 -> MCP 与 Skills」、发送 `/mcp` 或 `/skills`，或在命令面板执行 `MAGY: 管理 MCP 与 Skills`。
- **查看用量与压缩上下文**：打开顶栏「更多 -> 用量与 Token」、点击底部状态栏右侧用量指示器，或发送 `/usage`；上下文较长时可在提醒卡片或用量面板一键发送 `/compact`。
- **调整偏好与检测 CLI**：打开顶栏「更多 -> 设置」调整字体大小、输出详细程度、代理、沙盒、跳过权限确认与账号状态；也可在命令面板执行 `MAGY: 检测系统 Antigravity CLI`。

## 代理要求

`agy` 同时依赖两类代理环境变量，缺一可能直连外网：

| 环境变量 | 协议 | 说明 |
| --- | --- | --- |
| `HTTP_PROXY` / `HTTPS_PROXY` | `http://` | Go `net/http` 使用 |
| `ALL_PROXY` | `socks5://`（或 `socks` / `socks5h`） | Go `golang.org/x/net/proxy` 使用；若写成 `http://` 会回退为直连，造成代理泄漏 |

因此 MAGY 将代理拆成两项独立配置，并分别注入上述变量。本机代理需**同时提供 HTTP 与 SOCKS5**（Clash / V2Ray 等常见「混合端口」可在同一 `主机:端口` 上同时接受两者）。示例：

```json
{
  "magy.proxy": "http://127.0.0.1:10000",
  "magy.socksProxy": "socks5://127.0.0.1:10000",
  "magy.noProxy": "localhost,127.0.0.1,::1"
}
```

留空时的继承规则：

- `magy.proxy` → 编辑器 `http.proxy`，再回退系统 `HTTP_PROXY` / `HTTPS_PROXY`
- `magy.socksProxy` → 系统 `ALL_PROXY`；若仍为空，子进程会清除 `ALL_PROXY`，避免继承到错误的 `http://` 值

## 配置项

| 设置项 | 说明 |
| --- | --- |
| `magy.proxy` | HTTP 代理地址（如 `http://127.0.0.1:7890`），写入 `HTTP_PROXY` / `HTTPS_PROXY`；留空继承编辑器或系统 HTTP 代理 |
| `magy.socksProxy` | SOCKS5 代理地址（如 `socks5://127.0.0.1:7890`），写入 `ALL_PROXY`；留空继承系统 `ALL_PROXY` |
| `magy.noProxy` | 不走代理的主机列表，默认 `localhost,127.0.0.1,::1` |
| `magy.binaryPath` | 自定义系统 `agy` 可执行文件路径；留空时自动从系统 `PATH` 与常见安装目录探测 |
| `magy.sandbox` | 启动 `agy acp` 时附加 `--sandbox` 参数 |
| `magy.dangerouslySkipPermissions` | 启用后附加 `--dangerously-skip-permissions`，自动批准所有工具、编辑与命令确认 |
| `magy.extraArgs` | 附加在 `acp` 子命令后的自定义参数列表 |
| `magy.cursorDataDir` | 自定义本机 Cursor 用户数据目录；留空时按系统默认路径自动探测 |
| `magy.fontSize` | 侧边栏字体大小（px，范围 `11–22`，默认 `14`） |
| `magy.outputDetail` | 对话输出详细程度：`concise`（简洁）、`standard`（标准，默认）、`detailed`（详细）、`verbose`（完整） |

## 本地数据与日志

- 对话历史由系统 `agy` 统一管理，与命令行 `/resume` 互通。
- MAGY 在编辑器工作区状态中缓存 Token/费用统计与逐轮审查记录（最多保留 `240` 轮、合计约 `6 MiB`，单份可撤销快照限 `256 KiB`）。
- 运行与协议日志可在「输出 -> MAGY」以及扩展全局存储目录的 `logs/acp.log` 查看。

## License

[MIT](LICENSE)
