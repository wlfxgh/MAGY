import { createHash, randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as vscode from "vscode";
import { AcpConnection, RpcError, RequestNotSentError, canReplaceSession, isAuthError } from "../acp/connection";
import { contentText, extractDiffs, flattenOptions, readAntigravityTier, readAuthMethods, readPromptCapabilities, readPromptUsage, readStopReason } from "../acp/content";
import { buildElicitationResponse, parseElicitationRequest } from "../acp/elicitation";
import { ClientTools } from "../acp/tools";
import { loadWorkspaceAcpMcpServers } from "../agent/extensions";
import { fetchCreditsQuota, fetchUsageQuota } from "../agent/quota";
import { AgyRuntime, createAbortError, isAbortError, type RuntimeInfo } from "../agent/runtime";
import { captureContinuation, titleFrom } from "../cursor/parse";
import { agentEnv, normalizeFontSize, normalizeOutputDetail, readSettings, workspaceCwd, workspacePaths, type AgySettings } from "../settings";
import { asRecord, clip, errorMessage, normalizeProxy, normalizeSocksProxy, redactProxy, withNetworkHint } from "../util";
import { CursorBridge, fromTranscript } from "./cursorBridge";
import { formatChatAsJson, formatChatAsMarkdown, sanitizeExportFileName } from "./export";
import { ExtensionBridge } from "./extensionHandlers";
import { openChatLink, openWorkspaceFile, resolveLocalEntryUri, revealWorkspacePath } from "./fileLinks";
import { CACHED_QUOTA_KEY, loadCachedQuota, saveCachedQuota } from "./quotaCache";
import { createImageAttachment, displayLineRange, fitsAttachmentTextBudget, imageMimeFromPath, MAX_ATTACHMENT_TEXT_CHARS, MAX_IMAGE_ATTACHMENTS, MAX_IMAGE_BYTES } from "./prompt";
import { applyReplayUpdate, applyToolUpdate, finalizeReplay, finalizeThoughts } from "./sessionReplay";
import { blankMessage, createDraftChat, deleteAgyConversation, isCwdInWorkspace, isFileLockedError, isSafeSessionId, mergeSessionLists, normalizeSessionCwd, parseAcpSessionList, sanitizeStaleChatRecord, summarizeDeleteError, TokenStatsCache } from "./store";
import { sameFile } from "./fileSnapshots";
import { buildHandoff, MAX_HANDOFF_CHARS } from "./handoff";
import { preparePrompt } from "./preparePrompt";
import { TurnJournal, TurnRecorder, turnView } from "./turnJournal";
import { TurnReview } from "./turnReview";
import { applyContextUsage, applyTurnUsage } from "./tokenStats";
import type { AuthMethodView, ChatMeta, ChatRecord, CodeAttachment, CommandView, ConfigOptionView, ElicitationAction, ElicitationView, HostMessage, ImageAttachmentInput, LinkStatus, McpServerInput, ModeView, PermissionView, QuotaStateView, SkillInput, StoredMessage, TokenUsage, ViewState } from "./types";
import { formatTokenCount, formatUsage, renderChatHtml, stopLabel, withBuiltinCommands } from "./viewHtml";

const API_KEY_SECRET = "magy.geminiApiKey";
const LEGACY_API_KEY_SECRET = "mine-agy.geminiApiKey";
const PREFERRED_MODE_KEY = "magy.preferredMode";
const PREFERRED_OPTIONS_KEY = "magy.preferredOptions";
const AUTH_CONFIRMED_KEY = "magy.authConfirmed";
const ACTIVE_SESSION_KEY = "magy.activeSessionId";
const SKIP_PERMISSIONS_MODE_ID = "bypass-permissions";
const UI_LIMIT = 300;
const CANCEL_GRACE_MS = 3000;

interface PendingElicitation {
    view: ElicitationView;
    resolve: (result: unknown) => void;
}

interface Outgoing {
    chatId: string;
    chat?: ChatRecord;
    message?: StoredMessage;
    text: string;
    attachments: CodeAttachment[];
}

interface LivePrompt {
    sessionId: string;
    chat: ChatRecord;
    message: StoredMessage;
    recorder: TurnRecorder;
    contextPrompt?: string;
    updateUsage?: TokenUsage;
    finalUsage?: TokenUsage;
    stopReason?: string;
}

interface LoadingSessionState {
    foreground: boolean;
    sessionId: string;
    chat: ChatRecord;
    token: string;
}

export class ChatController implements vscode.Disposable {
    private view: vscode.WebviewView | undefined;
    private webview: vscode.Webview | undefined;
    private settings: AgySettings;
    private connection: AcpConnection | undefined;
    private readonly tools: ClientTools;
    private readonly journal: TurnJournal;
    private readonly review = new TurnReview();
    private readonly tokenCache: TokenStatsCache;
    private sessions: ChatMeta[] = [];
    private active: ChatRecord | undefined;
    private streamingChat: ChatRecord | undefined;
    private streamingChatId: string | undefined;
    private activeSessionId: string | undefined;
    private loadingSession: LoadingSessionState | undefined;
    private historyLoading = false;
    private latestSelectToken = "";
    private initialized = false;
    private protocolVersion = 1;
    private agentSupportsImage = true;
    private status: LinkStatus = "connecting";
    private statusText = "等待连接";
    private hasAuthenticatedInSession = false;
    private hasEverAuthenticated = false;
    private runtimeLabel = "未检测到";
    private runtimeBinary = "";
    private runtimeInstalled = false;
    private quota: QuotaStateView = { loading: false, groups: [] };
    private quotaPromise: Promise<void> | undefined;
    private quotaCliChain: Promise<void> = Promise.resolve();
    private initialQuotaWarmed = false;
    private quotaWarmTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly extensionBridge: ExtensionBridge;
    private readonly cursorBridge: CursorBridge;
    private busy = false;
    private awaitingIdle = false;
    private started = false;
    private disposed = false;
    private restartAfterTurn = false;
    private pendingPrompt: Outgoing | undefined;
    private readonly queue: Outgoing[] = [];
    private draft: CodeAttachment[] = [];
    private modes: ModeView[] = [];
    private currentModeId = "";
    private options: ConfigOptionView[] = [];
    private authMethods: AuthMethodView[] = [];
    private commands: CommandView[] = [];
    private permission: PermissionView | undefined;
    private readonly permissionWaiters = new Map<string, (optionId: string | null) => void>();
    private readonly elicitationQueue: PendingElicitation[] = [];
    private turnToken = "";
    private livePrompt?: LivePrompt;
    private readonly uncertainContinuations = new WeakMap<ChatRecord, LivePrompt>();
    private readonly unconfirmedMessages = new WeakSet<StoredMessage>();
    private connectionPromise: Promise<void> | undefined;
    private connectGeneration = 0;
    private connectAbort: AbortController | undefined;
    private sessionChain: Promise<void> = Promise.resolve();
    private deltaTimer: ReturnType<typeof setTimeout> | undefined;
    private cancelTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly deletedIds = new Set<string>();
    private readonly deletingIds = new Set<string>();
    private readonly connectionSessions = new Set<string>();
    private readonly pendingDeltas = new Map<string, StoredMessage>();

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly output: vscode.OutputChannel,
        private readonly runtime: AgyRuntime,
    ) {
        this.settings = readSettings();
        this.tokenCache = new TokenStatsCache(this.context.globalState);
        this.journal = new TurnJournal(this.context.workspaceState, (err) => this.output.appendLine(`保存回合记录失败：${errorMessage(err)}`));
        this.quota = loadCachedQuota(this.context.globalState);
        this.extensionBridge = new ExtensionBridge(
            () => this.disposed,
            (message) => this.post(message),
            () => this.pushStatus(),
            (reason) => this.applyExtensionChange(reason),
        );
        this.cursorBridge = new CursorBridge(
            () => this.settings.cursorDataDir || "",
            (line) => this.output.appendLine(line),
        );
        this.hasEverAuthenticated = Boolean(this.context.globalState.get<boolean>(AUTH_CONFIRMED_KEY));
        this.tools = new ClientTools(
            () => {
                const folders = workspacePaths();
                return folders.length ? folders : [workspaceCwd()];
            },
            () => !((vscode.workspace.workspaceFolders?.length ?? 0) > 0 && vscode.workspace.isTrusted === false),
        );
    }

    attach(view: vscode.WebviewView, extensionUri: vscode.Uri): void {
        this.view = view;
        const webview = view.webview;
        this.webview = webview;
        webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(extensionUri, "media"),
                vscode.Uri.joinPath(extensionUri, "out", "webview"),
            ],
        };
        webview.html = renderChatHtml(webview, extensionUri);
        webview.onDidReceiveMessage((message) => {
            void this.onMessage(message);
        });
        view.onDidChangeVisibility(() => {
            if (view.visible && this.view === view) {
                void this.extensionBridge.refresh();
            }
        });
        this.syncViewTitle();
    }

    detach(webview: vscode.Webview): void {
        if (this.webview === webview) {
            this.webview = undefined;
            this.view = undefined;
        }
    }

    toggleHistory(): void {
        this.post({ type: "toggleHistory" });
    }

    toggleSettings(): void {
        this.post({ type: "toggleSettings" });
    }

    toggleUsage(): void {
        this.post({ type: "toggleUsage" });
    }

    toggleExtensions(tab?: "mcp" | "skills"): void {
        this.post({ type: "toggleExtensions", tab });
        void this.extensionBridge.refresh();
    }

    onExtensionConfigFileSaved(fsPath: string): void {
        const lower = fsPath.replace(/\\/g, "/").toLowerCase();
        if (
            lower.endsWith("/mcp_config.json")
            || lower.endsWith("/skill.md")
            || lower.endsWith("/skill.md.disabled")
            || lower.endsWith("/skills.json")
        ) {
            void this.extensionBridge.refresh();
        }
    }

    async newChat(seed?: { title: string; text: string }): Promise<void> {
        if (this.busy) {
            void vscode.window.showWarningMessage("当前正在生成，请先停止后再新建对话");
            return;
        }
        this.clearPendingDeltas();
        this.latestSelectToken = randomUUID();
        if (!seed && this.active && !this.active.messages.length && !this.active.imported) {
            this.active.updatedAt = Date.now();
            if (this.status === "ready") {
                this.statusText = this.readyLabel();
            }
            this.postSnapshot();
            await this.focus();
            return;
        }
        const chat = createDraftChat({ cwd: workspaceCwd() });
        if (seed) {
            chat.needsContext = true;
            chat.importedHistory = { source: "handoff", title: seed.title, omitted: 0, blocks: [seed.text] };
            chat.messages.push(blankMessage("system", `已带入「${seed.title}」的交接摘要。输入下一步任务后，摘要将随首次请求发送。`));
            this.draft = [];
            this.pendingPrompt = undefined;
        }
        this.active = chat;
        this.activeSessionId = undefined;
        this.rememberActiveSession(undefined);
        if (this.status === "ready") {
            this.statusText = this.readyLabel();
        }
        this.sessions = mergeSessionLists(this.sessions, this.active, workspacePaths());
        this.postSnapshot();
        await this.focus();
        if (this.connection && this.initialized) {
            try {
                await this.bindSession(chat);
            } catch (error) {
                this.fail(withNetworkHint(error));
            }
        }
    }

    async importCursor(): Promise<void> {
        if (this.busy) {
            void vscode.window.showWarningMessage("当前正在生成，请先停止后再引入 Cursor 对话");
            return;
        }
        if (!this.view?.visible) {
            await this.focus();
        }
        const picked = await this.cursorBridge.pickConversation();
        if (!picked) {
            return;
        }
        const loaded = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: "正在引入 Cursor 对话",
        }, () => this.cursorBridge.loadConversation(picked));
        const title = loaded.title || picked.title;
        const source = loaded.messages;
        const visible = source.length > UI_LIMIT ? source.slice(-UI_LIMIT) : source;
        const omitted = source.length - visible.length;
        const messages: StoredMessage[] = [
            blankMessage("system", omitted
                ? `已导入 Cursor 对话「${title}」（已折叠较早的 ${omitted} 条），发送消息时将写入新的 AGY 会话并继续对话。`
                : `已导入 Cursor 对话「${title}」，发送消息时将写入新的 AGY 会话并继续对话。`, { imported: true }),
            ...visible.map((message) => fromTranscript(message)),
        ];
        this.clearPendingDeltas();
        this.latestSelectToken = randomUUID();
        const chat = createDraftChat({
            title,
            cwd: workspaceCwd(),
            imported: true,
            draft: true,
            needsContext: source.some((message) => message.role === "user" || message.role === "assistant"),
            importedHistory: { ...captureContinuation(source), title },
            messages,
        });
        this.active = chat;
        this.activeSessionId = undefined;
        this.rememberActiveSession(undefined);
        if (this.status === "ready") {
            this.statusText = this.readyLabel();
        }
        this.sessions = mergeSessionLists(this.sessions, this.active, workspacePaths());
        this.postSnapshot();
        if (this.connection && this.initialized && this.status !== "auth") {
            try {
                await this.bindSession(chat);
            } catch (error) {
                this.fail(withNetworkHint(error));
            }
        }
    }

    async checkRuntime(): Promise<void> {
        if (this.busy) {
            void vscode.window.showWarningMessage("当前正在生成，请稍后再检测系统 CLI");
            return;
        }
        const installed = await this.runtime.inspectInstalled(this.settings.binaryPath || undefined);
        if (this.disposed) {
            return;
        }
        if (!installed) {
            this.stopProcess();
            this.runtimeInstalled = false;
            this.runtimeBinary = "";
            this.runtimeLabel = "未检测到";
            this.status = "setup";
            this.statusText = this.settings.binaryPath
                ? `未找到指定路径：${this.settings.binaryPath}`
                : "未检测到系统 agy";
            this.pushStatus();
            void vscode.window.showWarningMessage(this.settings.binaryPath
                ? `未找到指定的 Antigravity CLI：${this.settings.binaryPath}`
                : "未在系统 PATH 或常见目录中找到 agy，请先安装系统 Antigravity CLI 或在设置中指定 magy.binaryPath");
            return;
        }
        this.runtimeInstalled = true;
        this.runtimeBinary = installed.binary;
        this.runtimeLabel = formatRuntimeLabel(installed);
        this.stopProcess();
        this.status = "connecting";
        this.statusText = `已检测到 ${this.runtimeLabel}，正在连接`;
        this.pushStatus();
        void this.rebindActiveAfterRestart();
        void vscode.window.showInformationMessage(`已检测到 Antigravity CLI (${this.runtimeLabel})：${installed.binary}`);
    }

    async setApiKey(): Promise<void> {
        await this.login("gemini-api-key");
    }

    async loginGoogle(): Promise<void> {
        await this.login("oauth-personal");
    }

    async logout(): Promise<void> {
        if (this.busy) {
            void vscode.window.showWarningMessage("当前正在生成，请先停止后再退出登录");
            return;
        }
        const confirmed = await vscode.window.showWarningMessage(
            "确定退出当前 Antigravity 登录状态吗？退出后本机共用该凭证的会话需要重新登录。",
            { modal: true },
            "退出登录",
        );
        if (confirmed !== "退出登录") {
            return;
        }
        if (this.runtimeInstalled) {
            try {
                if (!this.connection || !this.initialized) {
                    await this.ensureConnection();
                }
                const conn = this.connection;
                if (conn && this.initialized) {
                    try {
                        await conn.request("logout", {}, 10000);
                    } catch (error) {
                        if (error instanceof RpcError && error.code === -32601) {
                            await conn.request("auth/logout", {}, 10000);
                        } else {
                            throw error;
                        }
                    }
                }
            } catch (error) {
                if (!isAbortError(error)) {
                    this.output.appendLine(`退出登录通知失败：${withNetworkHint(error)}`);
                }
            }
        }
        await this.context.secrets.delete(API_KEY_SECRET);
        await this.context.secrets.delete(LEGACY_API_KEY_SECRET);
        this.hasAuthenticatedInSession = false;
        this.hasEverAuthenticated = false;
        await this.context.globalState.update(AUTH_CONFIRMED_KEY, false);
        this.quota = { loading: false, groups: [] };
        await this.context.globalState.update(CACHED_QUOTA_KEY, undefined);
        this.sessions = [];
        this.activeSessionId = undefined;
        this.rememberActiveSession(undefined);
        if (this.active) {
            this.active.acpSessionId = undefined;
        }
        this.stopProcess();
        this.status = "auth";
        this.statusText = "已退出登录，请重新登录";
        this.ensureFallbackAuth();
        this.pushStatus();
        void vscode.window.showInformationMessage("已退出 Antigravity 登录");
    }

    async exportChat(chatId?: string): Promise<void> {
        let chat: ChatRecord | undefined;
        const targetId = chatId?.trim();
        if (!targetId || targetId === this.active?.id || targetId === this.active?.acpSessionId) {
            chat = this.active;
        } else {
            if (this.busy) {
                void vscode.window.showWarningMessage("当前正在生成，请先停止后再导出其他对话");
                return;
            }
            const meta = this.sessions.find((item) => item.id === targetId);
            chat = await this.loadChatForExport(targetId, meta);
        }
        if (!chat || !chat.messages.length) {
            void vscode.window.showInformationMessage("当前对话暂无可导出的内容");
            return;
        }
        const baseDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir();
        const fileName = `${sanitizeExportFileName(chat.title)}.md`;
        const defaultUri = vscode.Uri.file(path.join(baseDir, fileName));
        const targetUri = await vscode.window.showSaveDialog({
            defaultUri,
            saveLabel: "导出对话",
            filters: {
                Markdown: ["md"],
                JSON: ["json"],
            },
        });
        if (!targetUri) {
            return;
        }
        const isJson = targetUri.fsPath.toLowerCase().endsWith(".json");
        const content = isJson ? formatChatAsJson(chat) : formatChatAsMarkdown(chat);
        await fs.writeFile(targetUri.fsPath, content, "utf8");
        const choice = await vscode.window.showInformationMessage(
            `已导出对话至 ${path.basename(targetUri.fsPath)}`,
            "打开文件",
        );
        if (choice === "打开文件") {
            const doc = await vscode.workspace.openTextDocument(targetUri);
            await vscode.window.showTextDocument(doc, { preview: true });
        }
    }

    async toggleSkipPermissions(): Promise<void> {
        const next = !this.settings.dangerouslySkipPermissions;
        await vscode.workspace.getConfiguration("magy").update("dangerouslySkipPermissions", next, vscode.ConfigurationTarget.Global);
        void vscode.window.showInformationMessage(next
            ? "已开启跳过权限模式 (--dangerously-skip-permissions)"
            : "已关闭跳过权限模式");
    }

    onWorkspaceFoldersChanged(): void {
        this.cursorBridge.invalidate();
        this.cursorBridge.scheduleWarmup(600);
        const roots = workspacePaths();
        this.sessions = this.sessions.map((item) => ({
            ...item,
            inWorkspace: isCwdInWorkspace(item.cwd, roots),
        }));
        if (this.active) {
            this.active.inWorkspace = isCwdInWorkspace(this.active.cwd, roots);
        }
        this.pushStatus();
        void this.extensionBridge.refresh();
    }

    onSettingsChanged(): void {
        const prev = this.settings;
        const prevSkip = this.isSkipPermissions();
        this.settings = readSettings();
        if (prev.cursorDataDir !== this.settings.cursorDataDir) {
            this.cursorBridge.invalidate();
            this.cursorBridge.scheduleWarmup(600);
        }
        const nextSkip = this.isSkipPermissions();
        if (nextSkip) {
            this.approvePendingPermissions();
        }
        const processChanged = prev.proxy !== this.settings.proxy
            || prev.socksProxy !== this.settings.socksProxy
            || prev.noProxy !== this.settings.noProxy
            || prev.binaryPath !== this.settings.binaryPath
            || prev.sandbox !== this.settings.sandbox
            || prev.dangerouslySkipPermissions !== this.settings.dangerouslySkipPermissions
            || prev.extraArgs.join("\0") !== this.settings.extraArgs.join("\0");
        if (!processChanged) {
            this.pushStatus();
            return;
        }
        if (!this.runtimeInstalled && (this.status === "setup" || this.status === "error")) {
            void this.syncUninstalledAfterSettings();
            return;
        }
        if (this.busy) {
            this.restartAfterTurn = true;
            this.statusText = "设置已更改，当前回合结束后重连";
            this.pushStatus();
            return;
        }
        const relink = this.status === "auth"
            || this.status === "connecting"
            || this.status === "disconnected"
            || this.status === "error"
            || !(this.active?.messages.length)
            || prevSkip !== nextSkip;
        this.stopProcess();
        if (relink) {
            void this.rebindActiveAfterRestart();
            return;
        }
        this.status = "disconnected";
        this.statusText = "设置已更新，下次发送时重新连接";
        this.pushStatus();
    }

    private async syncUninstalledAfterSettings(): Promise<void> {
        const installed = await this.runtime.inspectInstalled(this.settings.binaryPath || undefined);
        if (installed) {
            this.runtimeInstalled = true;
            this.runtimeBinary = installed.binary;
            this.runtimeLabel = formatRuntimeLabel(installed);
            void this.rebindActiveAfterRestart();
            return;
        }
        this.pushStatus();
    }

    private async rebindActiveAfterRestart(): Promise<void> {
        try {
            await this.connectAndRestore();
        } catch (error) {
            if (isAbortError(error)) {
                return;
            }
            this.fail(withNetworkHint(error));
        }
    }

    private async writeSetting(key: string, value: unknown): Promise<void> {
        const cfg = vscode.workspace.getConfiguration("magy");
        const inspected = cfg.inspect(key);
        await cfg.update(key, value, vscode.ConfigurationTarget.Global);
        if (inspected?.workspaceValue !== undefined) {
            await cfg.update(key, value, vscode.ConfigurationTarget.Workspace);
        }
        if (inspected?.workspaceFolderValue !== undefined && vscode.workspace.workspaceFolders?.length) {
            for (const folder of vscode.workspace.workspaceFolders) {
                const folderCfg = vscode.workspace.getConfiguration("magy", folder.uri);
                if (folderCfg.inspect(key)?.workspaceFolderValue !== undefined) {
                    await folderCfg.update(key, value, vscode.ConfigurationTarget.WorkspaceFolder);
                }
            }
        }
    }

    private async setProxy(value: string): Promise<void> {
        const proxy = normalizeProxy(value);
        const cfg = vscode.workspace.getConfiguration("magy");
        const current = normalizeProxy(String(cfg.get("proxy", "") ?? ""));
        if (proxy === current && proxy === this.network().proxy) {
            return;
        }
        try {
            await this.writeSetting("proxy", proxy);
        } catch (error) {
            void vscode.window.showErrorMessage(`保存代理设置失败：${errorMessage(error)}`);
            this.pushStatus();
        }
    }

    private async updateSettings(rawPatch: unknown): Promise<void> {
        const patch = asRecord(rawPatch);
        try {
            if (typeof patch.proxy === "string") {
                await this.writeSetting("proxy", normalizeProxy(patch.proxy));
            }
            if (typeof patch.socksProxy === "string") {
                await this.writeSetting("socksProxy", normalizeSocksProxy(patch.socksProxy));
            }
            if (typeof patch.noProxy === "string") {
                await this.writeSetting("noProxy", patch.noProxy.trim() || "localhost,127.0.0.1,::1");
            }
            if (typeof patch.dangerouslySkipPermissions === "boolean") {
                await this.writeSetting("dangerouslySkipPermissions", patch.dangerouslySkipPermissions);
            }
            if (typeof patch.sandbox === "boolean") {
                await this.writeSetting("sandbox", patch.sandbox);
            }
            if (typeof patch.binaryPath === "string") {
                await this.writeSetting("binaryPath", patch.binaryPath.trim());
            }
            if (typeof patch.cursorDataDir === "string") {
                await this.writeSetting("cursorDataDir", patch.cursorDataDir.trim());
            }
            if (patch.fontSize !== undefined) {
                await this.writeSetting("fontSize", normalizeFontSize(patch.fontSize));
            }
            if (patch.outputDetail !== undefined) {
                await this.writeSetting("outputDetail", normalizeOutputDetail(patch.outputDetail));
            }
        } catch (error) {
            void vscode.window.showErrorMessage(`保存设置失败：${errorMessage(error)}`);
        }
        this.settings = readSettings();
        this.pushStatus();
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.clearCancelTimer();
        if (this.deltaTimer) {
            clearTimeout(this.deltaTimer);
            this.deltaTimer = undefined;
        }
        if (this.quotaWarmTimer) {
            clearTimeout(this.quotaWarmTimer);
            this.quotaWarmTimer = undefined;
        }
        if (this.streamingChat) {
            sanitizeStaleChatRecord(this.streamingChat);
        }
        if (this.active && this.active !== this.streamingChat) {
            sanitizeStaleChatRecord(this.active);
        }
        this.busy = false;
        this.awaitingIdle = false;
        this.streamingChat = undefined;
        this.streamingChatId = undefined;
        this.loadingSession = undefined;
        this.historyLoading = false;
        this.pendingPrompt = undefined;
        this.queue.length = 0;
        this.turnToken = randomUUID();
        this.review.dispose();
        this.cursorBridge.dispose();
        this.stopProcess("cancelled");
    }

    private async onMessage(message: unknown): Promise<void> {
        const record = asRecord(message);
        try {
            switch (record.type) {
                case "ready":
                    if (!this.started) {
                        this.started = true;
                        await this.bootstrap();
                    } else {
                        this.postSnapshot();
                    }
                    return;
                case "send":
                    await this.send(String(record.text ?? ""));
                    return;
                case "previewPrompt": {
                    const chat = this.active;
                    const conditional = chat && (this.uncertainContinuations.has(chat) || (chat.acpSessionId &&
                        (!this.connection || !this.initialized || this.status === "auth" || this.activeSessionId !== chat.acpSessionId)));
                    const mode = conditional ? "conditional" : chat?.needsContext ? "attached" : "none";
                    const text = String(record.text ?? "");
                    const { preview } = preparePrompt(chat, text, this.draft, mode, (item) => !this.unconfirmedMessages.has(item));
                    preview.queued = this.busy;
                    preview.localCommand = !this.draft.length && /^\/(usage|quota|mcp|skills?)$/i.test(text.trim());
                    this.post({ type: "promptPreview", requestId: Number(record.requestId), preview });
                    return;
                }
                case "makeHandoff": {
                    const chat = this.active;
                    if (chat?.messages.length) {
                        this.post({ type: "handoffDraft", chatId: chat.id, text: buildHandoff(chat, (item) => !this.unconfirmedMessages.has(item)) });
                    }
                    return;
                }
                case "continueHandoff":
                case "saveHandoff": {
                    const text = String(record.text ?? "");
                    if (!text.trim() || text.length > MAX_HANDOFF_CHARS || !this.active || this.active.id !== record.chatId) { return; }
                    if (record.type === "saveHandoff") {
                        await this.saveHandoff(this.active.title, text).catch((err) => vscode.window.showErrorMessage(errorMessage(err)));
                    } else if (!this.busy && !this.loadingSession) {
                        await this.newChat({ title: this.active.title, text });
                        this.post({ type: "handoffStarted" });
                    }
                    return;
                }
                case "viewTurnFile":
                case "undoTurnFile":
                    await this.reviewTurnFile(String(record.turnId), String(record.fileId), record.type === "undoTurnFile")
                        .catch((err) => vscode.window.showErrorMessage(errorMessage(err)));
                    return;
                case "compactChat":
                    await this.compactChat();
                    return;
                case "removeAttachment":
                    this.draft = this.draft.filter((item) => item.id !== String(record.id ?? ""));
                    this.pushStatus();
                    return;
                case "pickImages":
                    await this.pickImages();
                    return;
                case "addImages":
                    await this.addImages(Array.isArray(record.images) ? record.images : []);
                    return;
                case "cancel":
                    this.cancel();
                    return;
                case "newChat":
                    await this.newChat();
                    return;
                case "refreshHistory":
                    await this.refreshSessions(true);
                    return;
                case "selectChat":
                    await this.selectChat(String(record.id ?? ""));
                    return;
                case "deleteChat":
                    await this.deleteChat(String(record.id ?? ""));
                    return;
                case "importCursor":
                    await this.importCursor();
                    return;
                case "setOption":
                    await this.setOption(String(record.configId ?? ""), String(record.value ?? ""));
                    return;
                case "setMode":
                    await this.setMode(String(record.modeId ?? ""));
                    return;
                case "permission":
                    this.resolvePermission(String(record.requestId ?? ""), typeof record.optionId === "string" ? record.optionId : null);
                    return;
                case "elicitation": {
                    const actionRaw = record.action;
                    const action: ElicitationAction = actionRaw === "accept" || actionRaw === "decline"
                        ? actionRaw
                        : "cancel";
                    this.resolveElicitation(String(record.requestId ?? ""), action, asRecord(record.content));
                    return;
                }
                case "login":
                    await this.login(String(record.methodId ?? ""));
                    return;
                case "logout":
                    await this.logout();
                    return;
                case "exportChat":
                    await this.exportChat(typeof record.id === "string" && record.id ? record.id : undefined);
                    return;
                case "setProxy":
                    await this.setProxy(String(record.proxy ?? ""));
                    return;
                case "updateSettings":
                    await this.updateSettings(record.patch);
                    return;
                case "setApiKey":
                    await this.setApiKey();
                    return;
                case "openIdeSettings":
                    await vscode.commands.executeCommand("workbench.action.openSettings", "magy.");
                    return;
                case "retry":
                    await this.retry();
                    return;
                case "checkRuntime":
                    await this.checkRuntime();
                    return;
                case "startSetup":
                    await this.startSetup(
                        typeof record.binaryPath === "string" ? record.binaryPath : undefined,
                        typeof record.proxy === "string" ? record.proxy : undefined,
                    );
                    return;
                case "moveView":
                    await vscode.commands.executeCommand("magy.moveView");
                    return;
                case "showLog":
                    this.output.show(true);
                    return;
                case "refreshQuota":
                    void this.refreshQuota(Boolean(record.force));
                    return;
                case "openLink":
                    await openChatLink(String(record.href ?? ""));
                    return;
                case "openFile":
                    await openWorkspaceFile(
                        String(record.path ?? ""),
                        typeof record.line === "number" && Number.isFinite(record.line) ? record.line : undefined,
                    );
                    return;
                case "revealPath":
                    await revealWorkspacePath(String(record.path ?? ""));
                    return;
                case "addDroppedPaths":
                    await this.addDroppedPaths(Array.isArray(record.items) ? record.items : []);
                    return;
                case "refreshExtensions":
                    void this.extensionBridge.refresh();
                    return;
                case "saveMcpServer":
                    await this.extensionBridge.saveMcp(asRecord(record.server) as unknown as McpServerInput);
                    return;
                case "toggleMcpServer":
                    await this.extensionBridge.toggleMcp(
                        record.scope === "workspace" ? "workspace" : "global",
                        String(record.name ?? ""),
                        Boolean(record.enabled),
                    );
                    return;
                case "deleteMcpServer":
                    await this.extensionBridge.deleteMcp(
                        record.scope === "workspace" ? "workspace" : "global",
                        String(record.name ?? ""),
                    );
                    return;
                case "openMcpConfig":
                    await this.extensionBridge.openMcpConfig(record.scope === "workspace" ? "workspace" : "global");
                    return;
                case "saveSkill":
                    await this.extensionBridge.saveSkill(asRecord(record.skill) as unknown as SkillInput);
                    return;
                case "loadSkillDetail":
                    await this.extensionBridge.loadSkillDetail(String(record.id ?? ""));
                    return;
                case "toggleSkill":
                    await this.extensionBridge.toggleSkill(String(record.id ?? ""), Boolean(record.enabled));
                    return;
                case "deleteSkill":
                    await this.extensionBridge.deleteSkill(String(record.id ?? ""));
                    return;
                case "openSkillFile":
                    await openWorkspaceFile(String(record.filePath ?? ""));
                    return;
                case "openSkillsConfig":
                    await this.extensionBridge.openSkillsConfig(record.scope === "workspace" ? "workspace" : "global");
                    return;
                default:
                    return;
            }
        } catch (error) {
            if (isAbortError(error)) {
                return;
            }
            this.fail(withNetworkHint(error));
        }
    }

    private async bootstrap(): Promise<void> {
        await this.current();
        this.ensureFallbackAuth();
        void this.extensionBridge.refresh();
        const installed = await this.runtime.inspectInstalled(this.settings.binaryPath || undefined);
        if (!installed) {
            this.runtimeInstalled = false;
            this.runtimeBinary = "";
            this.runtimeLabel = "未检测到";
            this.status = "setup";
            this.statusText = "未检测到系统 agy";
            this.postSnapshot();
            this.cursorBridge.scheduleWarmup(800);
            return;
        }
        this.runtimeInstalled = true;
        this.runtimeBinary = installed.binary;
        this.runtimeLabel = formatRuntimeLabel(installed);
        this.status = "connecting";
        this.statusText = "等待连接";
        this.postSnapshot();
        this.cursorBridge.scheduleWarmup(800);
        try {
            await this.connectAndRestore();
        } catch (error) {
            if (isAbortError(error)) {
                return;
            }
            this.fail(withNetworkHint(error));
        }
    }

    private async startSetup(rawBinaryPath?: string, rawProxy?: string): Promise<void> {
        const cfg = vscode.workspace.getConfiguration("magy");
        if (typeof rawBinaryPath === "string") {
            const nextPath = rawBinaryPath.trim();
            const currentPath = String(cfg.get("binaryPath", "") ?? "").trim();
            if (nextPath !== currentPath) {
                try {
                    await this.writeSetting("binaryPath", nextPath);
                } catch (error) {
                    void vscode.window.showErrorMessage(`保存路径设置失败：${errorMessage(error)}`);
                }
                this.settings = readSettings();
            }
        }
        if (typeof rawProxy === "string") {
            const normalized = normalizeProxy(rawProxy);
            const currentExplicit = normalizeProxy(String(cfg.get("proxy", "") ?? ""));
            if (normalized !== currentExplicit) {
                try {
                    await this.writeSetting("proxy", normalized);
                } catch (error) {
                    void vscode.window.showErrorMessage(`保存代理设置失败：${errorMessage(error)}`);
                }
                this.settings = readSettings();
            }
        }
        this.stopProcess();
        this.status = "connecting";
        this.statusText = "正在检测系统 Antigravity CLI";
        this.pushStatus();
        try {
            await this.connectAndRestore();
        } catch (error) {
            if (isAbortError(error)) {
                return;
            }
            this.fail(withNetworkHint(error));
        }
    }

    private async retry(): Promise<void> {
        this.stopProcess("cancelled");
        this.status = "connecting";
        this.statusText = "正在重新连接";
        this.pushStatus();
        try {
            await this.connectAndRestore();
        } catch (error) {
            if (isAbortError(error)) {
                return;
            }
            this.fail(withNetworkHint(error));
        }
    }

    async addSelection(): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.selections.every((item) => item.isEmpty)) {
            void vscode.window.showInformationMessage("先在编辑器中选中代码或文本");
            return;
        }
        const document = editor.document;
        const relative = document.uri.scheme === "file"
            ? vscode.workspace.asRelativePath(document.uri, false)
            : path.basename(document.fileName);
        const relativePath = relative.replace(/\\/g, "/");
        let added = 0;
        let skipped = 0;
        for (const selection of editor.selections) {
            if (selection.isEmpty) {
                continue;
            }
            const text = document.getText(selection);
            if (!text.trim()) {
                continue;
            }
            const range = displayLineRange(selection.start.line, selection.end.line, selection.end.character);
            const attachment: CodeAttachment = {
                id: randomUUID(),
                kind: "selection",
                fileName: path.basename(relativePath),
                relativePath,
                languageId: document.languageId,
                startLine: range.startLine,
                endLine: range.endLine,
                text: clip(text, 20000),
            };
            if (this.appendTextDraft(attachment)) {
                added++;
            } else {
                skipped++;
            }
        }
        this.warnSkippedAttachments(skipped);
        if (!added) {
            return;
        }
        await this.focus();
        this.pushStatus();
    }

    async addPaths(uris: readonly vscode.Uri[]): Promise<void> {
        const list = uris.length
            ? uris
            : (vscode.window.activeTextEditor ? [vscode.window.activeTextEditor.document.uri] : []);
        if (!list.length) {
            void vscode.window.showInformationMessage("先选中或右键点击一个文件或目录");
            return;
        }
        const added = await this.attachUris(list);
        if (!added) {
            return;
        }
        await this.focus();
        this.pushStatus();
    }

    private async addDroppedPaths(rawItems: readonly unknown[]): Promise<void> {
        const uris: vscode.Uri[] = [];
        const seen = new Set<string>();
        for (const item of rawItems) {
            const raw = String(item ?? "").trim();
            if (!raw) {
                continue;
            }
            const resolved = await this.resolveDropTarget(raw);
            if (!resolved) {
                continue;
            }
            const key = resolved.fsPath.toLowerCase();
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            uris.push(resolved);
        }
        if (!uris.length) {
            return;
        }
        const added = await this.attachUris(uris);
        if (added) {
            this.pushStatus();
        }
    }

    private async pickImages(): Promise<void> {
        if (this.initialized && !this.agentSupportsImage) {
            void vscode.window.showWarningMessage("当前连接的 Antigravity CLI 暂不支持图片输入");
            return;
        }
        const picked = await vscode.window.showOpenDialog({
            canSelectMany: true,
            canSelectFolders: false,
            openLabel: "添加图片",
            filters: { 图片: ["png", "jpg", "jpeg", "webp", "gif"] },
        });
        if (!picked?.length || this.disposed) {
            return;
        }
        const added = await this.attachUris(picked);
        if (added) {
            await this.focus();
            this.pushStatus();
        }
    }

    private async addImages(rawItems: readonly unknown[]): Promise<void> {
        if (this.initialized && !this.agentSupportsImage) {
            void vscode.window.showWarningMessage("当前连接的 Antigravity CLI 暂不支持图片输入");
            return;
        }
        let added = 0;
        const errors: string[] = [];
        for (const item of rawItems) {
            const record = asRecord(item);
            const result = this.appendImageDraft({
                fileName: typeof record.fileName === "string" ? record.fileName : undefined,
                mimeType: String(record.mimeType ?? ""),
                data: String(record.data ?? ""),
                sizeBytes: typeof record.sizeBytes === "number" ? record.sizeBytes : undefined,
                relativePath: typeof record.relativePath === "string" ? record.relativePath : undefined,
            });
            if (result.added) {
                added += 1;
            } else if (result.error && !errors.includes(result.error)) {
                errors.push(result.error);
            }
        }
        if (errors.length) {
            void vscode.window.showWarningMessage(errors[0]);
        }
        if (added) {
            this.pushStatus();
        }
    }

    private appendImageDraft(input: ImageAttachmentInput): { added: boolean; error?: string } {
        const created = createImageAttachment(input, randomUUID());
        if (!created.attachment) {
            return { added: false, error: created.error };
        }
        const key = attachmentKey(created.attachment);
        const already = this.draft.some((item) => attachmentKey(item) === key);
        const imageCount = this.draft.filter((item) => item.kind === "image").length;
        if (!already && imageCount >= MAX_IMAGE_ATTACHMENTS) {
            return { added: false, error: `单条消息最多添加 ${MAX_IMAGE_ATTACHMENTS} 张图片` };
        }
        this.draft = this.draft.filter((item) => attachmentKey(item) !== key);
        this.draft.push(created.attachment);
        return { added: true };
    }

    private appendTextDraft(attachment: CodeAttachment): boolean {
        const key = attachmentKey(attachment);
        const draft = this.draft.filter((item) => item.kind === "image" || attachmentKey(item) !== key);
        draft.push(attachment);
        if (!fitsAttachmentTextBudget(draft)) {
            return false;
        }
        this.draft = draft;
        return true;
    }

    private warnSkippedAttachments(skipped: number): void {
        if (skipped) {
            void vscode.window.showWarningMessage(`单条消息的文本附件上限为 ${MAX_ATTACHMENT_TEXT_CHARS} 个字符，已跳过 ${skipped} 个附件。可缩小选区或仅添加文件路径。`);
        }
    }

    private async attachUris(uris: readonly vscode.Uri[]): Promise<number> {
        let added = 0;
        let skipped = 0;
        const errors: string[] = [];
        for (const uri of uris) {
            if (uri.scheme !== "file") {
                continue;
            }
            let isDir = false;
            let fileSize = 0;
            try {
                const stat = await fs.stat(uri.fsPath);
                isDir = stat.isDirectory();
                fileSize = stat.size;
            } catch {
                continue;
            }
            const relative = vscode.workspace.asRelativePath(uri, false);
            const relativePath = (relative || uri.fsPath).replace(/\\/g, "/");
            const fileName = path.basename(relativePath) || relativePath;
            const imageMime = !isDir ? imageMimeFromPath(uri.fsPath) : undefined;
            if (imageMime && (!this.initialized || this.agentSupportsImage)) {
                if (fileSize > MAX_IMAGE_BYTES) {
                    const msg = `图片 ${fileName} 超过 ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB 上限`;
                    if (!errors.includes(msg)) {
                        errors.push(msg);
                    }
                    continue;
                }
                try {
                    const bytes = await fs.readFile(uri.fsPath);
                    const res = this.appendImageDraft({
                        fileName,
                        mimeType: imageMime,
                        data: bytes.toString("base64"),
                        sizeBytes: bytes.length,
                        relativePath,
                    });
                    if (res.added) {
                        added += 1;
                    } else if (res.error && !errors.includes(res.error)) {
                        errors.push(res.error);
                    }
                } catch (error) {
                    const msg = `读取图片 ${fileName} 失败：${errorMessage(error)}`;
                    if (!errors.includes(msg)) {
                        errors.push(msg);
                    }
                }
                continue;
            }
            const attachment: CodeAttachment = {
                id: randomUUID(),
                kind: isDir ? "directory" : "file",
                fileName,
                relativePath,
                languageId: "",
                startLine: 0,
                endLine: 0,
                text: "",
            };
            if (this.appendTextDraft(attachment)) {
                added++;
            } else {
                skipped++;
            }
        }
        if (errors.length) {
            void vscode.window.showWarningMessage(errors[0]);
        }
        this.warnSkippedAttachments(skipped);
        return added;
    }

    private async resolveDropTarget(raw: string): Promise<vscode.Uri | undefined> {
        if (/^file:\/\//i.test(raw)) {
            try {
                const parsed = vscode.Uri.parse(raw);
                if (parsed.scheme === "file") {
                    const stat = await fs.stat(parsed.fsPath);
                    if (stat.isFile() || stat.isDirectory()) {
                        return parsed;
                    }
                }
            } catch {
                return undefined;
            }
            return undefined;
        }
        const cleaned = raw.replace(/^["']|["']$/g, "").replace(/^\/([A-Za-z]:[\\/])/, "$1").trim();
        if (!cleaned || /^https?:\/\//i.test(cleaned)) {
            return undefined;
        }
        const resolved = await resolveLocalEntryUri(cleaned, true);
        return resolved;
    }

    private async saveHandoff(title: string, text: string): Promise<void> {
        const target = await vscode.window.showSaveDialog({ title: "保存交接摘要", filters: { Markdown: ["md"] },
            defaultUri: vscode.Uri.file(path.join(workspaceCwd(), `${sanitizeExportFileName(title)}-交接.md`)) });
        if (!target) { return; }
        if (vscode.workspace.textDocuments.some((doc) => doc.isDirty && (doc.uri.toString() === target.toString()
            || (target.scheme === "file" && doc.uri.scheme === "file" && sameFile(doc.uri.fsPath, target.fsPath))))) {
            void vscode.window.showWarningMessage("目标文件有未保存的编辑，请先保存或选择另一个文件。");
            return;
        }
        await vscode.workspace.fs.writeFile(target, Buffer.from(text, "utf8"));
        void vscode.window.showInformationMessage(`已保存交接摘要至 ${target.fsPath}`);
    }

    private async reviewTurnFile(turnId: string, fileId: string, undo: boolean): Promise<void> {
        const chat = this.active;
        const turn = chat?.acpSessionId && this.journal.get(chat.acpSessionId, turnId);
        const file = turn && turn.files.find((item) => item.id === fileId);
        if (!chat || !turn || !file) {
            void vscode.window.showInformationMessage("该回合的本地记录已过期，可在原工具卡片中查看 AGY 报告。");
            return;
        }
        if (!undo) { await this.review.show(file); return; }
        const available = () => !!(this.active === chat && !this.busy && !this.loadingSession && vscode.workspace.isTrusted
            && chat.acpSessionId && this.journal.get(chat.acpSessionId, turnId) === turn);
        if (!available()) {
            void vscode.window.showInformationMessage("请在受信任的工作区中等待当前回合结束后撤销。");
            return;
        }
        if (await this.review.undo(file, workspacePaths, available)) {
            this.journal.put(turn);
            const message = chat.messages.find((item) => item.turn?.id === turnId);
            if (message) { message.turn = turnView(turn); this.queueDelta(chat, message); }
        }
    }

    async compactChat(): Promise<void> {
        if (this.busy || this.loadingSession) {
            return;
        }
        const chat = await this.current();
        await this.runPrompt(chat, { chatId: chat.id, chat, text: "/compact", attachments: [] });
    }

    private async send(text: string): Promise<void> {
        const trimmed = text.trim();
        const attachments = this.draft.slice();
        if (!trimmed && !attachments.length) {
            return;
        }
        if ((this.loadingSession && (this.loadingSession.foreground || !this.busy)) || this.deletingIds.size > 0) {
            void vscode.window.showInformationMessage(this.deletingIds.size > 0 ? "正在删除历史对话，请稍后再试" : "正在加载历史对话，请稍后再试");
            return;
        }
        if (!attachments.length && /^\/(usage|quota)$/i.test(trimmed)) {
            this.post({ type: "toggleUsage", open: true });
            void this.refreshQuota(true);
            return;
        }
        if (!attachments.length && /^\/mcp$/i.test(trimmed)) {
            this.post({ type: "toggleExtensions", tab: "mcp", open: true });
            void this.extensionBridge.refresh();
            return;
        }
        if (!attachments.length && /^\/skills?$/i.test(trimmed)) {
            this.post({ type: "toggleExtensions", tab: "skills", open: true });
            void this.extensionBridge.refresh();
            return;
        }
        this.draft = [];
        const chat = await this.current();
        const outgoing: Outgoing = { chatId: chat.id, chat, text: trimmed, attachments };
        if (this.busy) {
            this.queue.push(outgoing);
            this.showOutgoing(chat, outgoing);
            this.statusText = "已加入队列，当前回合结束后发送";
            this.pushStatus();
            return;
        }
        await this.runPrompt(chat, outgoing);
    }

    private showOutgoing(chat: ChatRecord, outgoing: Outgoing): StoredMessage {
        if (!outgoing.message) {
            outgoing.message = userMessage(outgoing);
            this.unconfirmedMessages.add(outgoing.message);
            this.addMessage(chat, outgoing.message);
            this.retitle(chat, outgoing);
        }
        return outgoing.message;
    }

    private async runPrompt(chat: ChatRecord, outgoing: Outgoing): Promise<void> {
        chat.draft = false;
        const message = this.showOutgoing(chat, outgoing);
        // A queued bubble can precede the previous turn's reply on screen. Restore causal order.
        if (chat.messages.at(-1) !== message) {
            const index = chat.messages.indexOf(message);
            if (index >= 0) {
                chat.messages.splice(index, 1);
                chat.messages.push(message);
                if (this.active === chat) {
                    this.postSnapshot();
                }
            }
        }
        this.clearCancelTimer();
        const turnToken = randomUUID();
        this.streamingChat = chat;
        this.streamingChatId = chat.id;
        this.turnToken = turnToken;
        this.busy = true;
        this.awaitingIdle = false;
        this.status = "running";
        this.statusText = "正在生成";
        this.sessions = mergeSessionLists(this.sessions, chat, workspacePaths());
        this.pushStatus();
        try {
            const sessionStatus = await this.ensureSession(chat);
            if (this.turnToken !== turnToken || this.disposed) {
                return;
            }
            this.streamingChatId = chat.id;
            if (chat.acpSessionId) {
                this.rememberActiveSession(chat.acpSessionId);
            }
            if (sessionStatus === "auth" || !chat.acpSessionId || this.activeSessionId !== chat.acpSessionId || !this.connection) {
                this.pendingPrompt = outgoing;
                this.busy = false;
                this.streamingChat = undefined;
                this.streamingChatId = undefined;
                this.pushStatus();
                return;
            }
            if (outgoing.attachments.some((item) => item.kind === "image") && !this.agentSupportsImage) {
                throw new Error("当前连接的 Antigravity CLI 暂不支持发送图片");
            }
            await this.checkUncertainContinuation(chat, turnToken);
            if (this.turnToken !== turnToken || this.disposed || !this.connection) {
                return;
            }
            const prepared = preparePrompt(chat, outgoing.text, outgoing.attachments, chat.needsContext ? "attached" : "none",
                (item) => !this.unconfirmedMessages.has(item));
            const live: LivePrompt = { chat, sessionId: chat.acpSessionId, message,
                recorder: new TurnRecorder(prepared.full, outgoing.attachments, workspacePaths(), chat.cwd ?? workspaceCwd()),
                contextPrompt: prepared.preview.history ? prepared.full : undefined };
            this.livePrompt = live;
            chat.needsContext = false;
            const result = await this.connection.request("session/prompt", {
                sessionId: chat.acpSessionId,
                prompt: prepared.blocks,
            });
            if (this.turnToken !== turnToken || this.disposed) {
                return;
            }
            this.unconfirmedMessages.delete(message);
            live.finalUsage = readPromptUsage(result);
            const stop = readStopReason(result) ?? live.stopReason;
            if (stop || this.protocolVersion < 2) {
                this.finishTurn(stop || "end_turn");
            } else {
                this.awaitingIdle = true;
                this.statusText = "正在生成";
                this.pushStatus();
            }
        } catch (error) {
            if (this.turnToken !== turnToken || this.disposed) {
                return;
            }
            // A disconnect after stdin.write is ambiguous. Only rearm a continuation
            // for the same session when we know the prompt was unsent or rejected up front.
            const rejected = error instanceof RequestNotSentError || (error instanceof RpcError
                && (isAuthError(error) || error.code === -32602 || error.code === -32601));
            if (rejected && this.livePrompt?.contextPrompt && this.unconfirmedMessages.has(message)) {
                chat.needsContext = true;
            }
            if (isAuthError(error)) {
                this.settleLivePrompt();
                this.busy = false;
                this.awaitingIdle = false;
                this.streamingChat = undefined;
                this.streamingChatId = undefined;
                this.handleAuthFailure();
                return;
            }
            this.fail(withNetworkHint(error));
        } finally {
            this.sessions = mergeSessionLists(this.sessions, chat, workspacePaths());
        }
    }

    private async checkUncertainContinuation(chat: ChatRecord, turnToken: string): Promise<void> {
        const pending = this.uncertainContinuations.get(chat);
        if (!pending) {
            return;
        }
        if (pending.sessionId !== chat.acpSessionId) {
            this.uncertainContinuations.delete(chat);
            return; // A replacement session will receive its own continuation.
        }
        try {
            const replay = await this.loadSessionTranscript(pending.sessionId, chat, false);
            if (!replay || this.turnToken !== turnToken || this.disposed || chat.acpSessionId !== pending.sessionId) {
                return;
            }
            if (replay.chat.messages.some((item) => item.role === "user" && item.text === pending.contextPrompt)) {
                this.unconfirmedMessages.delete(pending.message);
            } else if (replay.chat.messages.length === 0) {
                // This was the initial prompt for this session. A successful, empty replay
                // means there is no persisted history to continue from.
                chat.needsContext = true;
            }
        } catch (error) {
            this.output.appendLine(`核对历史上下文送达状态失败：${withNetworkHint(error)}`);
        }
        this.uncertainContinuations.delete(chat);
    }

    private settleLivePrompt(): void {
        const live = this.livePrompt;
        this.livePrompt = undefined;
        if (live?.contextPrompt && !live.chat.needsContext && this.unconfirmedMessages.has(live.message)) {
            this.uncertainContinuations.set(live.chat, live);
        }
        const usage = live?.finalUsage ?? live?.updateUsage;
        if (live && (!this.unconfirmedMessages.has(live.message) || live.recorder.lastReply || usage || live.recorder.hasActivity)) {
            const turn = live.recorder.finish(live.sessionId, usage);
            this.journal.put(turn);
            const anchor = live.recorder.lastReply ?? live.message;
            anchor.turn = turnView(turn);
            this.queueDelta(live.chat, anchor);
        }
        if (live && usage) {
            this.recordTurnUsage(live.chat, usage);
        }
    }

    private finishTurn(stopReason: string): void {
        this.settleLivePrompt();
        this.clearCancelTimer();
        const target = this.streamingChat ?? this.active;
        if (target) {
            this.finalizeActiveMessages(target, stopReason === "cancelled" ? "cancelled" : "completed");
            this.sessions = mergeSessionLists(this.sessions, target, workspacePaths());
        }
        this.busy = false;
        this.awaitingIdle = false;
        this.streamingChat = undefined;
        this.streamingChatId = undefined;
        const label = stopLabel(stopReason);
        this.status = "ready";
        this.statusText = label || this.readyLabel();
        this.pushStatus();
        if (this.restartAfterTurn) {
            this.restartAfterTurn = false;
            this.stopProcess();
            this.status = "disconnected";
            this.statusText = "设置已更新，下次发送时重新连接";
            this.pushStatus();
            return;
        }
        const next = this.queue.shift();
        if (next) {
            void this.resumeQueued(next);
            return;
        }
        void this.refreshSessions(true);
    }

    private async resumeQueued(next: Outgoing): Promise<void> {
        const queued = next.chat ?? (this.active?.id === next.chatId ? this.active : undefined);
        if (queued) {
            await this.runPrompt(queued, next);
        }
    }

    private cancel(): void {
        this.clearCancelTimer();
        this.clearPendingInteractions();
        this.queue.length = 0;
        const chat = this.streamingChat ?? this.active;
        if (!this.busy && !this.awaitingIdle && !this.streamingChatId) {
            return;
        }
        if (!this.connection || !this.initialized || !chat?.acpSessionId) {
            this.stopProcess("cancelled");
            this.status = "disconnected";
            this.statusText = "已取消，下次发送时重新连接";
            this.pushStatus();
            return;
        }
        try {
            this.connection.notify("session/cancel", { sessionId: chat.acpSessionId });
        } catch (error) {
            this.output.appendLine(withNetworkHint(error));
            this.stopProcess("cancelled");
            this.status = "disconnected";
            this.statusText = "连接已中断，已停止当前对话";
            this.pushStatus();
            return;
        }
        this.statusText = "正在取消";
        this.pushStatus();
        const targetTurn = this.turnToken;
        this.cancelTimer = setTimeout(() => {
            this.cancelTimer = undefined;
            if (this.disposed || this.turnToken !== targetTurn) {
                return;
            }
            if (!this.busy && !this.awaitingIdle && !this.streamingChatId) {
                return;
            }
            this.output.appendLine("取消响应超时，已强制中断当前反重力连接");
            this.stopProcess("cancelled");
            this.status = "disconnected";
            this.statusText = "已取消（连接已重置，下次发送自动重连）";
            this.pushStatus();
        }, CANCEL_GRACE_MS);
    }

    private selectChat(id: string): Promise<void> {
        const sessionId = id.trim();
        if (!sessionId || this.isSessionGone(sessionId)) {
            return Promise.resolve();
        }
        if (this.busy) {
            void vscode.window.showWarningMessage("当前正在生成，请先停止后再切换对话");
            return Promise.resolve();
        }
        const token = randomUUID();
        this.latestSelectToken = token;
        const run = this.sessionChain.then(() => this.selectChatInner(sessionId, token));
        this.sessionChain = run.then(() => undefined, () => undefined);
        return run;
    }

    private async selectChatInner(sessionId: string, selectToken: string): Promise<void> {
        if (this.disposed || this.isSessionGone(sessionId) || this.latestSelectToken !== selectToken) {
            return;
        }
        const existingMeta = this.sessions.find((item) => item.id === sessionId);
        if (
            this.active?.acpSessionId === sessionId
            && this.activeSessionId === sessionId
            && this.connection
            && this.initialized
            && (!existingMeta || existingMeta.updatedAt <= this.active.updatedAt)
        ) {
            this.status = "ready";
            this.statusText = this.readyLabel();
            this.postSnapshot();
            return;
        }
        try {
            await this.ensureConnection();
            if (this.disposed || this.isSessionGone(sessionId) || this.latestSelectToken !== selectToken) {
                return;
            }
            const loaded = await this.loadSessionTranscript(sessionId, existingMeta, true);
            if (!loaded || this.disposed || this.isSessionGone(sessionId) || this.latestSelectToken !== selectToken) {
                return;
            }
            this.clearPendingDeltas();
            this.active = loaded.chat;
            this.activeSessionId = sessionId;
            this.rememberActiveSession(sessionId);
            this.applySessionMeta(loaded.meta);
            const conn = this.requireConnection();
            await this.applyPreferences(
                conn,
                sessionId,
                () => !this.disposed && !this.isSessionGone(sessionId) && this.active?.acpSessionId === sessionId,
            );
            if (this.disposed || this.latestSelectToken !== selectToken) {
                return;
            }
            this.markAuthenticated();
            this.status = "ready";
            this.statusText = this.readyLabel();
            this.sessions = mergeSessionLists(this.sessions, this.active, workspacePaths());
            this.postSnapshot();
            this.scheduleInitialQuotaWarmup();
        } catch (error) {
            if (isAbortError(error) || this.disposed) {
                return;
            }
            if (isAuthError(error)) {
                this.handleAuthFailure();
                return;
            }
            this.fail(withNetworkHint(error));
        }
    }

    private async deleteChat(id: string): Promise<void> {
        const sessionId = id.trim();
        if (!sessionId || this.deletingIds.has(sessionId)) {
            return;
        }
        if (this.busy && (this.streamingChatId === sessionId || this.streamingChat?.acpSessionId === sessionId)) {
            void vscode.window.showWarningMessage("当前对话正在生成，请先停止后再删除");
            return;
        }
        if (this.loadingSession?.sessionId === sessionId) {
            void vscode.window.showWarningMessage("当前对话正在加载，请稍后再试");
            return;
        }
        if (this.active?.id === sessionId && this.active.draft && !this.active.acpSessionId) {
            await this.newChat();
            return;
        }
        if (!isSafeSessionId(sessionId)) {
            void vscode.window.showErrorMessage("无法删除该会话：无效的会话编号");
            return;
        }
        const binary = await this.resolveDeleteBinary();
        if (!binary || this.disposed) {
            return;
        }
        this.deletingIds.add(sessionId);
        const run = this.sessionChain.then(() => this.deleteChatLocked(sessionId, binary));
        this.sessionChain = run.then(() => undefined, () => undefined);
        try {
            const outcome = await run;
            if (!outcome || this.disposed) {
                return;
            }
            if (outcome.nextId) {
                await this.selectChat(outcome.nextId);
                return;
            }
            if (outcome.openNewDraft) {
                await this.newChat();
            }
            if (outcome.reconnect && !this.connection && !this.disposed) {
                await this.reconnectActiveAfterDelete();
            }
        } finally {
            this.deletingIds.delete(sessionId);
        }
    }

    private isSessionGone(sessionId?: string): boolean {
        return Boolean(sessionId && (this.deletedIds.has(sessionId) || this.deletingIds.has(sessionId)));
    }

    private trackConnectionSession(connection: AcpConnection, sessionId?: string): void {
        if (sessionId && this.connection === connection) {
            this.connectionSessions.add(sessionId);
        }
    }

    private async resolveDeleteBinary(): Promise<string | undefined> {
        if (this.runtimeBinary) {
            return this.runtimeBinary;
        }
        try {
            const info = await this.runtime.ensure({ binaryPath: this.settings.binaryPath });
            this.runtimeBinary = info.binary;
            this.runtimeInstalled = true;
            this.runtimeLabel = formatRuntimeLabel(info);
            return info.binary;
        } catch (error) {
            void vscode.window.showErrorMessage(`删除会话失败：${errorMessage(error)}`);
            return undefined;
        }
    }

    private async deleteChatLocked(
        sessionId: string,
        binary: string,
    ): Promise<{ nextId?: string; openNewDraft?: boolean; reconnect?: boolean } | undefined> {
        if (this.disposed || this.deletedIds.has(sessionId)) {
            return undefined;
        }
        if (this.busy && (this.streamingChatId === sessionId || this.streamingChat?.acpSessionId === sessionId)) {
            void vscode.window.showWarningMessage("当前对话正在生成，请先停止后再删除");
            return undefined;
        }
        if (this.active?.id === sessionId && this.active.draft && !this.active.acpSessionId) {
            return { openNewDraft: true };
        }
        const deletingActive = this.active?.id === sessionId || this.active?.acpSessionId === sessionId;
        const wasTouched = this.activeSessionId === sessionId || deletingActive || this.connectionSessions.has(sessionId);
        if (this.connection && this.initialized && wasTouched) {
            await this.connection.request("session/close", { sessionId }, 5000).catch(() => undefined);
            if (this.activeSessionId === sessionId) {
                this.activeSessionId = undefined;
            }
            this.connectionSessions.delete(sessionId);
        }
        const apiKey = await this.context.secrets.get(API_KEY_SECRET) || await this.context.secrets.get(LEGACY_API_KEY_SECRET);
        const env = agentEnv(this.settings, apiKey);
        const cwd = workspaceCwd();
        let stoppedConnection = false;
        try {
            await this.removeConversationWithLockRecovery(binary, sessionId, cwd, env, () => {
                stoppedConnection = true;
            });
        } catch (error) {
            this.output.appendLine(`删除 AGY 会话 ${sessionId} 失败：${errorMessage(error)}`);
            void vscode.window.showErrorMessage(this.formatDeleteFailure(sessionId, error));
            return stoppedConnection ? { reconnect: true } : undefined;
        }
        this.deletedIds.add(sessionId);
        this.tokenCache.delete(sessionId);
        this.journal.delete(sessionId);
        for (let index = this.queue.length - 1; index >= 0; index -= 1) {
            if (this.queue[index].chatId === sessionId || this.queue[index].chat?.acpSessionId === sessionId) {
                this.queue.splice(index, 1);
            }
        }
        this.sessions = this.sessions.filter((item) => item.id !== sessionId);
        if (!deletingActive) {
            this.pushStatus();
            if (stoppedConnection) {
                return { reconnect: true };
            }
            void this.refreshSessions(true);
            return undefined;
        }
        this.clearPendingDeltas();
        this.active = undefined;
        this.activeSessionId = undefined;
        this.rememberActiveSession(undefined);
        const next = this.sessions.find((item) => item.inWorkspace !== false) ?? this.sessions[0];
        this.pushStatus();
        if (next) {
            return { nextId: next.id };
        }
        return { openNewDraft: true, reconnect: stoppedConnection };
    }

    private async removeConversationWithLockRecovery(
        binary: string,
        sessionId: string,
        cwd: string,
        env: NodeJS.ProcessEnv,
        onStoppingConnection: () => void,
    ): Promise<void> {
        try {
            await deleteAgyConversation(binary, sessionId, cwd, env);
            return;
        } catch (error) {
            // In single-process `agy acp`, `session/close` does not release SQLite handles on Windows.
            if (!isFileLockedError(error) || this.busy || !this.connection) {
                throw error;
            }
        }
        this.output.appendLine(`会话 ${sessionId} 文件被占用，正在关闭反重力连接以释放句柄...`);
        onStoppingConnection();
        this.historyLoading = true;
        this.statusText = "正在释放会话文件...";
        this.pushStatus();
        await this.stopConnectionAndWait("cancelled");
        if (!this.disposed) {
            this.status = "connecting";
            this.statusText = "正在删除会话并重连";
            this.pushStatus();
        }
        try {
            try {
                await deleteAgyConversation(binary, sessionId, cwd, env);
                return;
            } catch (retryError) {
                if (!isFileLockedError(retryError)) {
                    throw retryError;
                }
                // Brief settle for Windows handle release before concluding an external process holds the DB.
                await new Promise<void>((resolve) => setTimeout(resolve, 250));
                await deleteAgyConversation(binary, sessionId, cwd, env);
            }
        } finally {
            this.historyLoading = false;
        }
    }

    private formatDeleteFailure(sessionId: string, error: unknown): string {
        if (!isFileLockedError(error)) {
            return `删除 AGY 会话失败：${summarizeDeleteError(error)}`;
        }
        if (this.busy && this.connectionSessions.has(sessionId)) {
            return "删除 AGY 会话失败：当前正在生成其他对话，无法重启连接释放该会话文件，请先停止生成后重试";
        }
        if (this.busy) {
            return "删除 AGY 会话失败：会话文件正被其他 AGY 进程占用，且当前正在生成无法重连，请停止生成或关闭占用该会话的窗口/终端后重试";
        }
        return "删除 AGY 会话失败：会话文件正被其他 AGY 进程占用（可能是另一个编辑器窗口中的 MAGY、运行中的 agy 终端或 Antigravity 客户端），请关闭占用该会话的窗口或终端后重试";
    }

    private async reconnectActiveAfterDelete(): Promise<void> {
        const target = this.active;
        if (!target) {
            await this.rebindActiveAfterRestart();
            return;
        }
        try {
            await this.ensureConnection();
            if (this.disposed || !this.connection || !this.initialized) {
                return;
            }
            if (this.active === target && (!target.acpSessionId || this.activeSessionId !== target.acpSessionId || this.status === "auth")) {
                await this.bindSession(target, false);
            }
            if (!this.disposed) {
                await this.refreshSessions(true);
            }
        } catch (error) {
            if (isAbortError(error) || this.disposed) {
                return;
            }
            if (isAuthError(error)) {
                this.handleAuthFailure();
                return;
            }
            this.fail(withNetworkHint(error));
        }
    }

    private async setOption(configId: string, value: string): Promise<void> {
        if (!configId || !value) {
            return;
        }
        await this.savePreferredOption(configId, value);
        const chat = await this.current();
        if (!this.connection || !this.initialized) {
            this.updateLocalOption(configId, value);
            this.pushStatus();
            return;
        }
        if (!chat.acpSessionId) {
            await this.bindSession(chat, true);
        }
        if (!chat.acpSessionId) {
            this.updateLocalOption(configId, value);
            this.pushStatus();
            return;
        }
        const result = await this.connection.request("session/set_config_option", {
            sessionId: chat.acpSessionId,
            configId,
            value,
        }, 20000);
        this.applySessionMeta(result);
        this.updateLocalOption(configId, value);
        this.pushStatus();
    }

    private async setMode(modeId: string): Promise<void> {
        if (!modeId) {
            return;
        }
        if (modeId === SKIP_PERMISSIONS_MODE_ID) {
            if (!this.settings.dangerouslySkipPermissions) {
                await vscode.workspace.getConfiguration("magy").update("dangerouslySkipPermissions", true, vscode.ConfigurationTarget.Global);
            }
            this.approvePendingPermissions();
            this.pushStatus();
            return;
        }
        await this.context.globalState.update(PREFERRED_MODE_KEY, modeId);
        if (this.settings.dangerouslySkipPermissions) {
            this.currentModeId = modeId;
            await vscode.workspace.getConfiguration("magy").update("dangerouslySkipPermissions", false, vscode.ConfigurationTarget.Global);
            this.pushStatus();
            return;
        }
        if (this.settings.extraArgs.includes("--dangerously-skip-permissions")) {
            const nextArgs = this.settings.extraArgs.filter((item) => item !== "--dangerously-skip-permissions");
            this.currentModeId = modeId;
            await vscode.workspace.getConfiguration("magy").update("extraArgs", nextArgs, vscode.ConfigurationTarget.Global);
            this.pushStatus();
            return;
        }
        const chat = await this.current();
        if (!this.connection || !this.initialized) {
            this.currentModeId = modeId;
            this.pushStatus();
            return;
        }
        if (!chat.acpSessionId) {
            await this.bindSession(chat, true);
        }
        if (!chat.acpSessionId) {
            this.currentModeId = modeId;
            this.pushStatus();
            return;
        }
        await this.connection.request("session/set_mode", { sessionId: chat.acpSessionId, modeId }, 20000);
        this.currentModeId = modeId;
        this.pushStatus();
    }

    private isSkipPermissions(): boolean {
        return this.settings.dangerouslySkipPermissions || this.settings.extraArgs.includes("--dangerously-skip-permissions");
    }

    private approvePendingPermissions(): void {
        if (!this.permission) {
            return;
        }
        const optionId = pickAutoApproveOption(this.permission.options.map((item) => ({
            optionId: item.id,
            kind: item.kind,
        })));
        this.resolvePermission(this.permission.requestId, optionId);
    }

    private async savePreferredOption(configId: string, value: string): Promise<void> {
        const current = this.context.globalState.get<Record<string, string>>(PREFERRED_OPTIONS_KEY) ?? {};
        await this.context.globalState.update(PREFERRED_OPTIONS_KEY, { ...current, [configId]: value });
    }

    private updateLocalOption(configId: string, value: string): void {
        const target = this.options.find((item) => item.id === configId);
        if (target && target.options.some((choice) => choice.value === value)) {
            target.current = value;
        }
    }

    private async applyPreferences(connection: AcpConnection, sessionId: string, isCurrentTarget: () => boolean): Promise<void> {
        const preferredMode = this.context.globalState.get<string>(PREFERRED_MODE_KEY);
        if (preferredMode && preferredMode !== this.currentModeId && this.modes.some((mode) => mode.id === preferredMode)) {
            try {
                await connection.request("session/set_mode", { sessionId, modeId: preferredMode }, 15000);
                if (isCurrentTarget()) {
                    this.currentModeId = preferredMode;
                }
            } catch (error) {
                this.output.appendLine(`恢复模式偏好失败：${error instanceof Error ? error.message : String(error)}`);
            }
        }
        const preferredOptions = this.context.globalState.get<Record<string, string>>(PREFERRED_OPTIONS_KEY) ?? {};
        const orderedIds = [
            ...this.options
                .filter((item) => item.id === "model" || item.category === "model")
                .map((item) => item.id),
            ...this.options
                .filter((item) => item.id !== "model" && item.category !== "model")
                .map((item) => item.id),
        ];
        for (const optionId of orderedIds) {
            const option = this.options.find((item) => item.id === optionId);
            if (!option) {
                continue;
            }
            const preferredValue = preferredOptions[option.id];
            if (!preferredValue || preferredValue === option.current) {
                continue;
            }
            if (!option.options.some((choice) => choice.value === preferredValue)) {
                continue;
            }
            try {
                const result = await connection.request("session/set_config_option", {
                    sessionId,
                    configId: option.id,
                    value: preferredValue,
                }, 15000);
                if (isCurrentTarget()) {
                    this.applySessionMeta(result);
                    this.updateLocalOption(option.id, preferredValue);
                }
            } catch (error) {
                this.output.appendLine(`恢复选项 ${option.id} 偏好失败：${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    private async login(methodId: string): Promise<void> {
        if (!methodId) {
            return;
        }
        if (methodId === "gemini-api-key") {
            const key = await vscode.window.showInputBox({
                title: "Gemini API Key",
                password: true,
                ignoreFocusOut: true,
                prompt: "密钥只保存在编辑器的机密存储中",
            });
            if (!key?.trim()) {
                return;
            }
            await this.context.secrets.store(API_KEY_SECRET, key.trim());
            if (this.busy) {
                this.restartAfterTurn = true;
                this.statusText = "密钥已保存，当前回合结束后生效";
                this.pushStatus();
                return;
            }
            this.stopProcess();
        }
        await this.ensureConnection();
        if (methodId !== "gemini-api-key") {
            this.statusText = "正在等待浏览器登录";
            this.pushStatus();
            const conn = this.requireConnection();
            try {
                await conn.request("authenticate", { methodId });
            } catch (error) {
                if (this.connection !== conn) {
                    return;
                }
                throw error;
            }
            if (this.connection !== conn) {
                return;
            }
        }
        const chat = await this.current();
        this.activeSessionId = undefined;
        this.quota = { loading: false, groups: [] };
        await this.context.globalState.update(CACHED_QUOTA_KEY, undefined);
        await this.refreshSessions(false);
        await this.bindSession(chat);
        if (this.pendingPrompt && this.status === "ready") {
            const pending = this.pendingPrompt;
            this.pendingPrompt = undefined;
            const chatForPrompt = pending.chat ?? (this.active?.id === pending.chatId ? this.active : undefined);
            if (chatForPrompt) {
                await this.runPrompt(chatForPrompt, pending);
            }
        }
    }

    private rememberActiveSession(sessionId?: string): void {
        void this.context.workspaceState.update(ACTIVE_SESSION_KEY, sessionId || undefined);
    }

    private async connectAndRestore(): Promise<void> {
        await this.ensureConnection();
        if (!this.connection || !this.initialized || this.disposed) {
            return;
        }
        const active = await this.current();
        try {
            await this.refreshSessions(false, true);
        } catch (error) {
            if (isAuthError(error)) {
                this.handleAuthFailure();
                return;
            }
            throw error;
        }
        if (this.disposed) {
            return;
        }
        const hasLocalDialogue = active.imported || active.messages.length > 0;
        const savedId = this.context.workspaceState.get<string>(ACTIVE_SESSION_KEY);
        if (!hasLocalDialogue && savedId && !this.isSessionGone(savedId) && this.sessions.some((item) => item.id === savedId)) {
            await this.selectChat(savedId);
            if (this.active?.acpSessionId === savedId || this.status === "auth" || this.disposed) {
                return;
            }
            this.rememberActiveSession(undefined);
            this.active = createDraftChat({ cwd: workspaceCwd() });
        } else if (!hasLocalDialogue && savedId) {
            this.rememberActiveSession(undefined);
        }
        await this.bindSession(this.active ?? active);
    }

    private async refreshSessions(push = true, rethrowAuth = false): Promise<void> {
        if (!this.connection || !this.initialized || this.disposed) {
            return;
        }
        const conn = this.connection;
        this.historyLoading = true;
        if (push) {
            this.pushStatus();
        }
        try {
            const collected: ChatMeta[] = [];
            const roots = workspacePaths();
            let cursor: string | undefined;
            for (let page = 0; page < 10; page += 1) {
                const response = await conn.request("session/list", cursor ? { cursor } : {}, 15000);
                if (this.disposed || this.connection !== conn) {
                    return;
                }
                const parsed = parseAcpSessionList(response, roots, (id) => this.tokenCache.get(id));
                for (const item of parsed.sessions) {
                    if (!this.isSessionGone(item.id)) {
                        collected.push(item);
                    }
                }
                if (!parsed.nextCursor || parsed.nextCursor === cursor) {
                    break;
                }
                cursor = parsed.nextCursor;
            }
            this.sessions = mergeSessionLists(collected, this.active, roots);
        } catch (error) {
            if (rethrowAuth && isAuthError(error)) {
                throw error;
            }
            if (!isAbortError(error)) {
                this.output.appendLine(`获取 AGY 历史会话失败：${withNetworkHint(error)}`);
            }
        } finally {
            this.historyLoading = false;
            if (push && !this.disposed) {
                this.pushStatus();
            }
        }
    }

    private async loadChatForExport(sessionId: string, meta?: ChatMeta): Promise<ChatRecord | undefined> {
        const task = this.sessionChain.then(async () => {
            await this.ensureConnection();
            const result = await this.loadSessionTranscript(sessionId, meta, true);
            if (!result) {
                return undefined;
            }
            if (this.active?.acpSessionId && this.active.acpSessionId !== sessionId && !this.disposed && this.connection && this.initialized) {
                await this.connection.request("session/close", { sessionId }, 5000).catch(() => undefined);
                this.connectionSessions.delete(sessionId);
                this.activeSessionId = undefined;
                await this.bindSessionInner(this.active, false);
            }
            return result.chat;
        });
        this.sessionChain = task.then(() => undefined, () => undefined);
        return task;
    }

    private async loadSessionTranscript(
        sessionId: string,
        meta?: ChatMeta,
        showLoading = true,
    ): Promise<{ chat: ChatRecord; meta: unknown } | undefined> {
        const connection = this.requireConnection();
        const cwd = normalizeSessionCwd(meta?.cwd) || workspaceCwd();
        const mcpServers = await loadWorkspaceAcpMcpServers({ workspaceRoots: workspacePaths() }).catch(() => []);
        const token = randomUUID();
        const target = createDraftChat({
            id: sessionId,
            acpSessionId: sessionId,
            draft: false,
            title: meta?.title || "历史对话",
            cwd,
            inWorkspace: isCwdInWorkspace(cwd, workspacePaths()),
            updatedAt: meta?.updatedAt ?? Date.now(),
            createdAt: meta?.updatedAt ?? Date.now(),
            tokenStats: this.tokenCache.get(sessionId),
            messages: [],
        });
        this.loadingSession = { sessionId, chat: target, token, foreground: showLoading };
        const prevStatus = this.status;
        if (showLoading) {
            this.historyLoading = true;
            this.status = "connecting";
            this.statusText = "正在加载历史对话...";
            this.pushStatus();
        }
        try {
            this.trackConnectionSession(connection, sessionId);
            const loaded = await connection.request("session/load", {
                sessionId,
                cwd,
                mcpServers,
            }, 60000);
            if (this.disposed || this.connection !== connection || this.isSessionGone(sessionId) || this.loadingSession?.token !== token) {
                return undefined;
            }
            finalizeReplay(target);
            this.journal.attachReplay(target);
            if (meta?.title && meta.title !== "未命名对话" && meta.title !== "新对话") {
                target.title = meta.title;
            }
            if (target.tokenStats) {
                this.tokenCache.set(sessionId, target.tokenStats);
            }
            return { chat: target, meta: loaded };
        } finally {
            if (this.loadingSession?.token === token) {
                this.loadingSession = undefined;
                if (showLoading) {
                    this.historyLoading = false;
                    if (!this.disposed) {
                        if (this.status === "connecting") {
                            this.status = prevStatus === "connecting" ? "ready" : prevStatus;
                        }
                        if (this.status === "ready") {
                            this.statusText = this.readyLabel();
                        }
                        this.pushStatus();
                    }
                }
            }
        }
    }

    private async ensureSession(chat: ChatRecord): Promise<LinkStatus> {
        await this.ensureConnection();
        if (!this.connection || !this.initialized) {
            return this.status;
        }
        if (chat.acpSessionId && this.activeSessionId === chat.acpSessionId && this.status !== "auth") {
            return this.status;
        }
        await this.bindSession(chat, true);
        return this.status;
    }

    private async ensureConnection(): Promise<void> {
        if (this.connection && this.initialized) {
            return;
        }
        if (!this.connectionPromise) {
            this.connectionPromise = this.startConnection().finally(() => {
                this.connectionPromise = undefined;
            });
        }
        await this.connectionPromise;
    }

    private async startConnection(): Promise<void> {
        const gen = this.connectGeneration;
        const abort = new AbortController();
        this.connectAbort = abort;
        try {
            const connectLabel = this.hasAuthenticatedInSession ? "正在重新连接" : "等待连接";
            this.status = "connecting";
            this.statusText = connectLabel;
            this.pushStatus();
            let info: RuntimeInfo;
            try {
                info = await this.runtime.ensure({
                    binaryPath: this.settings.binaryPath,
                    signal: abort.signal,
                });
            } catch (error) {
                if (!isAbortError(error)) {
                    this.runtimeInstalled = false;
                    this.runtimeBinary = "";
                    this.runtimeLabel = "未检测到";
                }
                throw error;
            }
            if (this.disposed || gen !== this.connectGeneration) {
                throw createAbortError();
            }
            this.runtimeBinary = info.binary;
            this.runtimeInstalled = true;
            this.runtimeLabel = formatRuntimeLabel(info);
            const logFile = path.join(this.context.globalStorageUri.fsPath, "logs", "acp.log");
            await fs.mkdir(path.dirname(logFile), { recursive: true });
            const args = ["acp", "--log-file", logFile];
            if (this.settings.sandbox && !this.settings.extraArgs.includes("--sandbox")) {
                args.push("--sandbox");
            }
            if (this.isSkipPermissions() && !this.settings.extraArgs.includes("--dangerously-skip-permissions")) {
                args.push("--dangerously-skip-permissions");
            }
            args.push(...this.settings.extraArgs);
            const apiKey = await this.context.secrets.get(API_KEY_SECRET) || await this.context.secrets.get(LEGACY_API_KEY_SECRET);
            if (this.disposed || gen !== this.connectGeneration) {
                throw createAbortError();
            }
            const connection = new AcpConnection(info.binary, args, {
                cwd: workspaceCwd(),
                env: agentEnv(this.settings, apiKey),
                onStderr: (text) => this.output.append(text),
                onProtocolError: (text) => this.output.appendLine(text),
            });
            this.connection = connection;
            this.connectionSessions.clear();
            connection.setExitHandler((code) => {
                if (this.disposed || this.connection !== connection) {
                    return;
                }
                this.connection = undefined;
                this.initialized = false;
                this.activeSessionId = undefined;
                this.connectionSessions.clear();
                this.fail(`反重力进程已退出 (${code ?? "未知"})`);
            });
            connection.setNotificationHandler((method, params) => {
                if (method === "session/update") {
                    this.onUpdate(params);
                }
            });
            connection.setRequestHandler((method, params) => this.onAgentRequest(method, params));
            this.statusText = connectLabel;
            this.pushStatus();
            const init = await connection.request("initialize", {
                protocolVersion: 1,
                clientCapabilities: {
                    fs: { readTextFile: true, writeTextFile: true },
                    terminal: true,
                    elicitation: { form: {} },
                },
                clientInfo: { name: "magy", title: "MAGY", version: String(this.context.extension.packageJSON.version ?? "0.2.0") },
            }, 30000);
            if (this.disposed || gen !== this.connectGeneration || this.connection !== connection) {
                throw createAbortError();
            }
            this.initialized = true;
            const record = asRecord(init);
            this.protocolVersion = Number(record.protocolVersion ?? 1);
            const promptCaps = readPromptCapabilities(record);
            this.agentSupportsImage = promptCaps.image;
            this.authMethods = googleOnly(readAuthMethods(record.authMethods));
            this.ensureFallbackAuth();
            this.output.appendLine(`已连接 ${this.runtimeLabel}，协议版本 ${this.protocolVersion}`);
            this.output.appendLine(`ACP 日志：${logFile}`);
            this.pushStatus();
        } finally {
            if (this.connectAbort === abort) {
                this.connectAbort = undefined;
            }
        }
    }

    private bindSession(chat: ChatRecord, forPrompt = false): Promise<void> {
        const run = this.sessionChain.then(() => this.bindSessionInner(chat, forPrompt));
        this.sessionChain = run.then(() => undefined, () => undefined);
        return run;
    }

    private async bindSessionInner(chat: ChatRecord, forPrompt: boolean): Promise<void> {
        if (this.isSessionGone(chat.id) || this.isSessionGone(chat.acpSessionId)) {
            return;
        }
        if (!forPrompt && this.active !== chat) {
            return;
        }
        const connection = this.requireConnection();
        const cwd = normalizeSessionCwd(chat.cwd) || workspaceCwd();
        const mcpServers = await loadWorkspaceAcpMcpServers({ workspaceRoots: workspacePaths() }).catch(() => []);
        const isCurrentTarget = (): boolean => !this.isSessionGone(chat.id)
            && !this.isSessionGone(chat.acpSessionId)
            && (this.active === chat || this.streamingChat === chat);
        const runWithAuthRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
            try {
                return await fn();
            } catch (error) {
                if (!isAuthError(error) || !(this.hasAuthenticatedInSession || this.hasEverAuthenticated) || this.disposed || this.connection !== connection) {
                    throw error;
                }
                await new Promise<void>((resolve) => setTimeout(resolve, 650));
                if (this.disposed || this.connection !== connection) {
                    throw error;
                }
                return await fn();
            }
        };
        if (chat.acpSessionId) {
            try {
                const sessionId = chat.acpSessionId;
                this.trackConnectionSession(connection, sessionId);
                const resumed = await runWithAuthRetry(async () => {
                    try {
                        return await connection.request("session/resume", { sessionId, cwd, mcpServers }, 30000);
                    } catch (error) {
                        // AGY 1.5.21 uses a generic read error on resume. Its suggested
                        // session/load distinguishes a missing session from a temporary issue.
                        if (!(error instanceof RpcError) || !(error.code === -32601
                            || (error.code === -32603 && error.message.includes("session/load")))) {
                            throw error;
                        }
                        if (this.disposed || this.connection !== connection || !isCurrentTarget()) {
                            throw createAbortError();
                        }
                        const replay = await this.loadSessionTranscript(sessionId, chat, false);
                        if (!replay) {
                            throw createAbortError();
                        }
                        return replay.meta;
                    }
                });
                if (!isCurrentTarget()) {
                    return;
                }
                this.activeSessionId = chat.acpSessionId;
                this.applySessionMeta(resumed);
                await this.applyPreferences(connection, chat.acpSessionId, isCurrentTarget);
                if (!isCurrentTarget()) {
                    return;
                }
                this.markAuthenticated();
                this.status = "ready";
                this.statusText = this.readyLabel();
                this.pushStatus();
                this.scheduleInitialQuotaWarmup();
                return;
            } catch (error) {
                if (isAuthError(error)) {
                    this.handleAuthFailure();
                    return;
                }
                if (this.isSessionGone(chat.id) || this.isSessionGone(chat.acpSessionId)) {
                    return;
                }
                if (this.disposed || this.connection !== connection || !isCurrentTarget()) {
                    return;
                }
                if (!canReplaceSession(error)) {
                    throw error;
                }
                this.output.appendLine(`无法恢复会话，将新建：${error instanceof Error ? error.message : String(error)}`);
                chat.needsContext = true;
                chat.acpSessionId = undefined;
            }
        }
        try {
            const created = await runWithAuthRetry(() => connection.request("session/new", { cwd, mcpServers }, 30000));
            const sessionId = String(asRecord(created).sessionId ?? "");
            if (!sessionId) {
                throw new Error("反重力没有返回会话编号");
            }
            this.trackConnectionSession(connection, sessionId);
            if (this.isSessionGone(chat.id) || this.isSessionGone(sessionId)) {
                return;
            }
            if (chat.draft || !chat.acpSessionId) {
                chat.id = sessionId;
            }
            chat.acpSessionId = sessionId;
            chat.cwd = cwd;
            chat.inWorkspace = isCwdInWorkspace(cwd, workspacePaths());
            if (this.streamingChat === chat) {
                this.streamingChatId = chat.id;
            }
            if (!chat.draft) {
                this.rememberActiveSession(sessionId);
                this.sessions = mergeSessionLists(this.sessions, chat, workspacePaths());
            }
            if (!isCurrentTarget()) {
                return;
            }
            this.activeSessionId = sessionId;
            this.applySessionMeta(created);
            await this.applyPreferences(connection, sessionId, isCurrentTarget);
            if (!isCurrentTarget()) {
                return;
            }
            this.markAuthenticated();
            this.status = "ready";
            this.statusText = this.readyLabel();
            this.pushStatus();
            this.scheduleInitialQuotaWarmup();
        } catch (error) {
            if (isAuthError(error)) {
                this.handleAuthFailure();
                return;
            }
            throw error;
        }
    }

    private async onAgentRequest(method: string, params: unknown): Promise<unknown> {
        if (method === "session/request_permission") {
            return this.askPermission(params);
        }
        if (method === "elicitation/create") {
            return this.askElicitation(params);
        }
        const live = this.livePrompt;
        const session = asRecord(params).sessionId;
        const recorder = live && !this.loadingSession && (!session || session === live.sessionId) ? live.recorder : undefined;
        return this.tools.handle(method, params, recorder);
    }

    private askElicitation(params: unknown): Promise<unknown> {
        const requestId = randomUUID();
        const view = parseElicitationRequest(requestId, params);
        void this.focus();
        return new Promise((resolve) => {
            this.elicitationQueue.push({ view, resolve });
            this.pushStatus();
        });
    }

    private resolveElicitation(requestId: string, action: ElicitationAction, content?: Record<string, unknown>): void {
        const index = this.elicitationQueue.findIndex((entry) => entry.view.requestId === requestId);
        if (index < 0) {
            return;
        }
        const [entry] = this.elicitationQueue.splice(index, 1);
        this.pushStatus();
        entry.resolve(buildElicitationResponse(entry.view, action, content));
    }

    private cancelAllElicitations(): void {
        if (!this.elicitationQueue.length) {
            return;
        }
        const entries = this.elicitationQueue.splice(0);
        for (const entry of entries) {
            entry.resolve({ action: "cancel" });
        }
    }

    private askPermission(params: unknown): Promise<unknown> {
        const record = asRecord(params);
        const tool = asRecord(record.toolCall);
        const requestId = randomUUID();
        const options = Array.isArray(record.options) ? record.options : [];
        if (this.isSkipPermissions()) {
            const optionId = pickAutoApproveOption(options);
            if (optionId) {
                return Promise.resolve({ outcome: { outcome: "selected", optionId } });
            }
        }
        void this.focus();
        this.permission = {
            requestId,
            title: String(tool.title ?? tool.name ?? "需要确认"),
            detail: tool.rawInput ? clip(JSON.stringify(tool.rawInput, null, 2), 800) : undefined,
            options: options.map((item) => {
                const option = asRecord(item);
                return {
                    id: String(option.optionId ?? ""),
                    name: String(option.name ?? option.optionId ?? "确认"),
                    kind: String(option.kind ?? ""),
                };
            }).filter((item) => item.id),
        };
        this.pushStatus();
        return new Promise((resolve) => {
            this.permissionWaiters.set(requestId, (optionId) => {
                this.permission = undefined;
                this.pushStatus();
                if (!optionId) {
                    resolve({ outcome: { outcome: "cancelled" } });
                    return;
                }
                resolve({ outcome: { outcome: "selected", optionId } });
            });
        });
    }

    private resolvePermission(requestId: string, optionId: string | null): void {
        const waiter = this.permissionWaiters.get(requestId);
        if (!waiter) {
            return;
        }
        this.permissionWaiters.delete(requestId);
        waiter(optionId);
    }

    private onUpdate(params: unknown): void {
        const envelope = asRecord(params);
        const sessionId = typeof envelope.sessionId === "string" ? envelope.sessionId : undefined;
        if (this.loadingSession && (!sessionId || sessionId === this.loadingSession.sessionId)) {
            applyReplayUpdate(this.loadingSession.chat, envelope, workspacePaths());
            return;
        }
        const chat = this.targetChat();
        if (!chat) {
            return;
        }
        if (sessionId && chat.acpSessionId && sessionId !== chat.acpSessionId) {
            return;
        }
        const update = asRecord(envelope.update ?? envelope);
        const kind = String(update.sessionUpdate ?? "");
        const live = this.livePrompt;
        const isLive = live && live.chat === chat && (!sessionId || sessionId === live.sessionId);
        if (isLive && (kind === "user_message_chunk" || kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "tool_call" || kind === "tool_call_update")) {
            this.unconfirmedMessages.delete(live.message);
        }
        if (kind === "agent_message_chunk" || kind === "user_message_chunk") {
            if (kind === "user_message_chunk") {
                return;
            }
            const chunk = contentText(update.content);
            if (!chunk) {
                return;
            }
            this.finalizeActiveThoughts(chat);
            const messageId = typeof update.messageId === "string" ? update.messageId : this.turnToken;
            this.appendText(chat, `assistant:${messageId}`, "assistant", chunk);
            if (isLive) { live.recorder.answer(chunk, chat.messages.at(-1)!); }
        } else if (kind === "agent_thought_chunk") {
            const chunk = contentText(update.content);
            if (!chunk) {
                return;
            }
            const messageId = typeof update.messageId === "string" ? update.messageId : this.turnToken;
            this.appendThought(chat, `thought:${messageId}`, chunk);
        } else if (kind === "tool_call" || kind === "tool_call_update") {
            if (kind === "tool_call") {
                this.finalizeActiveThoughts(chat);
            }
            const tool = this.upsertTool(chat, update, kind === "tool_call");
            if (isLive) {
                live.recorder.tool(tool.id);
                if (tool.kind === "read" && tool.filePath) {
                    const input = asRecord(update.rawInput ?? update.args);
                    const first = Number(input.StartLine ?? input.startLine ?? input.line ?? tool.line);
                    const last = Number(input.EndLine ?? input.endLine ?? (input.limit ? first + Number(input.limit) - 1 : undefined));
                    live.recorder.agentRead(tool.id, String(input.Path ?? input.path ?? tool.filePath),
                        Number.isSafeInteger(first) && first > 0 ? first : undefined,
                        Number.isSafeInteger(last) && last >= first ? last : undefined);
                }
                for (const diff of extractDiffs(update.content)) { live.recorder.report(diff.path, diff); }
                if (!tool.diffs?.length && tool.filePath && tool.kind === "edit" && tool.status === "completed") {
                    live.recorder.report(tool.filePath);
                }
            }
        } else if (kind === "plan") {
            this.finalizeActiveThoughts(chat);
            const entries = Array.isArray(update.entries) ? update.entries : [];
            const text = entries.map((entry) => {
                const item = asRecord(entry);
                return `- [${String(item.status ?? "pending")}] ${String(item.content ?? "")}`;
            }).join("\n");
            const done = entries.length > 0 && entries.every((entry) => {
                const s = String(asRecord(entry).status ?? "");
                return s === "completed" || s === "done";
            });
            this.upsertMessage(chat, {
                id: `plan:${this.turnToken || "active"}`,
                role: "tool",
                kind: "plan",
                title: "执行计划",
                status: done ? "completed" : "in_progress",
                text,
            });
        } else if (kind === "current_mode_update") {
            this.currentModeId = String(update.currentModeId ?? "");
            this.pushStatus();
        } else if (kind === "config_option_update") {
            this.applySessionMeta({ configOptions: update.configOptions });
            this.pushStatus();
        } else if (kind === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
            chat.title = update.title.trim();
            this.sessions = mergeSessionLists(this.sessions, chat, workspacePaths());
            this.pushStatus();
        } else if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
            const serverCommands = update.availableCommands.map((item) => {
                const command = asRecord(item);
                return { name: String(command.name ?? ""), description: String(command.description ?? "") };
            }).filter((item) => item.name);
            this.commands = withBuiltinCommands(serverCommands);
            this.pushStatus();
        } else if (kind === "usage_update") {
            if (typeof update.used === "number" && typeof update.size === "number" && update.size > 0) {
                this.recordContextUsage(chat, update.used, update.size);
                if (this.status === "ready" && this.active === chat) {
                    this.statusText = this.readyLabel();
                }
                this.pushStatus();
            }
        }
        if (isLive) {
            const usage = readPromptUsage(update);
            if (usage) {
                live.updateUsage = usage;
                this.unconfirmedMessages.delete(live.message);
            }
            const stop = readStopReason(update);
            if (stop) {
                live.stopReason = stop;
                if (this.awaitingIdle) {
                    this.finishTurn(stop);
                }
            }
        }
    }

    private applySessionMeta(payload: unknown): void {
        const tier = readAntigravityTier(payload);
        if (tier) {
            const tierChanged = JSON.stringify(this.quota.tier ?? null) !== JSON.stringify(tier);
            this.quota.tier = tier;
            if (!this.quota.upgradeUri && tier.upgradeUri) {
                this.quota.upgradeUri = tier.upgradeUri;
            }
            if (tierChanged) {
                saveCachedQuota(this.context.globalState, this.quota);
            }
        }
        const record = asRecord(payload);
        const modes = asRecord(record.modes);
        if (Array.isArray(modes.availableModes)) {
            this.modes = modes.availableModes.map((item) => {
                const mode = asRecord(item);
                const description = typeof mode.description === "string" && mode.description.trim()
                    ? mode.description.trim()
                    : undefined;
                return { id: String(mode.id ?? ""), name: String(mode.name ?? mode.id ?? ""), description };
            }).filter((item) => item.id);
            this.currentModeId = String(modes.currentModeId ?? this.currentModeId);
        }
        if (Array.isArray(record.configOptions)) {
            const seen = new Set<string>();
            const next: ConfigOptionView[] = [];
            for (const item of record.configOptions) {
                const option = asRecord(item);
                if (option.type && option.type !== "select") {
                    continue;
                }
                const choices = flattenOptions(option.options);
                if (!choices.length || typeof option.id !== "string") {
                    continue;
                }
                const category = typeof option.category === "string" ? option.category : undefined;
                if (option.id === "mode" || category === "mode") {
                    if (!this.modes.length) {
                        this.modes = choices.map((choice) => ({
                            id: choice.value,
                            name: choice.name,
                            description: choice.description,
                        }));
                    }
                    if (typeof option.currentValue === "string" && option.currentValue) {
                        this.currentModeId = option.currentValue;
                    }
                    continue;
                }
                if (seen.has(option.id)) {
                    continue;
                }
                seen.add(option.id);
                next.push({
                    id: option.id,
                    name: String(option.name ?? option.id),
                    category,
                    current: String(option.currentValue ?? choices[0].value),
                    options: choices,
                });
            }
            this.options = next;
        }
    }

    private async current(): Promise<ChatRecord> {
        if (this.active) {
            return this.active;
        }
        const chat = createDraftChat({ cwd: workspaceCwd() });
        this.active = chat;
        return chat;
    }

    private targetChat(): ChatRecord | undefined {
        return this.streamingChat ?? this.active;
    }

    private addMessage(chat: ChatRecord, message: StoredMessage): void {
        chat.messages.push(message);
        chat.updatedAt = Date.now();
        this.queueDelta(chat, message);
    }

    private appendText(chat: ChatRecord, id: string, role: StoredMessage["role"], text: string, title?: string): void {
        if (!text) {
            return;
        }
        const last = chat.messages.at(-1);
        if (last && (last.id === id || last.id.startsWith(`${id}#`))) {
            last.text += text;
            this.queueDelta(chat, last);
            return;
        }
        const nextId = chat.messages.some((item) => item.id === id) ? `${id}#${chat.messages.length}` : id;
        this.upsertMessage(chat, { id: nextId, role, text, title });
    }

    private appendThought(chat: ChatRecord, id: string, text: string): void {
        if (!text) {
            return;
        }
        const last = chat.messages.at(-1);
        if (last && last.role === "thought" && (last.id === id || last.id.startsWith(`${id}#`)) && last.status !== "completed") {
            last.text += text;
            last.status = "in_progress";
            this.queueDelta(chat, last);
            return;
        }
        this.finalizeActiveThoughts(chat);
        const nextId = chat.messages.some((item) => item.id === id) ? `${id}#${chat.messages.length}` : id;
        this.upsertMessage(chat, {
            id: nextId,
            role: "thought",
            title: "思考",
            status: "in_progress",
            startedAt: Date.now(),
            text,
        });
    }

    private finalizeActiveThoughts(chat: ChatRecord, status: "completed" | "cancelled" | "failed" = "completed"): void {
        for (const message of finalizeThoughts(chat, status)) {
            this.queueDelta(chat, message);
        }
    }

    private finalizeActiveMessages(chat: ChatRecord, status: "completed" | "cancelled" | "failed"): void {
        const now = Date.now();
        for (const message of chat.messages) {
            if ((message.role === "thought" || message.role === "tool") && (message.status === "in_progress" || message.status === "pending")) {
                message.status = status;
                if (!message.finishedAt) {
                    message.finishedAt = now;
                }
                this.queueDelta(chat, message);
            }
        }
    }

    private upsertTool(chat: ChatRecord, update: Record<string, unknown>, fresh: boolean): StoredMessage {
        const message = applyToolUpdate(chat, update, fresh, workspacePaths(), false);
        chat.updatedAt = Date.now();
        this.queueDelta(chat, message);
        return message;
    }

    private upsertMessage(chat: ChatRecord, message: StoredMessage): void {
        const index = chat.messages.findIndex((item) => item.id === message.id);
        if (index >= 0) {
            chat.messages[index] = { ...chat.messages[index], ...message };
            this.queueDelta(chat, chat.messages[index]);
        } else {
            chat.messages.push(message);
            this.queueDelta(chat, message);
        }
        chat.updatedAt = Date.now();
    }

    private queueDelta(chat: ChatRecord, message: StoredMessage): void {
        if (this.active !== chat) {
            return;
        }
        this.pendingDeltas.set(message.id, message);
        if (!this.deltaTimer) {
            this.deltaTimer = setTimeout(() => this.flushDeltas(), 40);
        }
    }

    private clearPendingDeltas(): void {
        if (this.deltaTimer) {
            clearTimeout(this.deltaTimer);
            this.deltaTimer = undefined;
        }
        this.pendingDeltas.clear();
    }

    private flushDeltas(): void {
        this.deltaTimer = undefined;
        for (const message of this.pendingDeltas.values()) {
            this.post({ type: "delta", message });
        }
        this.pendingDeltas.clear();
    }

    private stopProcess(finalizeStatus: "cancelled" | "failed" = "cancelled"): void {
        this.detachConnection(finalizeStatus)?.dispose();
    }

    private async stopConnectionAndWait(finalizeStatus: "cancelled" | "failed" = "cancelled"): Promise<void> {
        await this.detachConnection(finalizeStatus)?.disposeAndWait();
    }

    private detachConnection(finalizeStatus: "cancelled" | "failed" = "cancelled"): AcpConnection | undefined {
        this.settleLivePrompt();
        this.clearCancelTimer();
        this.connectGeneration += 1;
        this.connectAbort?.abort();
        this.connectAbort = undefined;
        this.connectionPromise = undefined;
        const current = this.connection;
        this.connection = undefined;
        this.initialized = false;
        this.activeSessionId = undefined;
        this.connectionSessions.clear();
        this.loadingSession = undefined;
        this.historyLoading = false;
        this.clearPendingInteractions();
        this.tools.dispose();
        const hadActiveTurn = this.busy || this.awaitingIdle || Boolean(this.streamingChatId || this.streamingChat);
        if (hadActiveTurn) {
            const target = this.streamingChat ?? this.active;
            if (target && !this.disposed) {
                this.finalizeActiveMessages(target, finalizeStatus);
            }
            this.busy = false;
            this.awaitingIdle = false;
            this.streamingChat = undefined;
            this.streamingChatId = undefined;
            this.pendingPrompt = undefined;
            this.queue.length = 0;
            this.turnToken = randomUUID();
        }
        return current;
    }

    private clearCancelTimer(): void {
        if (this.cancelTimer) {
            clearTimeout(this.cancelTimer);
            this.cancelTimer = undefined;
        }
    }

    private clearPendingInteractions(): void {
        for (const waiter of this.permissionWaiters.values()) {
            waiter(null);
        }
        this.permissionWaiters.clear();
        this.permission = undefined;
        this.cancelAllElicitations();
    }

    private requireConnection(): AcpConnection {
        if (!this.connection) {
            throw new Error("反重力尚未连接");
        }
        return this.connection;
    }

    private markAuthenticated(): void {
        this.hasAuthenticatedInSession = true;
        if (!this.hasEverAuthenticated) {
            this.hasEverAuthenticated = true;
            void this.context.globalState.update(AUTH_CONFIRMED_KEY, true);
        }
    }

    private handleAuthFailure(): void {
        if (this.hasAuthenticatedInSession) {
            this.status = "error";
            this.statusText = "登录状态暂时异常，请在设置中重连或重新登录";
            this.pushStatus();
            return;
        }
        if (this.hasEverAuthenticated) {
            this.hasEverAuthenticated = false;
            void this.context.globalState.update(AUTH_CONFIRMED_KEY, false);
        }
        this.status = "auth";
        this.statusText = "需要登录反重力";
        this.ensureFallbackAuth();
        this.pushStatus();
    }

    private ensureFallbackAuth(): void {
        if (this.authMethods.length) {
            return;
        }
        this.authMethods = [{ id: "oauth-personal", name: "Log in with Google" }];
    }

    private activeUsageText(): string {
        const stats = this.active?.tokenStats;
        if (!stats) {
            return "";
        }
        if (stats.contextSize > 0) {
            return formatUsage(stats.contextUsed, stats.contextSize);
        }
        if (stats.total.totalTokens > 0) {
            return `${formatTokenCount(stats.total.totalTokens)} tok`;
        }
        return "";
    }

    private recordContextUsage(chat: ChatRecord, used: number, size: number): void {
        const stats = applyContextUsage(chat, used, size);
        if (chat.acpSessionId) {
            this.tokenCache.set(chat.acpSessionId, stats);
        }
    }

    private currentModelInfo(): { modelId?: string; modelName?: string } {
        const opt = this.options.find((item) => item.id === "model" || item.category === "model");
        if (!opt) {
            return {};
        }
        const selected = opt.options.find((choice) => choice.value === opt.current);
        return {
            modelId: opt.current || undefined,
            modelName: selected?.name || opt.current || undefined,
        };
    }

    private recordTurnUsage(chat: ChatRecord, turnUsage: TokenUsage): void {
        const stats = applyTurnUsage(chat, turnUsage, this.currentModelInfo());
        if (chat.acpSessionId) {
            this.tokenCache.set(chat.acpSessionId, stats);
        }
        this.sessions = mergeSessionLists(this.sessions, chat, workspacePaths());
        if (this.status === "ready" && this.active === chat) {
            this.statusText = this.readyLabel();
        }
        this.pushStatus();
    }

    private scheduleInitialQuotaWarmup(): void {
        if (
            this.disposed
            || this.initialQuotaWarmed
            || this.quota.fetchedAt
            || this.quota.groups.length
            || this.quotaPromise
            || this.status !== "ready"
        ) {
            return;
        }
        this.initialQuotaWarmed = true;
        this.quotaWarmTimer = setTimeout(() => {
            this.quotaWarmTimer = undefined;
            if (!this.disposed && this.status === "ready" && !this.quota.fetchedAt && !this.quotaPromise) {
                void this.refreshQuota(false);
            }
        }, 2000);
    }

    private async refreshQuota(force = false): Promise<void> {
        if (this.quotaPromise) {
            await this.quotaPromise;
            return;
        }
        if (!force && (this.quota.fetchedAt || this.quota.groups.length) && !this.quota.error) {
            return;
        }
        if (this.status === "auth") {
            this.quota = {
                ...this.quota,
                loading: false,
                error: "请先登录反重力后再查看剩余用量",
            };
            this.pushStatus();
            return;
        }
        const run = this.runQuotaFetch().finally(() => {
            this.quotaPromise = undefined;
        });
        this.quotaPromise = run;
        await run;
    }

    private enqueueQuotaCli<T>(task: () => Promise<T>): Promise<T> {
        const run = this.quotaCliChain.then(task, task);
        this.quotaCliChain = run.then(() => undefined, () => undefined);
        return run;
    }

    private async runQuotaFetch(): Promise<void> {
        this.quota = {
            ...this.quota,
            loading: true,
            error: undefined,
        };
        this.pushStatus();
        try {
            let binary = this.runtimeBinary;
            if (!binary) {
                const info = await this.runtime.ensure({
                    binaryPath: this.settings.binaryPath,
                });
                binary = info.binary;
                this.runtimeBinary = info.binary;
                this.runtimeInstalled = true;
                this.runtimeLabel = formatRuntimeLabel(info);
            }
            const apiKey = await this.context.secrets.get(API_KEY_SECRET) || await this.context.secrets.get(LEGACY_API_KEY_SECRET);
            const cwd = workspaceCwd();
            const env = agentEnv(this.settings, apiKey);
            const usage = await this.enqueueQuotaCli(() => fetchUsageQuota({ binary, cwd, env }));
            if (this.disposed) {
                return;
            }
            const fetchedAt = Date.now();
            this.quota = {
                ...this.quota,
                loading: false,
                fetchedAt,
                error: undefined,
                description: usage.description,
                groups: usage.groups,
                upgradeUri: this.quota.upgradeUri ?? this.quota.tier?.upgradeUri,
            };
            saveCachedQuota(this.context.globalState, this.quota);
            this.pushStatus();
            void this.enqueueQuotaCli(() => fetchCreditsQuota({ binary, cwd, env }).catch(() => undefined))
                .then((credits) => {
                    if (!credits || this.disposed || this.quota.fetchedAt !== fetchedAt) {
                        return;
                    }
                    if (credits.remainingCredits === undefined && !credits.upgradeUri) {
                        return;
                    }
                    this.quota = {
                        ...this.quota,
                        remainingCredits: credits.remainingCredits ?? this.quota.remainingCredits,
                        upgradeUri: credits.upgradeUri ?? this.quota.upgradeUri,
                    };
                    saveCachedQuota(this.context.globalState, this.quota);
                    this.pushStatus();
                });
        } catch (error) {
            if (this.disposed) {
                return;
            }
            const message = withNetworkHint(error);
            this.quota = {
                ...this.quota,
                loading: false,
                error: message,
            };
            this.output.appendLine(`查询剩余用量失败：${message}`);
            this.pushStatus();
        }
    }

    private applyExtensionChange(reason: string): void {
        if (!this.runtimeInstalled || this.status === "setup" || this.status === "auth") {
            return;
        }
        if (this.busy) {
            this.restartAfterTurn = true;
            this.statusText = `${reason}，当前回合结束后重连生效`;
            this.pushStatus();
            return;
        }
        if (this.connection && this.initialized) {
            this.stopProcess();
            void this.rebindActiveAfterRestart();
        }
    }

    private readyLabel(): string {
        const skip = this.isSkipPermissions() ? "跳过权限" : "";
        return [this.runtimeLabel, skip, this.proxyLabel()].filter(Boolean).join(" · ");
    }

    private network(): { proxy: string; socksProxy: string; noProxy: string } {
        return {
            proxy: this.settings.proxy,
            socksProxy: this.settings.socksProxy,
            noProxy: this.settings.noProxy,
        };
    }

    private proxyLabel(): string {
        const { proxy, socksProxy } = this.network();
        if (!proxy && !socksProxy) {
            return "";
        }
        const short = redactProxy(proxy || socksProxy).replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/+$/, "");
        return `代理 ${short}`;
    }

    private retitle(chat: ChatRecord, outgoing: Outgoing): void {
        if (chat.imported || (chat.title !== "新对话" && chat.title !== "未命名对话")) {
            return;
        }
        const first = outgoing.attachments[0];
        const fallback = first?.fileName || (first?.kind === "image" ? "图片对话" : "选中内容");
        chat.title = titleFrom(outgoing.text || fallback);
    }

    private viewState(): ViewState {
        const chat = this.active;
        const skip = this.isSkipPermissions();
        const modes = this.modes.length
            ? [
                ...this.modes,
                {
                    id: SKIP_PERMISSIONS_MODE_ID,
                    name: "跳过权限",
                    description: "启用 --dangerously-skip-permissions，自动批准所有工具、编辑与命令",
                },
            ]
            : [];
        const cfg = vscode.workspace.getConfiguration("magy");
        const explicitProxy = normalizeProxy(String(cfg.get("proxy", "") ?? ""));
        const explicitSocksProxy = normalizeSocksProxy(String(cfg.get("socksProxy", "") ?? ""));
        return {
            chats: this.sessions,
            activeId: chat?.acpSessionId || chat?.id || "",
            activeTitle: chat?.title || "新对话",
            historyLoading: this.historyLoading,
            loadingChatId: this.loadingSession?.sessionId,
            messages: chat?.messages ?? [],
            attachments: this.draft,
            status: this.status,
            statusText: this.statusText,
            runtimeLabel: this.runtimeLabel,
            runtimeInstalled: this.runtimeInstalled,
            authenticated: this.hasAuthenticatedInSession || this.status === "ready" || this.status === "running",
            proxy: this.proxyLabel(),
            proxyUrl: this.network().proxy,
            usageText: this.activeUsageText(),
            busy: this.busy,
            modes,
            currentModeId: skip && modes.length ? SKIP_PERMISSIONS_MODE_ID : this.currentModeId,
            options: this.options,
            authMethods: this.authMethods,
            permission: this.permission,
            elicitation: this.elicitationQueue[0]?.view,
            commands: withBuiltinCommands(this.commands),
            tokenStats: chat?.tokenStats,
            quota: this.quota,
            extensions: this.extensionBridge.currentState(),
            imageSupported: this.initialized ? this.agentSupportsImage : true,
            settings: {
                proxy: explicitProxy,
                effectiveProxy: this.network().proxy,
                socksProxy: explicitSocksProxy,
                effectiveSocksProxy: this.network().socksProxy,
                noProxy: this.settings.noProxy,
                dangerouslySkipPermissions: this.settings.dangerouslySkipPermissions,
                sandbox: this.settings.sandbox,
                binaryPath: this.settings.binaryPath,
                cursorDataDir: this.settings.cursorDataDir,
                fontSize: this.settings.fontSize,
                outputDetail: this.settings.outputDetail,
            },
        };
    }

    private syncViewTitle(): void {
        if (!this.view) {
            return;
        }
        const title = this.active?.title?.trim() || "新对话";
        if (this.view.title !== title) {
            this.view.title = title;
        }
    }

    private postSnapshot(): void {
        this.syncViewTitle();
        this.flushDeltas();
        this.post({ type: "snapshot", state: this.viewState() });
    }

    private pushStatus(): void {
        this.syncViewTitle();
        const state = this.viewState();
        this.post({
            type: "status",
            state: {
                ...state,
                messages: [],
            },
        });
    }

    private post(message: HostMessage): void {
        void this.webview?.postMessage(message);
    }

    private async focus(): Promise<void> {
        try {
            await vscode.commands.executeCommand("magy.chat.focus");
        } catch {
            try {
                await vscode.commands.executeCommand("workbench.view.extension.magy");
            } catch (fallbackError) {
                this.output.appendLine(withNetworkHint(fallbackError));
            }
        }
    }

    private fail(message: string): void {
        if (this.disposed) {
            return;
        }
        const live = this.livePrompt;
        if (live?.contextPrompt && !live.chat.needsContext && this.unconfirmedMessages.has(live.message)) {
            message += "。历史上下文可能已送达，请在历史会话中核对进度后继续。";
        }
        this.settleLivePrompt();
        this.clearCancelTimer();
        this.loadingSession = undefined;
        this.historyLoading = false;
        const target = this.streamingChat ?? this.active;
        if (target) {
            this.finalizeActiveMessages(target, "failed");
        }
        this.busy = false;
        this.awaitingIdle = false;
        this.streamingChat = undefined;
        this.streamingChatId = undefined;
        this.turnToken = randomUUID();
        this.queue.length = 0;
        this.status = "error";
        this.statusText = message;
        this.clearPendingInteractions();
        this.ensureFallbackAuth();
        this.pushStatus();
        this.output.appendLine(message);
    }
}

function formatRuntimeLabel(info: RuntimeInfo): string {
    const prefix = info.source === "custom" ? "自定义" : "系统";
    if (info.version && info.version !== "自定义" && info.version !== "系统") {
        return `${prefix} ${info.version}`;
    }
    return info.source === "custom" ? "自定义路径" : "系统 CLI";
}

function pickAutoApproveOption(options: unknown[]): string | null {
    const list = options.map((item) => {
        const record = asRecord(item);
        return {
            id: String(record.optionId ?? record.id ?? ""),
            kind: String(record.kind ?? ""),
        };
    }).filter((item) => item.id);
    if (!list.length) {
        return null;
    }
    const allowAlways = list.find((item) => item.kind === "allow_always");
    if (allowAlways) {
        return allowAlways.id;
    }
    const allowOnce = list.find((item) => item.kind === "allow_once");
    if (allowOnce) {
        return allowOnce.id;
    }
    const nonReject = list.find((item) => !/reject|deny|cancel/i.test(item.kind) && !/reject|deny|cancel/i.test(item.id));
    return (nonReject ?? list[0]).id;
}

function googleOnly(methods: AuthMethodView[]): AuthMethodView[] {
    const google = methods.find((method) => method.id === "oauth-personal" || /google/i.test(method.name));
    return google ? [google] : [];
}

function userMessage(outgoing: Outgoing): StoredMessage {
    return blankMessage("user", outgoing.text, {
        attachments: outgoing.attachments.length ? outgoing.attachments : undefined,
    });
}

function attachmentKey(attachment: CodeAttachment): string {
    if (attachment.kind === "image" && attachment.imageData) {
        const digest = createHash("sha256").update(attachment.imageData).digest("hex");
        return `image:${attachment.mimeType ?? ""}:${digest}`;
    }
    return `${attachment.kind ?? "selection"}:${attachment.relativePath}:${attachment.startLine}:${attachment.endLine}:${attachment.text}`;
}
