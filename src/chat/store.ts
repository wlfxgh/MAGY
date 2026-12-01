import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { asRecord } from "../util";
import type { ChatMeta, ChatRecord, ChatTokenStats, StoredMessage } from "./types";

const SESSION_TOKEN_STATS_KEY = "magy.sessionTokenStats";
const MAX_CACHED_SESSION_STATS = 120;
const FILE_LOCKED_RE = /being used by another process|used by another process|another process.*using|resource busy or locked|\bebusy\b|sharing violation|另一个程序正在使用此文件|正由另一进程使用/i;

export interface MementoLike {
    get<T>(key: string): T | undefined;
    update(key: string, value: unknown): PromiseLike<void> | void;
}

interface CachedTokenEntry {
    stats: ChatTokenStats;
    updatedAt: number;
}

/** Finalizes any leftover `in_progress`/`pending` thought or tool items from a previous run. */
export function sanitizeStaleChatRecord(record: ChatRecord, now = Date.now()): boolean {
    if (!Array.isArray(record.messages)) {
        return false;
    }
    let changed = false;
    const fallbackFinishedAt = record.updatedAt || now;
    for (const message of record.messages) {
        if ((message.role === "thought" || message.role === "tool") && (message.status === "in_progress" || message.status === "pending")) {
            message.status = "cancelled";
            if (!message.finishedAt) {
                message.finishedAt = Math.max(message.startedAt ?? 0, fallbackFinishedAt);
            }
            changed = true;
        }
    }
    return changed;
}

/** Creates an in-memory conversation state object backed by AGY ACP sessions. */
export function createDraftChat(partial: Partial<ChatRecord> = {}): ChatRecord {
    const now = Date.now();
    const id = partial.id || partial.acpSessionId || randomUUID();
    return {
        id,
        title: partial.title || "新对话",
        createdAt: partial.createdAt ?? now,
        updatedAt: partial.updatedAt ?? now,
        cwd: partial.cwd,
        inWorkspace: partial.inWorkspace ?? true,
        imported: partial.imported,
        acpSessionId: partial.acpSessionId,
        draft: partial.draft ?? !partial.acpSessionId,
        needsContext: partial.needsContext ?? false,
        importedHistory: partial.importedHistory,
        tokenStats: partial.tokenStats,
        messages: partial.messages ?? [],
    };
}

/** Normalizes ACP session working directory strings (e.g. `/c:/repo` -> `c:\repo` on Windows). */
export function normalizeSessionCwd(raw?: string): string {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) {
        return "";
    }
    const stripped = trimmed.replace(/^\/([A-Za-z]:[\\/]?)/, "$1");
    const isWin = /^[A-Za-z]:/.test(stripped) || stripped.startsWith("\\\\") || process.platform === "win32";
    const normalized = (isWin ? path.win32 : path.posix).normalize(stripped);
    if (isWin) {
        return normalized.length > 3 ? normalized.replace(/[\\/]+$/, "") : normalized;
    }
    return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

/** Checks whether an ACP session `cwd` belongs to any of the opened workspace roots. */
export function isCwdInWorkspace(sessionCwd: string | undefined, workspaceRoots: readonly string[]): boolean {
    if (!workspaceRoots.length) {
        return true;
    }
    const normSession = normalizeSessionCwd(sessionCwd);
    if (!normSession) {
        return false;
    }
    const isWin = /^[A-Za-z]:/.test(normSession) || process.platform === "win32";
    const ops = isWin ? path.win32 : path.posix;
    const target = isWin ? normSession.toLowerCase() : normSession;
    for (const rootRaw of workspaceRoots) {
        const normRoot = normalizeSessionCwd(rootRaw);
        if (!normRoot) {
            continue;
        }
        const root = isWin ? normRoot.toLowerCase() : normRoot;
        const rel = ops.relative(root, target);
        if (rel === "" || (!rel.startsWith("..") && !ops.isAbsolute(rel))) {
            return true;
        }
    }
    return false;
}

/** Parses one page of ACP `session/list` response into sorted `ChatMeta` items. */
export function parseAcpSessionList(
    raw: unknown,
    workspaceRoots: readonly string[],
    statsFor?: (sessionId: string) => ChatTokenStats | undefined,
): { sessions: ChatMeta[]; nextCursor?: string } {
    const record = asRecord(raw);
    const items = Array.isArray(record.sessions) ? record.sessions : [];
    const sessions: ChatMeta[] = [];
    for (const entry of items) {
        const item = asRecord(entry);
        const sessionId = typeof item.sessionId === "string" ? item.sessionId.trim() : "";
        if (!sessionId) {
            continue;
        }
        const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : "未命名对话";
        const cwd = normalizeSessionCwd(typeof item.cwd === "string" ? item.cwd : undefined);
        const updatedAt = parseTimestampMs(item.updatedAt);
        const stats = statsFor?.(sessionId);
        const totalTokens = stats?.total?.totalTokens || stats?.contextUsed || 0;
        sessions.push({
            id: sessionId,
            acpSessionId: sessionId,
            title,
            cwd: cwd || undefined,
            inWorkspace: isCwdInWorkspace(cwd, workspaceRoots),
            updatedAt,
            totalTokens: totalTokens > 0 ? totalTokens : undefined,
        });
    }
    const nextCursor = typeof record.nextCursor === "string" && record.nextCursor.trim()
        ? record.nextCursor.trim()
        : undefined;
    return { sessions, nextCursor };
}

/** Merges listed AGY sessions with active in-memory session updates and sorts newest first. */
export function mergeSessionLists(
    listed: readonly ChatMeta[],
    active: ChatRecord | undefined,
    workspaceRoots: readonly string[],
): ChatMeta[] {
    const byId = new Map<string, ChatMeta>();
    for (const item of listed) {
        if (!item?.id) {
            continue;
        }
        byId.set(item.id, item);
    }
    if (active) {
        const remoteId = active.acpSessionId;
        const hasDialogue = active.messages.some((m) => m.role === "user" || m.role === "assistant");
        if (remoteId && byId.has(remoteId)) {
            const existing = byId.get(remoteId)!;
            const totalTokens = active.tokenStats?.total?.totalTokens || active.tokenStats?.contextUsed || existing.totalTokens || 0;
            const keepActiveTitle = active.title && active.title !== "新对话" && active.title !== "未命名对话";
            byId.set(remoteId, {
                ...existing,
                title: keepActiveTitle ? active.title : existing.title,
                updatedAt: Math.max(existing.updatedAt, active.updatedAt),
                totalTokens: totalTokens > 0 ? totalTokens : undefined,
            });
        } else if (hasDialogue && (!active.draft || Boolean(remoteId))) {
            const id = remoteId || active.id;
            const cwd = normalizeSessionCwd(active.cwd) || normalizeSessionCwd(workspaceRoots[0]);
            const totalTokens = active.tokenStats?.total?.totalTokens || active.tokenStats?.contextUsed || 0;
            byId.set(id, {
                id,
                acpSessionId: remoteId,
                title: active.title || "新对话",
                cwd: cwd || undefined,
                inWorkspace: isCwdInWorkspace(cwd, workspaceRoots),
                imported: active.imported,
                updatedAt: active.updatedAt,
                totalTokens: totalTokens > 0 ? totalTokens : undefined,
            });
        }
    }
    return [...byId.values()].sort((left, right) => right.updatedAt - left.updatedAt);
}

/** Lightweight per-session token/cost metadata cache (never stores message contents). */
export class TokenStatsCache {
    private map = new Map<string, CachedTokenEntry>();

    constructor(private readonly storage: MementoLike) {
        const raw = storage.get<Record<string, CachedTokenEntry>>(SESSION_TOKEN_STATS_KEY);
        if (raw && typeof raw === "object") {
            for (const [key, entry] of Object.entries(raw)) {
                if (key && entry && typeof entry === "object" && entry.stats) {
                    this.map.set(key, entry);
                }
            }
        }
    }

    get(sessionId: string): ChatTokenStats | undefined {
        const entry = this.map.get(sessionId);
        return entry ? structuredClone(entry.stats) : undefined;
    }

    set(sessionId: string, stats: ChatTokenStats): void {
        if (!sessionId) {
            return;
        }
        this.map.set(sessionId, {
            stats: structuredClone(stats),
            updatedAt: stats.updatedAt || Date.now(),
        });
        this.trim();
        void this.persist();
    }

    delete(sessionId: string): void {
        if (!sessionId || !this.map.delete(sessionId)) {
            return;
        }
        void this.persist();
    }

    private trim(): void {
        if (this.map.size <= MAX_CACHED_SESSION_STATS) {
            return;
        }
        const sorted = [...this.map.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt);
        this.map = new Map(sorted.slice(0, MAX_CACHED_SESSION_STATS));
    }

    private persist(): PromiseLike<void> | void {
        return this.storage.update(SESSION_TOKEN_STATS_KEY, Object.fromEntries(this.map));
    }
}

/** Validates an AGY session ID before passing to CLI subcommands. */
export function isSafeSessionId(id: string): boolean {
    return /^[0-9a-f-]{8,64}$/i.test(id) && !id.startsWith("-");
}

/** Detects Windows/POSIX file lock failures when removing a conversation database. */
export function isFileLockedError(error: unknown): boolean {
    const text = error instanceof Error ? error.message : String(error ?? "");
    return FILE_LOCKED_RE.test(text);
}

/** Condenses multi-line `agy conversations clean` failure output for notifications. */
export function summarizeDeleteError(error: unknown): string {
    const text = (error instanceof Error ? error.message : String(error ?? "")).trim();
    if (!text) {
        return "未知错误";
    }
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const warning = lines.find((line) => /^warning:\s*delete\b/i.test(line))
        ?? lines.find((line) => /^warning:/i.test(line));
    if (warning) {
        return warning.replace(/^warning:\s*/i, "").trim();
    }
    const errLine = lines.find((line) => /^error:/i.test(line) && !/^error:\s*\d+\s+error\(s\)/i.test(line));
    if (errLine) {
        return errLine.replace(/^error:\s*/i, "").trim();
    }
    const informative = lines.filter((line) => !/^error:\s*\d+\s+error\(s\)/i.test(line));
    return informative[informative.length - 1] ?? lines[lines.length - 1] ?? text;
}

/** Deletes a saved AGY conversation on disk via `agy conversations clean --yes <id>`. */
export function deleteAgyConversation(
    binary: string,
    sessionId: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
): Promise<void> {
    if (!isSafeSessionId(sessionId)) {
        return Promise.reject(new Error("无效的会话编号"));
    }
    return new Promise((resolve, reject) => {
        execFile(binary, ["conversations", "clean", "--yes", sessionId], {
            cwd,
            env,
            windowsHide: true,
            timeout: 15000,
        }, (error, stdout, stderr) => {
            if (!error) {
                resolve();
                return;
            }
            const combined = `${stdout || ""}\n${stderr || ""}`.trim();
            if (/not found/i.test(combined)) {
                resolve();
                return;
            }
            reject(new Error(combined || error.message));
        });
    });
}

/** Constructs an in-memory `StoredMessage` with a fresh UUID. */
export function blankMessage(role: StoredMessage["role"], text: string, extra: Partial<StoredMessage> = {}): StoredMessage {
    return { id: randomUUID(), role, text, ...extra };
}

function parseTimestampMs(value: unknown): number {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        return value;
    }
    if (typeof value === "string" && value.trim()) {
        const parsed = Date.parse(value.trim());
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed;
        }
    }
    return 0;
}
