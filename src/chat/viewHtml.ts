import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import type { CommandView } from "./types";
import { UI_ICON } from "../uiIcons";

export const BUILTIN_COMMANDS: CommandView[] = [
    { name: "usage", description: "查看账号剩余用量与当前对话 Token 统计" },
    { name: "mcp", description: "配置与管理 MCP 服务器" },
    { name: "skills", description: "配置与管理 Agent Skills 技能" },
];

/** Ensures MAGY built-in slash commands always appear in the slash picker. */
export function withBuiltinCommands(commands: CommandView[]): CommandView[] {
    const existing = new Set(commands.map((item) => item.name.toLowerCase()));
    const missing = BUILTIN_COMMANDS.filter((item) => !existing.has(item.name.toLowerCase()));
    return missing.length ? [...commands, ...missing] : commands;
}

/** Formats token counts concisely for header/status badges. */
export function formatTokenCount(n: number): string {
    if (n >= 1_000_000) {
        return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
    }
    if (n >= 100_000) {
        return `${Math.round(n / 1_000)}k`;
    }
    if (n >= 1_000) {
        return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
    }
    return String(Math.max(0, Math.round(n)));
}

/** Formats window usage percentage summary. */
export function formatUsage(used: number, size: number): string {
    const pct = Math.min(100, Math.round((used / size) * 100));
    return `${formatTokenCount(used)}/${formatTokenCount(size)} (${pct}%)`;
}

/** Maps ACP turn stop reason codes to Chinese status labels. */
export function stopLabel(stopReason: string): string {
    switch (stopReason) {
        case "cancelled":
            return "已取消";
        case "max_tokens":
            return "达到输出长度上限";
        case "max_requests":
        case "max_turn_requests":
            return "达到请求次数上限";
        case "refusal":
            return "模型拒绝了该请求";
        default:
            return "";
    }
}

/** Formats a Unix timestamp for QuickPick subtitles. */
export function formatTime(value: number): string {
    if (!value) {
        return "";
    }
    return new Date(value).toLocaleString();
}

/** Generates the sidebar Webview HTML shell loading bundled JS & CSS assets. */
export function renderChatHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
    const nonce = randomUUID().replace(/-/g, "");
    const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "out", "webview", "ui.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "out", "webview", "ui.css"));
    const icon = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "icon.png"));
    const csp = webview.cspSource;
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: ${csp}; style-src ${csp}; script-src 'nonce-${nonce}' ${csp};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}?v=${Date.now()}">
<title>MAGY</title>
</head>
<body class="magy-app">
<header class="bar">
  <div class="bar-top">
    <div class="brand">
      <span class="mark-wrap"><img class="mark" src="${icon}" alt="" width="22" height="22"></span>
      <span class="brand-copy">
        <span class="brand-product">MAGY</span>
        <span class="brand-name">新对话</span>
      </span>
    </div>
    <div class="bar-top-actions">
      <button id="history" class="tool" type="button" title="历史对话" aria-label="历史对话" aria-pressed="false">${UI_ICON.history}<span class="tool-label">历史</span></button>
      <button id="create" class="tool tool-primary" type="button" title="新对话" aria-label="新对话">${UI_ICON.plus}<span class="tool-label">新建</span></button>
      <details id="command-menu" class="command-menu">
        <summary class="tool" title="更多操作" aria-label="更多操作" aria-haspopup="menu" aria-expanded="false">${UI_ICON.more}<span class="tool-label">更多</span></summary>
        <div class="command-menu-popover" role="menu" aria-label="更多操作">
          <div class="command-menu-section">对话</div>
          <button id="import" class="menu-item" type="button" role="menuitem" title="引入 Cursor 对话" aria-label="引入 Cursor 对话">${UI_ICON.import}<span>引入 Cursor 对话</span></button>
          <button id="handoff" class="menu-item" type="button" role="menuitem" title="编辑交接摘要并在新会话继续" aria-label="交接到新会话">${UI_ICON.handoff}<span>交接到新会话</span></button>
          <button id="export" class="menu-item" type="button" role="menuitem" title="导出当前对话" aria-label="导出当前对话">${UI_ICON.export}<span>导出当前对话</span></button>
          <div class="command-menu-divider" role="separator"></div>
          <div class="command-menu-section">工作区</div>
          <button id="extensions" class="menu-item" type="button" role="menuitem" title="MCP 与 Skills" aria-label="MCP 与 Skills">${UI_ICON.extensions}<span>MCP 与 Skills</span></button>
          <button id="usage" class="menu-item" type="button" role="menuitem" title="剩余用量与 Token 统计" aria-label="剩余用量与 Token 统计">${UI_ICON.usage}<span>用量与 Token</span></button>
          <button id="settings" class="menu-item" type="button" role="menuitem" title="设置" aria-label="设置">${UI_ICON.settings}<span>设置</span></button>
        </div>
      </details>
    </div>
  </div>
</header>
<div class="workspace">
  <div id="history-panel" hidden></div>
  <div id="settings-panel" hidden></div>
  <div id="usage-panel" hidden></div>
  <div id="extensions-panel" hidden></div>
  <dialog id="turn-dialog" aria-label="对话工具"></dialog>
  <main id="messages"></main>
  <button id="scroll-bottom" class="scroll-bottom" type="button" hidden title="回到底部" aria-label="回到底部">${UI_ICON.chevronDown}</button>
</div>
<footer>
  <div id="elicitation" class="card" hidden></div>
  <div id="permission" class="card" hidden></div>
  <div id="setup" class="card" hidden></div>
  <div id="auth" class="card" hidden></div>
  <div id="compact-alert" class="card" hidden></div>
  <div id="slash" hidden></div>
  <div class="composer">
    <div id="chips" class="chips" hidden></div>
    <textarea id="input" rows="2" placeholder="输入任务，Enter 发送"></textarea>
    <div class="composer-bar">
      <div id="selectors"></div>
      <div class="composer-actions">
        <button id="preview-prompt" class="composer-tool" type="button" title="预览本次请求的上下文" aria-label="预览本次请求的上下文">${UI_ICON.eye}</button>
        <button id="attach-image" class="composer-tool" type="button" title="添加图片（也支持粘贴或拖拽图片）" aria-label="添加图片">${UI_ICON.image}</button>
        <button id="send" type="button" title="发送" aria-label="发送"><span class="send-icon">${UI_ICON.send}</span><span class="stop-icon">${UI_ICON.stop}</span><span class="send-label">发送</span></button>
      </div>
    </div>
  </div>
  <div id="status-row" class="status-row">
    <button id="statusline" class="status" type="button" data-state="connecting">等待连接</button>
    <button id="usage-pill" class="usage-pill" type="button" hidden></button>
  </div>
</footer>
<script nonce="${nonce}" src="${script}?v=${Date.now()}"></script>
</body>
</html>`;
}
