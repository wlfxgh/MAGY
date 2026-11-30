import * as vscode from "vscode";
import type { CursorConversationSummary } from "../cursor/discover";
import type { TranscriptMessage } from "../cursor/parse";
import { CursorScanner } from "../cursor/scanner";
import { workspacePaths } from "../settings";
import { errorMessage } from "../util";
import { blankMessage } from "./store";
import type { StoredMessage } from "./types";
import { formatTime } from "./viewHtml";

interface CursorCache {
    key: string;
    conversations: CursorConversationSummary[];
    warnings: string[];
    fetchedAt: number;
}

interface CursorPickItem extends vscode.QuickPickItem {
    summary?: CursorConversationSummary;
    toggleAll?: boolean;
    toggleWorkspace?: boolean;
}

/** Converts a Cursor transcript entry into a persisted MAGY chat message. */
export function fromTranscript(message: TranscriptMessage): StoredMessage {
    return blankMessage(message.role, message.text, { title: message.title, imported: true });
}

/** Converts a MAGY chat message back into a Cursor transcript entry for continuation. */
export function toTranscript(message: StoredMessage): TranscriptMessage {
    return { role: message.role, text: message.text, title: message.title };
}

/** Coordinates Cursor conversation discovery caching and the QuickPick importer. */
export class CursorBridge implements vscode.Disposable {
    private readonly scanner = new CursorScanner();
    private cache: CursorCache | undefined;
    private warmPromise: Promise<CursorCache> | undefined;
    private warmKey = "";
    private warmTimer: ReturnType<typeof setTimeout> | undefined;
    private disposed = false;

    constructor(
        private readonly getCursorDataDir: () => string,
        private readonly log: (line: string) => void,
    ) {}

    dispose(): void {
        this.disposed = true;
        if (this.warmTimer) {
            clearTimeout(this.warmTimer);
            this.warmTimer = undefined;
        }
        this.scanner.dispose();
    }

    invalidate(): void {
        this.cache = undefined;
    }

    scheduleWarmup(delayMs = 800): void {
        if (this.disposed) {
            return;
        }
        if (this.warmTimer) {
            clearTimeout(this.warmTimer);
        }
        this.warmTimer = setTimeout(() => {
            this.warmTimer = undefined;
            if (!this.disposed) {
                void this.warmConversations(false);
            }
        }, delayMs);
    }

    async loadConversation(summary: CursorConversationSummary): Promise<{ title: string; messages: TranscriptMessage[] }> {
        return this.scanner.load(summary, this.getCursorDataDir() || undefined);
    }

    async pickConversation(): Promise<CursorConversationSummary | undefined> {
        const quickPick = vscode.window.createQuickPick<CursorPickItem>();
        quickPick.matchOnDescription = true;
        quickPick.matchOnDetail = true;
        const refreshButton: vscode.QuickInputButton = {
            iconPath: new vscode.ThemeIcon("refresh"),
            tooltip: "刷新 Cursor 对话列表",
        };
        quickPick.buttons = [refreshButton];

        let showAll = false;
        let closed = false;
        let settled = false;
        let latestCache: CursorCache | undefined;

        const applyCache = (cache: CursorCache): void => {
            if (closed) {
                return;
            }
            latestCache = cache;
            const workspaceItems = cache.conversations.filter((item) => item.inWorkspace);
            if (!showAll && !workspaceItems.length && cache.conversations.length) {
                showAll = true;
            }
            const visible = showAll ? cache.conversations : workspaceItems;
            const picks: CursorPickItem[] = visible.map((item) => ({
                label: item.title,
                description: [item.mode, formatTime(item.updatedAt)].filter(Boolean).join(" · "),
                detail: `${item.source === "composer" ? "Cursor 对话" : "Agent 记录"}${item.project ? ` · ${item.project}` : ""}${item.inWorkspace ? "" : " · 其他项目"}`,
                summary: item,
            }));
            if (!showAll && cache.conversations.length > workspaceItems.length) {
                picks.push({
                    label: "$(list-selection) 显示其他项目的对话",
                    description: `共 ${cache.conversations.length} 条`,
                    toggleAll: true,
                });
            } else if (showAll && workspaceItems.length > 0) {
                picks.push({
                    label: "$(folder) 仅显示当前工作区对话",
                    description: `${workspaceItems.length} 条`,
                    toggleWorkspace: true,
                });
            }
            quickPick.busy = false;
            quickPick.title = showAll ? "引入 Cursor 对话（本机）" : "引入 Cursor 对话";
            quickPick.placeholder = picks.length
                ? "选择要引入的 Cursor 对话（可输入过滤）"
                : (cache.warnings[0] ?? "没有找到 Cursor 对话");
            quickPick.items = picks;
        };

        return new Promise<CursorConversationSummary | undefined>((resolve) => {
            const finish = (result: CursorConversationSummary | undefined): void => {
                if (settled) {
                    return;
                }
                settled = true;
                closed = true;
                quickPick.dispose();
                resolve(result);
            };

            quickPick.onDidTriggerButton(async (button) => {
                if (button !== refreshButton || closed) {
                    return;
                }
                quickPick.busy = true;
                quickPick.placeholder = "正在刷新 Cursor 对话...";
                const fresh = await this.warmConversations(true);
                applyCache(fresh);
            });

            quickPick.onDidAccept(() => {
                const selected = quickPick.selectedItems[0];
                if (!selected) {
                    return;
                }
                if (selected.toggleAll) {
                    showAll = true;
                    quickPick.value = "";
                    if (latestCache) {
                        applyCache(latestCache);
                    }
                    return;
                }
                if (selected.toggleWorkspace) {
                    showAll = false;
                    quickPick.value = "";
                    if (latestCache) {
                        applyCache(latestCache);
                    }
                    return;
                }
                if (selected.summary) {
                    finish(selected.summary);
                }
            });

            quickPick.onDidHide(() => {
                finish(undefined);
            });

            const key = [this.getCursorDataDir() || "", ...workspacePaths()].join("\0");
            if (this.cache && this.cache.key === key) {
                applyCache(this.cache);
                quickPick.show();
                return;
            }

            quickPick.title = "引入 Cursor 对话";
            quickPick.placeholder = "正在后台读取 Cursor 对话...";
            quickPick.busy = true;
            quickPick.items = [];
            quickPick.show();
            void this.warmConversations(false).then((cache) => {
                applyCache(cache);
            });
        });
    }

    private warmConversations(force = false): Promise<CursorCache> {
        const userDir = this.getCursorDataDir() || "";
        const folders = workspacePaths();
        const key = [userDir, ...folders].join("\0");
        if (!force && this.cache && this.cache.key === key) {
            return Promise.resolve(this.cache);
        }
        if (!force && this.warmPromise && this.warmKey === key) {
            return this.warmPromise;
        }
        this.warmKey = key;
        const run = (async (): Promise<CursorCache> => {
            try {
                const result = await this.scanner.discover({
                    userDir: userDir || undefined,
                    workspacePaths: folders,
                    all: true,
                });
                for (const warning of result.warnings) {
                    this.log(warning);
                }
                const cache: CursorCache = {
                    key,
                    conversations: result.conversations,
                    warnings: result.warnings,
                    fetchedAt: Date.now(),
                };
                if (!this.disposed && [this.getCursorDataDir() || "", ...workspacePaths()].join("\0") === key) {
                    this.cache = cache;
                }
                return cache;
            } catch (error) {
                return {
                    key,
                    conversations: [],
                    warnings: [errorMessage(error)],
                    fetchedAt: Date.now(),
                };
            }
        })().finally(() => {
            if (this.warmPromise === run) {
                this.warmPromise = undefined;
            }
        });
        this.warmPromise = run;
        return run;
    }
}
