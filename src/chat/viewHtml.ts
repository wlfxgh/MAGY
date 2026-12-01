import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import type { CommandView } from "./types";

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
<body>
<header class="bar">
  <div class="brand">
    <img class="mark" src="${icon}" alt="" width="20" height="20">
    <span class="brand-name">MAGY</span>
  </div>
  <div class="bar-actions">
    <button id="history" class="tool" type="button" title="历史对话"><svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M5.81836 6.72729V14H13.0911" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 24C4 35.0457 12.9543 44 24 44C35.0457 44 44 35.0457 44 24C44 12.9543 35.0457 4 24 4C16.598 4 10.1351 8.02111 6.67677 13.9981" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M24.005 12L24.0038 24.0088L32.4832 32.4882" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/></svg><span>历史</span></button>
    <button id="import" class="tool" type="button" title="引入 Cursor 对话"><svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M5 30L10 6H38L43 30" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 30H14.9091L16.7273 36H31.2727L33.0909 30H43V43H5V30Z" stroke="currentColor" stroke-width="3.6" stroke-linejoin="round"/><path d="M18 20L24 26L30 20" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M24 26V14" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/></svg><span>引入</span></button>
    <button id="handoff" class="tool" type="button" title="编辑交接摘要并在新会话继续" aria-label="交接到新会话"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M13 3H5v18h10v-5M8 7h4M8 11h3M13 12h8m-4-4 4 4-4 4"/></svg><span>交接</span></button>
    <button id="export" class="tool" type="button" title="导出当前对话"><svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M5 30L10 6H38L43 30" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 30H14.9091L16.7273 36H31.2727L33.0909 30H43V43H5V30Z" stroke="currentColor" stroke-width="3.6" stroke-linejoin="round"/><path d="M18 19L24 13L30 19" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M24 13V25" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/></svg><span>导出</span></button>
    <button id="create" class="tool" type="button" title="新对话"><svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M24.0605 10L24.0239 38" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M10 24L38 24" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/></svg><span>新建</span></button>
    <button id="extensions" class="tool" type="button" title="MCP 与 Skills"><svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><rect x="6" y="6" width="16" height="16" rx="2" stroke="currentColor" stroke-width="3.6" stroke-linejoin="round"/><rect x="6" y="26" width="16" height="16" rx="2" stroke="currentColor" stroke-width="3.6" stroke-linejoin="round"/><rect x="26" y="26" width="16" height="16" rx="2" stroke="currentColor" stroke-width="3.6" stroke-linejoin="round"/><path d="M26 14H42" stroke="currentColor" stroke-width="3.6" stroke-linecap="round"/><path d="M34 6V22" stroke="currentColor" stroke-width="3.6" stroke-linecap="round"/></svg><span>扩展</span></button>
    <button id="usage" class="tool" type="button" title="剩余用量与 Token 统计"><svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M6 42H42" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/><rect x="10" y="24" width="6" height="12" rx="1" stroke="currentColor" stroke-width="3.6" stroke-linejoin="round"/><rect x="21" y="14" width="6" height="22" rx="1" stroke="currentColor" stroke-width="3.6" stroke-linejoin="round"/><rect x="32" y="8" width="6" height="28" rx="1" stroke="currentColor" stroke-width="3.6" stroke-linejoin="round"/></svg><span>用量</span></button>
    <button id="settings" class="tool" type="button" title="设置"><svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M18.2838 43.1713C14.9327 42.1736 11.9498 40.3213 9.58787 37.867C10.469 36.8227 11 35.4734 11 34.0001C11 30.6864 8.31371 28.0001 5 28.0001C4.79955 28.0001 4.60139 28.01 4.40599 28.0292C4.13979 26.7277 4 25.3803 4 24.0001C4 21.9095 4.32077 19.8938 4.91579 17.9995C4.94381 17.9999 4.97188 18.0001 5 18.0001C8.31371 18.0001 11 15.3138 11 12.0001C11 11.0488 10.7786 10.1493 10.3846 9.35011C12.6975 7.1995 15.5205 5.59002 18.6521 4.72314C19.6444 6.66819 21.6667 8.00013 24 8.00013C26.3333 8.00013 28.3556 6.66819 29.3479 4.72314C32.4795 5.59002 35.3025 7.1995 37.6154 9.35011C37.2214 10.1493 37 11.0488 37 12.0001C37 15.3138 39.6863 18.0001 43 18.0001C43.0281 18.0001 43.0562 17.9999 43.0842 17.9995C43.6792 19.8938 44 21.9095 44 24.0001C44 25.3803 43.8602 26.7277 43.594 28.0292C43.3986 28.01 43.2005 28.0001 43 28.0001C39.6863 28.0001 37 30.6864 37 34.0001C37 35.4734 37.531 36.8227 38.4121 37.867C36.0502 40.3213 33.0673 42.1736 29.7162 43.1713C28.9428 40.752 26.676 39.0001 24 39.0001C21.324 39.0001 19.0572 40.752 18.2838 43.1713Z" stroke="currentColor" stroke-width="3.6" stroke-linejoin="round"/><path d="M24 31C27.866 31 31 27.866 31 24C31 20.134 27.866 17 24 17C20.134 17 17 20.134 17 24C17 27.866 20.134 31 24 31Z" stroke="currentColor" stroke-width="3.6" stroke-linejoin="round"/></svg><span>设置</span></button>
  </div>
</header>
<div id="history-panel" hidden></div>
<div id="settings-panel" hidden></div>
<div id="usage-panel" hidden></div>
<div id="extensions-panel" hidden></div>
<dialog id="turn-dialog" aria-label="对话工具"></dialog>
<main id="messages"></main>
<button id="scroll-bottom" class="scroll-bottom" type="button" hidden title="回到底部" aria-label="回到底部"><svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M24 10V36" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 25L24 37L36 25" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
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
        <button id="preview-prompt" class="composer-tool" type="button" title="预览本次请求的上下文" aria-label="预览本次请求的上下文"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg></button>
        <button id="attach-image" class="composer-tool" type="button" title="添加图片（也支持粘贴或拖拽图片）" aria-label="添加图片"><svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><rect x="6" y="8" width="36" height="32" rx="4" stroke="currentColor" stroke-width="3.6" stroke-linejoin="round"/><circle cx="17" cy="18.5" r="3" fill="currentColor"/><path d="M9 35L19 25L27 32L32 27L39 34" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
        <button id="send" type="button">发送</button>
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
