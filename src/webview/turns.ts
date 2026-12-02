import { computeCacheMetrics } from "../chat/pricing";
import type { HostMessage, PromptPreview, TurnView } from "../chat/types";
import { ICON_CLOSE } from "./icons";
import type { UiState, VsCodeApi } from "./types";
import { formatByteSize } from "./utils";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text: string): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    el.textContent = text;
    return el;
}

function button(text: string, run: () => void): HTMLButtonElement {
    const el = element("button", text);
    el.type = "button";
    el.addEventListener("click", run);
    return el;
}

const number = (n: number) => n.toLocaleString("zh-CN");
const range = (lo: number, hi: number) => lo === hi ? `${lo}` : `${lo}–${hi}`;

export function renderTurn(turn: TurnView, api: VsCodeApi): HTMLDetailsElement {
    const panel = document.createElement("details");
    panel.className = "turn-record";
    const total = turn.usage ? ` · ${number(turn.usage.totalTokens)} Token` : "";
    panel.append(element("summary", `本轮明细${total}${turn.files.length ? ` · ${turn.files.length} 个改动文件` : ""}`));
    if (turn.usage) {
        const u = computeCacheMetrics(turn.usage);
        const list = document.createElement("dl");
        for (const [label, value] of [["新增输入", u.uncachedInputTokens], ["缓存读", u.cachedReadTokens],
            ["缓存写", u.cachedWriteTokens], ["输出", turn.usage.outputTokens]] as const) {
            list.append(element("dt", label), element("dd", number(value)));
        }
        panel.append(element("h4", "AGY 报告的 Token"), list);
    } else { panel.append(element("p", "本轮 AGY 未报告 Token。")); }
    panel.append(element("h4", "工具与文件读取"), element("p", `AGY 工具调用 ${number(turn.toolCalls)} 次。客户端读文件 ${number(turn.readCount)} 次，返回 ${number(turn.readChars)} 字符（含截断提示）。`));
    if (turn.agentReads.length) {
        const details = document.createElement("details");
        details.append(element("summary", `AGY 读取请求（${turn.agentReads.length} 条明细）`));
        for (const read of turn.agentReads) {
            const lines = read.first ? (read.last ? `L${range(read.first, read.last)}` : `从 L${read.first} 开始`) : "范围未报告";
            const overlap = read.repeated.map(([lo, hi]) => `L${range(lo, hi)}`).join("、");
            details.append(element("p", `${read.path} · ${lines}${overlap ? ` · 请求区间重复 ${overlap}` : ""}`));
        }
        panel.append(details);
    }
    for (const read of turn.reads) {
        const lines = read.first > read.last ? "空范围" : `L${range(read.first, read.last)}${read.partial ? "（部分行）" : ""}`;
        const repeated = read.repeated.map(([lo, hi]) => `L${range(lo, hi)}`).join("、");
        panel.append(element("p", `${read.path} · ${lines} · ${number(read.chars)} 字符${repeated ? ` · 重复 ${repeated}` : ""}`));
    }
    if (turn.readCount > turn.reads.length) { panel.append(element("p", `仅展示前 ${turn.reads.length} 次读取。`)); }
    if (turn.files.length) { panel.append(element("h4", "本轮文件改动")); }
    for (const file of turn.files) {
        const row = document.createElement("div");
        row.className = "turn-file";
        row.append(element("span", file.path));
        if (file.note) { row.append(element("small", file.note)); }
        if (file.hasDiff) { row.append(button("查看 Diff", () => api.postMessage({ type: "viewTurnFile", turnId: turn.id, fileId: file.id }))); }
        if (file.canUndo) { row.append(button("撤销此文件", () => api.postMessage({ type: "undoTurnFile", turnId: turn.id, fileId: file.id }))); }
        panel.append(row);
    }
    return panel;
}

export function setupTurnDialogs(api: VsCodeApi, ui: UiState, input: HTMLTextAreaElement) {
    const dialog = document.getElementById("turn-dialog") as HTMLDialogElement;
    const previewButton = document.getElementById("preview-prompt") as HTMLButtonElement;
    const handoffButton = document.getElementById("handoff") as HTMLButtonElement;
    let mode: "preview" | "handoff" | undefined;
    let request = 0, signature = "", handoffId = "";
    const requestPreview = () => api.postMessage({ type: "previewPrompt", text: input.value, requestId: ++request });
    const isBusy = () => ui.state.busy || !!ui.state.historyLoading;
    const open = (title: string) => {
        const head = document.createElement("header");
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "history-close-btn";
        closeBtn.title = "关闭";
        closeBtn.setAttribute("aria-label", "关闭");
        closeBtn.innerHTML = ICON_CLOSE;
        closeBtn.addEventListener("click", () => dialog.close());
        head.append(element("h3", title), closeBtn);
        dialog.replaceChildren(head);
        if (!dialog.open) { dialog.showModal(); }
    };
    const preview = (data: PromptPreview) => {
        open("发送前预览");
        if (data.localCommand) { dialog.append(element("p", "此命令由 MAGY 在本地处理。")); return; }
        if (data.queued) { dialog.append(element("p", "当前回合仍在进行，排队请求将在轮到时确定最终上下文。")); }
        dialog.append(element("h4", "请求正文与内联选区"), element("pre", data.body || "（没有文本块）"));
        if (data.attachments.length) { dialog.append(element("h4", "附件")); }
        const kinds = { selection: "内联选区", file: "仅文件路径", directory: "仅目录路径", image: "图片内容块" };
        for (const attachment of data.attachments) {
            const row = document.createElement("div");
            row.className = "turn-file";
            const size = attachment.sizeBytes ? ` · ${formatByteSize(attachment.sizeBytes)}` : "";
            row.append(element("span", `${kinds[attachment.kind]} · ${attachment.name}${size}`),
                button("移除", () => api.postMessage({ type: "removeAttachment", id: attachment.id })));
            dialog.append(row);
        }
        if (data.history) {
            const details = document.createElement("details");
            details.append(element("summary", data.historyMode === "conditional" ? "会话恢复结果未定，可能附带以下历史" : "随请求附带的历史"),
                element("pre", `${data.history}\n\n# 当前请求\n${data.body || "请查看附带的图片。"}`));
            dialog.append(details);
        } else { dialog.append(element("p", "MAGY 无需在请求正文中追加历史。")); }
    };
    previewButton.addEventListener("click", () => { mode = "preview"; requestPreview(); });
    handoffButton.addEventListener("click", () => { mode = "handoff"; api.postMessage({ type: "makeHandoff" }); });
    dialog.addEventListener("close", () => { mode = undefined; handoffId = ""; dialog.replaceChildren(); });
    return {
        update() {
            handoffButton.disabled = !ui.state.messages.length || isBusy();
            const next = JSON.stringify([ui.state.activeId, ui.state.busy, ui.state.status, ui.state.attachments.map((a) => a.id)]);
            if (mode === "preview" && signature !== next) { requestPreview(); }
            if (mode === "handoff" && handoffId && handoffId !== ui.state.activeId && dialog.open) { dialog.close(); }
            signature = next;
        },
        handle(message: HostMessage) {
            if (message.type === "promptPreview" && mode === "preview" && message.requestId === request) { preview(message.preview); }
            if (message.type === "handoffStarted") { if (dialog.open) { dialog.close(); } input.focus(); }
            if (message.type === "handoffDraft" && mode === "handoff" && message.chatId === ui.state.activeId) {
                handoffId = message.chatId;
                open("交接到新会话");
                const editor = document.createElement("textarea");
                editor.setAttribute("aria-label", "可编辑的交接摘要");
                editor.value = message.text;
                editor.maxLength = 24_000;
                const save = button("保存 Markdown…", () => api.postMessage({ type: "saveHandoff", chatId: handoffId, text: editor.value }));
                const start = button("带到当前工作区的新会话", () => api.postMessage({ type: "continueHandoff", chatId: handoffId, text: editor.value }));
                start.classList.add("turn-btn-primary");
                const actions = document.createElement("div");
                actions.className = "turn-dialog-actions";
                actions.append(save, start);
                editor.addEventListener("input", () => { save.disabled = start.disabled = !editor.value.trim(); });
                dialog.append(element("p", "核对并编辑摘要。新会话首次发送任务时会附上这份文本。"), editor, actions);
                editor.focus();
            }
        },
    };
}
