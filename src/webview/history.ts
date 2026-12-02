import { ICON_CHAT, ICON_CLOSE, ICON_DELETE, ICON_EXPORT, ICON_IMPORT, ICON_PLUS, ICON_REFRESH, ICON_SEARCH } from "./icons";
import type { ChatMeta, UiState, VsCodeApi } from "./types";
import { formatRelativeTime, formatTime, formatTokenCount, historyBucket } from "./utils";

export interface HistoryContext {
    ui: UiState;
    historyEl: HTMLElement;
    historyButton: HTMLElement;
    vscode: VsCodeApi;
    setHistoryOpen: (open: boolean) => void;
}

export function renderHistory(ctx: HistoryContext): void {
    const { ui, historyEl, historyButton, vscode, setHistoryOpen } = ctx;
    historyEl.hidden = !ui.historyOpen;
    historyButton.classList.toggle("active", ui.historyOpen);
    historyButton.setAttribute("aria-pressed", ui.historyOpen ? "true" : "false");
    if (!ui.historyOpen) {
        return;
    }
    const chats = Array.isArray(ui.state.chats) ? ui.state.chats : [];
    const workspaceChats = chats.filter((chat) => chat.inWorkspace !== false);
    const scopedChats = ui.historyScope === "all" ? chats : workspaceChats;
    const signature = JSON.stringify([
        chats.map((chat) => [chat.id, chat.title, chat.updatedAt, chat.cwd, chat.inWorkspace, chat.imported, chat.count, chat.preview, chat.totalTokens]),
        ui.state.activeId,
        ui.historyScope,
        Boolean(ui.state.historyLoading),
        ui.state.loadingChatId || "",
    ]);

    if (!historyEl.querySelector(".history-shell")) {
        historyEl.replaceChildren();
        const shell = document.createElement("div");
        shell.className = "history-shell";

        const head = document.createElement("div");
        head.className = "history-head";
        const headLeft = document.createElement("div");
        headLeft.className = "history-head-left";
        const headTitle = document.createElement("span");
        headTitle.className = "history-head-title";
        headTitle.textContent = "历史对话";
        const headCount = document.createElement("span");
        headCount.className = "history-head-count";
        headLeft.append(headTitle, headCount);

        const headActions = document.createElement("div");
        headActions.className = "history-head-actions";
        const refreshBtn = document.createElement("button");
        refreshBtn.type = "button";
        refreshBtn.className = "history-head-btn history-refresh-btn icon-only";
        refreshBtn.title = "刷新 AGY /resume 会话列表";
        refreshBtn.setAttribute("aria-label", "刷新 AGY /resume 会话列表");
        refreshBtn.innerHTML = ICON_REFRESH;
        refreshBtn.addEventListener("click", () => {
            vscode.postMessage({ type: "refreshHistory" });
        });
        const exportBtn = document.createElement("button");
        exportBtn.type = "button";
        exportBtn.className = "history-head-btn";
        exportBtn.title = "导出当前对话";
        exportBtn.setAttribute("aria-label", "导出当前对话");
        exportBtn.innerHTML = `${ICON_EXPORT}<span>导出</span>`;
        exportBtn.addEventListener("click", () => {
            vscode.postMessage({ type: "exportChat" });
        });
        const newBtn = document.createElement("button");
        newBtn.type = "button";
        newBtn.className = "history-head-btn";
        newBtn.title = "新建对话";
        newBtn.setAttribute("aria-label", "新建对话");
        newBtn.innerHTML = `${ICON_PLUS}<span>新建</span>`;
        newBtn.addEventListener("click", () => {
            setHistoryOpen(false);
            vscode.postMessage({ type: "newChat" });
        });
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "history-close-btn";
        closeBtn.title = "关闭 (Esc)";
        closeBtn.setAttribute("aria-label", "关闭历史面板");
        closeBtn.innerHTML = ICON_CLOSE;
        closeBtn.addEventListener("click", () => setHistoryOpen(false));
        headActions.append(refreshBtn, exportBtn, newBtn, closeBtn);
        head.append(headLeft, headActions);

        const scopeBar = document.createElement("div");
        scopeBar.className = "history-scope-bar";
        const makeScopeBtn = (scope: "workspace" | "all", label: string): HTMLButtonElement => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "history-scope-btn";
            btn.dataset.scope = scope;
            btn.textContent = label;
            btn.addEventListener("click", () => {
                if (ui.historyScope === scope) {
                    return;
                }
                ui.historyScope = scope;
                ui.historyIndex = -1;
                ui.historyConfirmId = "";
                ui.historySignature = "";
                renderHistory(ctx);
            });
            return btn;
        };
        scopeBar.append(
            makeScopeBtn("workspace", "当前工作区"),
            makeScopeBtn("all", "全部会话"),
        );

        const searchWrap = document.createElement("div");
        searchWrap.className = "history-search-wrap";
        const searchIcon = document.createElement("span");
        searchIcon.className = "history-search-icon";
        searchIcon.innerHTML = ICON_SEARCH;
        const searchInput = document.createElement("input");
        searchInput.type = "text";
        searchInput.className = "history-search";
        searchInput.placeholder = "搜索对话标题或目录...";
        searchInput.value = ui.historyQuery;
        const searchClear = document.createElement("button");
        searchClear.type = "button";
        searchClear.className = "history-search-clear";
        searchClear.title = "清空搜索";
        searchClear.setAttribute("aria-label", "清空搜索");
        searchClear.innerHTML = ICON_CLOSE;
        searchClear.hidden = !ui.historyQuery;

        searchInput.addEventListener("input", () => {
            ui.historyQuery = searchInput.value;
            ui.historyIndex = ui.historyQuery.trim() ? 0 : -1;
            searchClear.hidden = !ui.historyQuery;
            renderHistoryItems(ctx);
        });
        searchInput.addEventListener("keydown", (event) => {
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            const items = Array.from(historyEl.querySelectorAll<HTMLElement>(".history-item"));
            if (event.key === "ArrowDown") {
                event.preventDefault();
                if (items.length) {
                    ui.historyIndex = (ui.historyIndex + 1 + items.length) % items.length;
                    syncHistoryFocus(ui, items);
                }
                return;
            }
            if (event.key === "ArrowUp") {
                event.preventDefault();
                if (items.length) {
                    ui.historyIndex = ui.historyIndex <= 0 ? items.length - 1 : ui.historyIndex - 1;
                    syncHistoryFocus(ui, items);
                }
                return;
            }
            if (event.key === "Enter" && items.length) {
                const idx = ui.historyIndex >= 0 && ui.historyIndex < items.length ? ui.historyIndex : 0;
                const chatId = items[idx]?.dataset?.chatId;
                if (chatId) {
                    event.preventDefault();
                    setHistoryOpen(false);
                    vscode.postMessage({ type: "selectChat", id: chatId });
                }
            }
        });
        searchClear.addEventListener("click", () => {
            ui.historyQuery = "";
            ui.historyIndex = -1;
            searchInput.value = "";
            searchClear.hidden = true;
            renderHistoryItems(ctx);
            searchInput.focus();
        });
        searchWrap.append(searchIcon, searchInput, searchClear);

        const list = document.createElement("div");
        list.className = "history-list";
        const confirmBar = document.createElement("div");
        confirmBar.className = "history-confirm";
        confirmBar.hidden = true;
        shell.append(head, scopeBar, searchWrap, list, confirmBar);
        historyEl.append(shell);
        ui.historySignature = "";
    }

    const countEl = historyEl.querySelector<HTMLElement>(".history-head-count");
    if (countEl) {
        countEl.textContent = scopedChats.length ? `${scopedChats.length}` : "";
        countEl.hidden = !scopedChats.length;
    }
    const refreshBtnEl = historyEl.querySelector<HTMLButtonElement>(".history-refresh-btn");
    if (refreshBtnEl) {
        refreshBtnEl.classList.toggle("spinning", Boolean(ui.state.historyLoading));
        refreshBtnEl.disabled = Boolean(ui.state.historyLoading);
    }
    const scopeBarEl = historyEl.querySelector<HTMLElement>(".history-scope-bar");
    if (scopeBarEl) {
        scopeBarEl.hidden = !chats.length;
    }
    for (const btn of historyEl.querySelectorAll<HTMLButtonElement>(".history-scope-btn")) {
        const scope = btn.dataset.scope;
        if (scope === "workspace") {
            btn.classList.toggle("active", ui.historyScope === "workspace");
            btn.textContent = `当前工作区 (${workspaceChats.length})`;
        } else if (scope === "all") {
            btn.classList.toggle("active", ui.historyScope === "all");
            btn.textContent = `全部会话 (${chats.length})`;
        }
    }
    const searchWrapEl = historyEl.querySelector<HTMLElement>(".history-search-wrap");
    if (searchWrapEl) {
        searchWrapEl.hidden = scopedChats.length <= 1 && !ui.historyQuery;
    }
    const searchInputEl = historyEl.querySelector<HTMLInputElement>(".history-search");
    if (searchInputEl && searchInputEl.value !== ui.historyQuery) {
        searchInputEl.value = ui.historyQuery;
    }
    const searchClearEl = historyEl.querySelector<HTMLElement>(".history-search-clear");
    if (searchClearEl) {
        searchClearEl.hidden = !ui.historyQuery;
    }

    if (signature !== ui.historySignature) {
        ui.historySignature = signature;
        if (ui.historyConfirmId && !chats.some((c) => c.id === ui.historyConfirmId)) {
            ui.historyConfirmId = "";
        }
        renderHistoryItems(ctx);
        renderHistoryConfirm(ctx);
    }
}

export function renderHistoryConfirm(ctx: HistoryContext): void {
    const { ui, historyEl, vscode } = ctx;
    const confirmBar = historyEl.querySelector<HTMLElement>(".history-confirm");
    if (!confirmBar) {
        return;
    }
    const chats = Array.isArray(ui.state.chats) ? ui.state.chats : [];
    const target = ui.historyConfirmId ? chats.find((c) => c.id === ui.historyConfirmId) : null;
    if (!target) {
        confirmBar.hidden = true;
        confirmBar.replaceChildren();
        return;
    }
    confirmBar.hidden = false;
    confirmBar.replaceChildren();
    const text = document.createElement("div");
    text.className = "history-confirm-text";
    const name = target.title || "未命名对话";
    text.textContent = `确定从 AGY 删除「${name}」？删除后在命令行 /resume 中也会一并移除，无法恢复。`;
    const actions = document.createElement("div");
    actions.className = "history-confirm-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "history-confirm-cancel";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        ui.historyConfirmId = "";
        renderHistoryConfirm(ctx);
        renderHistoryItems(ctx);
    });
    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.className = "history-confirm-ok";
    okBtn.textContent = "确认删除";
    okBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        const id = target.id;
        ui.historyConfirmId = "";
        renderHistoryConfirm(ctx);
        vscode.postMessage({ type: "deleteChat", id });
    });
    actions.append(cancelBtn, okBtn);
    confirmBar.append(text, actions);
}

function syncHistoryFocus(ui: UiState, items: HTMLElement[]): void {
    items.forEach((node, index) => {
        node.classList.toggle("focused", index === ui.historyIndex);
    });
    const target = items[ui.historyIndex];
    if (target) {
        target.scrollIntoView({ block: "nearest" });
    }
}

export function renderHistoryItems(ctx: HistoryContext): void {
    const { ui, historyEl, vscode, setHistoryOpen } = ctx;
    const listEl = historyEl.querySelector<HTMLElement>(".history-list");
    if (!listEl) {
        return;
    }
    listEl.replaceChildren();
    const chats = Array.isArray(ui.state.chats) ? ui.state.chats : [];
    const scoped = ui.historyScope === "all"
        ? chats
        : chats.filter((chat) => chat.inWorkspace !== false);

    if (!chats.length) {
        const empty = document.createElement("div");
        empty.className = "history-empty";
        if (ui.state.historyLoading) {
            empty.innerHTML = '<div class="history-empty-title">正在读取 AGY /resume 会话...</div><div class="history-empty-note">正在从系统 agy 同步历史对话记录。</div>';
        } else {
            empty.innerHTML = '<div class="history-empty-title">暂无 AGY 对话记录</div><div class="history-empty-note">发送消息后会保存在 AGY 中；命令行 agy 的 /resume 会话也会自动显示在这里。</div>';
        }
        listEl.append(empty);
        return;
    }

    if (!scoped.length && ui.historyScope === "workspace") {
        const empty = document.createElement("div");
        empty.className = "history-empty";
        const title = document.createElement("div");
        title.className = "history-empty-title";
        title.textContent = "当前工作区暂无 AGY 对话";
        const note = document.createElement("div");
        note.className = "history-empty-note";
        note.textContent = `其他工作区中共有 ${chats.length} 条 AGY /resume 会话。`;
        const showAllBtn = document.createElement("button");
        showAllBtn.type = "button";
        showAllBtn.className = "history-empty-reset";
        showAllBtn.textContent = `查看全部 ${chats.length} 条会话`;
        showAllBtn.addEventListener("click", () => {
            ui.historyScope = "all";
            ui.historyIndex = -1;
            ui.historySignature = "";
            renderHistory(ctx);
        });
        empty.append(title, note, showAllBtn);
        listEl.append(empty);
        return;
    }

    const needle = ui.historyQuery.trim().toLowerCase();
    const filtered = needle
        ? scoped.filter((chat) => `${chat.title || ""}\n${chat.preview || ""}\n${chat.cwd || ""}`.toLowerCase().includes(needle))
        : scoped;
    if (!filtered.length) {
        const empty = document.createElement("div");
        empty.className = "history-empty";
        const title = document.createElement("div");
        title.className = "history-empty-title";
        title.textContent = `未找到匹配“${ui.historyQuery.trim()}”的对话`;
        const reset = document.createElement("button");
        reset.type = "button";
        reset.className = "history-empty-reset";
        reset.textContent = "清除搜索";
        reset.addEventListener("click", () => {
            ui.historyQuery = "";
            ui.historyIndex = -1;
            const searchInputEl = historyEl.querySelector<HTMLInputElement>(".history-search");
            const searchClearEl = historyEl.querySelector<HTMLElement>(".history-search-clear");
            if (searchInputEl) {
                searchInputEl.value = "";
                searchInputEl.focus();
            }
            if (searchClearEl) {
                searchClearEl.hidden = true;
            }
            renderHistoryItems(ctx);
        });
        empty.append(title, reset);
        listEl.append(empty);
        return;
    }

    const groups = new Map<string, ChatMeta[]>();
    for (const chat of filtered) {
        const label = historyBucket(chat.updatedAt);
        let groupList = groups.get(label);
        if (!groupList) {
            groupList = [];
            groups.set(label, groupList);
        }
        groupList.push(chat);
    }

    let flatIndex = 0;
    for (const [groupLabel, groupChats] of groups) {
        const groupHead = document.createElement("div");
        groupHead.className = "history-group";
        groupHead.textContent = groupLabel;
        listEl.append(groupHead);

        for (const chat of groupChats) {
            const isActive = chat.id === ui.state.activeId;
            const isLoading = chat.id === ui.state.loadingChatId;
            const isConfirming = ui.historyConfirmId === chat.id;
            const row = document.createElement("div");
            row.className = `history-item${isActive ? " active" : ""}${isConfirming ? " deleting" : ""}${flatIndex === ui.historyIndex ? " focused" : ""}`;
            row.dataset.chatId = chat.id;
            row.setAttribute("role", "button");
            row.tabIndex = 0;
            if (chat.cwd) {
                row.title = chat.cwd;
            }
            flatIndex += 1;

            const icon = document.createElement("span");
            icon.className = "history-item-icon";
            icon.innerHTML = chat.imported ? ICON_IMPORT : ICON_CHAT;

            const main = document.createElement("div");
            main.className = "history-item-main";

            const top = document.createElement("div");
            top.className = "history-item-top";
            const title = document.createElement("span");
            title.className = "history-title";
            title.textContent = chat.title || "未命名对话";
            top.append(title);
            if (chat.imported) {
                const badge = document.createElement("span");
                badge.className = "history-tag";
                badge.textContent = "Cursor";
                top.append(badge);
            }
            if (isLoading) {
                const loadingTag = document.createElement("span");
                loadingTag.className = "history-tag";
                loadingTag.textContent = "加载中";
                top.append(loadingTag);
            } else if (isActive) {
                const cur = document.createElement("span");
                cur.className = "history-tag current";
                cur.textContent = "当前";
                top.append(cur);
            }
            const time = document.createElement("span");
            time.className = "history-time";
            time.textContent = formatRelativeTime(chat.updatedAt);
            time.title = formatTime(chat.updatedAt);
            top.append(time);

            const sub = document.createElement("div");
            sub.className = "history-sub";
            const count = typeof chat.count === "number" ? chat.count : undefined;
            const preview = (chat.preview || "").trim();
            const showPreview = Boolean(preview) && preview !== (chat.title || "").trim();
            const parts: string[] = [];
            const dirLabel = cwdShortLabel(chat.cwd);
            if (dirLabel) {
                parts.push(dirLabel);
            }
            if (showPreview) {
                parts.push(preview);
            }
            if (count && count > 0) {
                parts.push(`${count} 条消息`);
            }
            if (typeof chat.totalTokens === "number" && chat.totalTokens > 0) {
                parts.push(`${formatTokenCount(chat.totalTokens)} tok`);
            }
            sub.textContent = parts.join(" · ") || formatTime(chat.updatedAt);

            main.append(top, sub);

            const itemActions = document.createElement("div");
            itemActions.className = "history-item-actions";

            const exportItemBtn = document.createElement("button");
            exportItemBtn.type = "button";
            exportItemBtn.className = "history-export";
            exportItemBtn.title = "导出对话";
            exportItemBtn.setAttribute("aria-label", "导出对话");
            exportItemBtn.innerHTML = ICON_EXPORT;
            exportItemBtn.addEventListener("click", (event) => {
                event.stopPropagation();
                vscode.postMessage({ type: "exportChat", id: chat.id });
            });

            const remove = document.createElement("button");
            remove.type = "button";
            remove.className = `history-del${isConfirming ? " confirming" : ""}`;
            remove.title = "删除对话";
            remove.setAttribute("aria-label", "删除对话");
            remove.innerHTML = ICON_DELETE;
            remove.addEventListener("click", (event) => {
                event.stopPropagation();
                ui.historyConfirmId = isConfirming ? "" : chat.id;
                renderHistoryConfirm(ctx);
                renderHistoryItems(ctx);
            });
            itemActions.append(exportItemBtn, remove);

            const selectThis = (): void => {
                ui.historyConfirmId = "";
                setHistoryOpen(false);
                vscode.postMessage({ type: "selectChat", id: chat.id });
            };
            row.addEventListener("click", selectThis);
            row.addEventListener("keydown", (event) => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    selectThis();
                }
            });

            row.append(icon, main, itemActions);
            listEl.append(row);
        }
    }
}

function cwdShortLabel(cwd?: string): string {
    if (!cwd) {
        return "";
    }
    const clean = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
    const parts = clean.split("/").filter(Boolean);
    if (!parts.length) {
        return clean;
    }
    return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : parts[0];
}
