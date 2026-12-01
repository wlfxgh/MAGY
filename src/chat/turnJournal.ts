import { createHash, randomUUID } from "node:crypto";
import * as path from "node:path";
import type { ToolObserver } from "../acp/tools";
import { fileKey, type FileSnapshot } from "./fileSnapshots";
import type { MementoLike } from "./store";
import { toDisplayPath } from "./toolFormat";
import type { AgentRead, ChatRecord, CodeAttachment, StoredMessage, TokenUsage, ToolDiff, TurnRead, TurnView } from "./types";

const STORE_KEY = "magy.turnJournal.v1";
const MAX_TURNS = 240;
const MAX_JOURNAL_BYTES = 6 * 1024 * 1024;
const MAX_TURN_CHARS = 768 * 1024;
const MAX_READ_DETAILS = 200;

type Range = [number, number];
export interface TurnFile {
    id: string;
    path: string;
    label: string;
    snapshot?: FileSnapshot;
    reported?: { before: string; after: string }[];
    note?: string;
    undone?: boolean;
}

export interface SavedTurn {
    id: string;
    session: string;
    promptHash: string;
    answerHash: string;
    usage?: TokenUsage;
    toolCalls: number;
    reads: TurnRead[];
    readCount: number;
    readChars: number;
    files: TurnFile[];
    agentReads: AgentRead[];
}

function promptHash(text: string, attachments: readonly CodeAttachment[] = []): string {
    const hash = createHash("sha256").update(text);
    for (const image of attachments) {
        if (image.kind === "image" && image.imageData) {
            hash.update("\0").update(image.mimeType ?? "").update("\0").update(image.imageData);
        }
    }
    return hash.digest("hex");
}

/** Tracks the union of all earlier intervals for the same path in this turn. */
function repeatedRanges(covered: Map<string, Range[]>, key: string, first: number, last: number): Range[] {
    const prior = covered.get(key) ?? [];
    const repeated: Range[] = [];
    if (first <= last) {
        for (const [lo, hi] of prior) {
            if (lo <= last && hi >= first) { repeated.push([Math.max(lo, first), Math.min(hi, last)]); }
        }
        const merged: Range[] = [];
        for (const range of [...prior, [first, last] as Range].sort((a, b) => a[0] - b[0])) {
            const tail = merged.at(-1);
            if (tail && range[0] <= tail[1] + 1) { tail[1] = Math.max(tail[1], range[1]); }
            else { merged.push(range); }
        }
        covered.set(key, merged);
    }
    return repeated;
}

export function turnView(turn: SavedTurn): TurnView {
    const { id, usage, toolCalls, reads, readCount, readChars } = turn;
    return { id, usage, toolCalls, reads, readCount, readChars, agentReads: turn.agentReads, files: turn.files.map((file) => ({
        id: file.id, path: file.label, hasDiff: !!(file.snapshot || file.reported?.length),
        canUndo: !!file.snapshot && !file.undone, note: file.undone ? "已撤销" : file.note,
    })) };
}

/** One observer per submitted prompt. Lifecycle updates for a tool ID count once. */
export class TurnRecorder implements ToolObserver {
    private readonly tools = new Set<string>();
    private readonly covered = new Map<string, Range[]>();
    private readonly files = new Map<string, TurnFile>();
    private readonly writes = new Set<string>();
    private readonly response = createHash("sha256");
    private readonly reads: TurnRead[] = [];
    private readonly agentReadCalls = new Map<string, Omit<AgentRead, "repeated">>();
    private readCount = 0;
    private readChars = 0;
    private remaining = MAX_TURN_CHARS;
    private readonly key: string;
    lastReply?: StoredMessage;

    constructor(text: string, attachments: readonly CodeAttachment[], private readonly roots: string[], private readonly cwd: string) {
        this.key = promptHash(text, attachments);
    }

    get hasActivity(): boolean { return !!(this.tools.size || this.readCount || this.files.size); }

    answer(chunk: string, message: StoredMessage): void {
        this.response.update(chunk);
        this.lastReply = message;
    }

    read(file: string, first: number, last: number, chars: number, partial: boolean): void {
        this.readCount++;
        this.readChars += chars;
        if (this.reads.length >= MAX_READ_DETAILS) { return; }
        const repeated = repeatedRanges(this.covered, fileKey(path.resolve(file)), first, last);
        this.reads.push({ path: toDisplayPath(file, this.roots), first, last, chars, partial, repeated });
    }

    private file(raw: string): TurnFile {
        const full = path.resolve(this.cwd, raw);
        const key = fileKey(full);
        let entry = this.files.get(key);
        if (!entry) {
            entry = { id: randomUUID(), path: full, label: toDisplayPath(full, this.roots) };
            this.files.set(key, entry);
        }
        return entry;
    }

    write(raw: string, snapshot?: FileSnapshot): void {
        const file = this.file(raw);
        const prior = file.snapshot;
        if (prior) { this.remaining += (prior.before?.length ?? 0) + prior.after.length; }
        const continuous = !this.writes.has(file.id) || (!!prior && prior.after === snapshot?.before);
        this.writes.add(file.id);
        const before = prior ? prior.before : snapshot?.before;
        const size = (before?.length ?? 0) + (snapshot?.after.length ?? 0);
        if (!continuous || !snapshot || before === undefined || size > this.remaining) {
            file.snapshot = undefined;
            file.note = continuous ? "未保留完整文本快照" : "两次写入之间的内容无法核对";
        } else {
            this.remaining -= size;
            file.snapshot = { before, after: snapshot.after };
            file.note = before === null ? "本轮新建" : undefined;
        }
    }

    tool(id: string): void { this.tools.add(id); }

    agentRead(id: string, raw: string, first?: number, last?: number): void {
        const prior = this.agentReadCalls.get(id);
        if (!prior && this.agentReadCalls.size >= MAX_READ_DETAILS) { return; }
        this.agentReadCalls.set(id, { path: toDisplayPath(path.resolve(this.cwd, raw), this.roots),
            first: first ?? prior?.first, last: last ?? prior?.last });
    }

    report(raw: string, diff?: ToolDiff): void {
        const file = this.file(raw);
        if (!file.snapshot && !file.note) { file.note = "AGY 报告的改动，仅供审查"; }
        if (!diff || (diff.oldText === undefined && diff.newText === undefined)) { return; }
        const before = diff.oldText ?? "", after = diff.newText ?? "";
        if (file.reported?.some((item) => item.before === before && item.after === after)) { return; }
        if (before.length + after.length > this.remaining) {
            if (!file.snapshot) { file.note = "Diff 超过本轮保留上限，可查看原工具卡片"; }
            return;
        }
        this.remaining -= before.length + after.length;
        (file.reported ??= []).push({ before, after });
    }

    finish(session: string, usage?: TokenUsage): SavedTurn {
        const covered = new Map<string, Range[]>();
        const agentReads = [...this.agentReadCalls.values()].map((read) => ({ ...read, repeated: read.first && read.last
            ? repeatedRanges(covered, fileKey(read.path), read.first, read.last) : [] }));
        return { id: randomUUID(), session, agentReads, promptHash: this.key, answerHash: this.response.digest("hex"), usage,
            toolCalls: this.tools.size, reads: this.reads, readCount: this.readCount, readChars: this.readChars,
            files: [...this.files.values()].filter((file) => !file.snapshot || file.snapshot.before !== file.snapshot.after) };
    }
}

/** Local workspace storage only. Never serializes snapshots into a prompt or a webview update. */
export class TurnJournal {
    private entries: SavedTurn[];
    private readonly sizes = new Map<string, number>();

    constructor(private readonly state: MementoLike, private readonly onError: (err: unknown) => void) {
        this.entries = state.get<SavedTurn[]>(STORE_KEY) ?? [];
    }

    get(session: string, id: string): SavedTurn | undefined {
        return this.entries.find((entry) => entry.session === session && entry.id === id);
    }

    put(turn: SavedTurn): void {
        const index = this.entries.findIndex((entry) => entry.id === turn.id);
        // Updating an undo flag must preserve turn order for replay matching.
        if (index < 0) { this.entries.push(turn); } else { this.entries[index] = turn; }
        this.sizes.set(turn.id, Buffer.byteLength(JSON.stringify(turn)));
        let total = 0;
        this.entries = this.entries.slice(-MAX_TURNS).reverse().filter((entry) => {
            const size = this.sizes.get(entry.id) ?? Buffer.byteLength(JSON.stringify(entry));
            this.sizes.set(entry.id, size);
            total += size;
            return total <= MAX_JOURNAL_BYTES;
        }).reverse();
        this.save();
    }

    delete(session: string): void {
        this.entries = this.entries.filter((entry) => entry.session !== session);
        this.save();
    }

    private save(): void {
        const kept = new Set(this.entries.map((entry) => entry.id));
        for (const id of this.sizes.keys()) { if (!kept.has(id)) { this.sizes.delete(id); } }
        void Promise.resolve(this.state.update(STORE_KEY, this.entries)).catch(this.onError);
    }

    attachReplay(chat: ChatRecord): void {
        const saved = this.entries.filter((entry) => entry.session === chat.acpSessionId);
        if (!saved.length) { return; }
        const groups = new Map<string, StoredMessage[]>();
        let user: StoredMessage | undefined, anchor: StoredMessage | undefined;
        let answer = createHash("sha256");
        const flush = () => {
            if (!user || !anchor) { return; }
            const key = `${promptHash(user.text, user.attachments)}:${answer.digest("hex")}`;
            const targets = groups.get(key) ?? [];
            targets.push(anchor);
            groups.set(key, targets);
        };
        for (const message of chat.messages) {
            if (message.role === "user") {
                flush();
                user = anchor = message;
                answer = createHash("sha256");
            } else if (user && message.role === "assistant") {
                answer.update(message.text);
                anchor = message;
            }
        }
        flush();
        for (const [key, targets] of groups) {
            const turns = saved.filter((entry) => `${entry.promptHash}:${entry.answerHash}` === key);
            if (turns.length === targets.length) {
                targets.forEach((target, i) => { target.turn = turnView(turns[i]); });
            }
        }
    }
}
