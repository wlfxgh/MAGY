import { ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { MAX_SNAPSHOT_BYTES, readSnapshot, type FileSnapshot } from "../chat/fileSnapshots";
import { asRecord } from "../util";

export const DEFAULT_READ_LINE_LIMIT = 600;
export const MAX_READ_LINE_LIMIT = 800;
export const MAX_READ_CHARS = 48_000;
export const DEFAULT_TERMINAL_OUTPUT_BYTES = 48 * 1024;
export const MAX_TERMINAL_OUTPUT_BYTES = 256 * 1024;

interface ManagedTerminal {
    proc: ChildProcess;
    output: string;
    truncated: boolean;
    limit: number;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    done: Promise<void>;
}

export interface ToolObserver {
    read(file: string, first: number, last: number, chars: number, partial: boolean): void;
    write(file: string, snapshot?: FileSnapshot): void;
}

/** Slices text by 1-based line and char bounds so a single ACP file read cannot flood context. */
export function readTextFileSlice(
    rawText: string,
    lineParam?: unknown,
    limitParam?: unknown,
    report?: (first: number, last: number, chars: number, partial: boolean) => void,
): { content: string; truncated: boolean } {
    const hasLine = lineParam !== undefined && lineParam !== null;
    const hasLimit = limitParam !== undefined && limitParam !== null;
    const lines = rawText.split(/\r?\n/);
    const totalLines = lines.length;
    const start = hasLine ? Math.max(Math.floor(Number(lineParam) || 1) - 1, 0) : 0;
    if (start >= totalLines) {
        report?.(start + 1, start, 0, false);
        return { content: "", truncated: false };
    }

    const requestedLimit = hasLimit ? Math.max(Math.floor(Number(limitParam) || 0), 0) : DEFAULT_READ_LINE_LIMIT;
    if (hasLimit && requestedLimit === 0) {
        report?.(start + 1, start, 0, false);
        return { content: "", truncated: false };
    }
    const effectiveLimit = Math.min(requestedLimit, MAX_READ_LINE_LIMIT);
    const window = lines.slice(start, start + effectiveLimit);
    const returned: string[] = [];
    let length = 0;
    let partialLine = false;
    for (const line of window) {
        const nextLength = length + (returned.length ? 1 : 0) + line.length;
        if (nextLength > MAX_READ_CHARS) {
            if (!returned.length) {
                returned.push(line.slice(0, MAX_READ_CHARS));
                partialLine = true;
            }
            break;
        }
        returned.push(line);
        length = nextLength;
    }
    const body = returned.join("\n");
    const endLine = start + returned.length;
    if (!partialLine && endLine === totalLines) {
        report?.(start + 1, endLine, body.length, false);
        return { content: body, truncated: false };
    }
    const reason = partialLine || returned.length < window.length ? "单次读取字符上限" : "单次读取行数上限";
    const details = [`当前返回第 ${start + 1}–${endLine} 行（共 ${totalLines} 行）`];
    if (partialLine) {
        details.push(`第 ${endLine} 行仅返回前 ${MAX_READ_CHARS} 个字符。此工具按行取页，读取该行其余内容请按字符范围提取`);
    }
    if (endLine < totalLines) {
        details.push(`读取后续行请传入 line: ${endLine + 1}, limit: ${DEFAULT_READ_LINE_LIMIT}`);
    }
    const content = `${body}\n\n[... 已按${reason}截断，${details.join("。")}]`;
    report?.(start + 1, endLine, content.length, partialLine);
    return { content, truncated: true };
}

/** Normalizes terminal output byte limit to a bounded default that protects model context. */
export function resolveTerminalOutputLimit(rawLimit?: unknown): number {
    if (rawLimit === undefined || rawLimit === null) {
        return DEFAULT_TERMINAL_OUTPUT_BYTES;
    }
    const parsed = Number(rawLimit);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return DEFAULT_TERMINAL_OUTPUT_BYTES;
    }
    return Math.min(MAX_TERMINAL_OUTPUT_BYTES, Math.max(Math.floor(parsed), 1024));
}

export class ClientTools {
    private readonly terminals = new Map<string, ManagedTerminal>();

    constructor(
        private readonly roots: () => string[],
        private readonly isWorkspaceTrusted: () => boolean = () => true,
    ) {}

    async handle(method: string, params: unknown, observer?: ToolObserver): Promise<unknown> {
        const record = asRecord(params);
        switch (method) {
            case "fs/read_text_file":
                return this.readFile(record, observer);
            case "fs/write_text_file":
                return this.writeFile(record, observer);
            case "terminal/create":
                return this.createTerminal(record);
            case "terminal/output":
                return this.terminalOutput(record);
            case "terminal/wait_for_exit":
                return this.waitForExit(record);
            case "terminal/kill":
                return this.killTerminal(record, false);
            case "terminal/release":
                return this.killTerminal(record, true);
            default:
                throw new Error(`未实现的客户端方法 ${method}`);
        }
    }

    dispose(): void {
        for (const terminal of this.terminals.values()) {
            killProcessTree(terminal.proc);
        }
        this.terminals.clear();
    }

    private async readFile(params: Record<string, unknown>, observer?: ToolObserver): Promise<{ content: string }> {
        const filePath = path.resolve(requiredPath(params.path));
        const raw = await fs.readFile(filePath);
        const sliced = readTextFileSlice(raw.toString("utf8"), params.line, params.limit,
            observer && ((first, last, chars, partial) => observer.read(filePath, first, last, chars, partial)));
        return { content: sliced.content };
    }

    private async writeFile(params: Record<string, unknown>, observer?: ToolObserver): Promise<Record<string, never>> {
        this.assertTrusted();
        const filePath = path.resolve(requiredPath(params.path));
        this.assertAllowed(filePath);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        const after = String(params.content ?? "");
        const before = observer && Buffer.byteLength(after) <= MAX_SNAPSHOT_BYTES && !after.includes("\0")
            ? readSnapshot(filePath, this.roots()) : undefined;
        await fs.writeFile(filePath, after, "utf8");
        observer?.write(filePath, before === undefined ? undefined : { before, after });
        return {};
    }

    private createTerminal(params: Record<string, unknown>): { terminalId: string } {
        this.assertTrusted();
        const command = String(params.command ?? "");
        if (!command) {
            throw new Error("缺少要执行的命令");
        }
        const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : this.roots()[0];
        if (!cwd) {
            throw new Error("没有可执行命令的工作目录");
        }
        this.assertAllowed(cwd);
        const args = Array.isArray(params.args) ? params.args.map((item) => String(item)) : [];
        const env = { ...process.env };
        if (Array.isArray(params.env)) {
            for (const item of params.env) {
                const record = asRecord(item);
                if (typeof record.name === "string") {
                    env[record.name] = String(record.value ?? "");
                }
            }
        }
        const proc = spawn(command, args, {
            cwd,
            env,
            shell: false,
            windowsHide: true,
            detached: false,
            stdio: ["ignore", "pipe", "pipe"],
        });
        const terminal: ManagedTerminal = {
            proc,
            output: "",
            truncated: false,
            limit: resolveTerminalOutputLimit(params.outputByteLimit),
            exitCode: null,
            signal: null,
            done: Promise.resolve(),
        };
        terminal.done = new Promise((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled) {
                    return;
                }
                settled = true;
                resolve();
            };
            const append = (chunk: Buffer) => this.appendOutput(terminal, chunk.toString("utf8"));
            proc.stdout?.on("data", append);
            proc.stderr?.on("data", append);
            proc.on("error", (error) => {
                this.appendOutput(terminal, `${error.message}\n`);
                if (terminal.exitCode === null) {
                    terminal.exitCode = -1;
                }
                finish();
            });
            proc.on("exit", (code, signal) => {
                terminal.exitCode = code;
                terminal.signal = signal;
                finish();
            });
        });
        const terminalId = randomUUID();
        this.terminals.set(terminalId, terminal);
        return { terminalId };
    }

    private terminalOutput(params: Record<string, unknown>): { output: string; truncated: boolean; exitStatus: { exitCode: number | null; signal: string | null } | null } {
        const terminal = this.requireTerminal(params.terminalId);
        return {
            output: terminal.output,
            truncated: terminal.truncated,
            exitStatus: terminal.exitCode === null && terminal.signal === null && terminal.proc.exitCode === null
                ? null
                : { exitCode: terminal.exitCode, signal: terminal.signal },
        };
    }

    private async waitForExit(params: Record<string, unknown>): Promise<{ exitCode: number | null; signal: string | null }> {
        const terminal = this.requireTerminal(params.terminalId);
        await terminal.done;
        return { exitCode: terminal.exitCode, signal: terminal.signal };
    }

    private async killTerminal(params: Record<string, unknown>, release: boolean): Promise<Record<string, never>> {
        const id = String(params.terminalId ?? "");
        const terminal = this.requireTerminal(id);
        if (terminal.proc.exitCode === null) {
            killProcessTree(terminal.proc);
        }
        if (release) {
            await terminal.done.catch(() => undefined);
            this.terminals.delete(id);
        }
        return {};
    }

    private appendOutput(terminal: ManagedTerminal, chunk: string): void {
        terminal.output += chunk;
        const bytes = Buffer.byteLength(terminal.output);
        if (bytes <= terminal.limit) {
            return;
        }
        const buf = Buffer.from(terminal.output);
        let start = buf.length - terminal.limit;
        while (start < buf.length && (buf[start] & 0b11000000) === 0b10000000) {
            start += 1;
        }
        terminal.output = buf.subarray(start).toString("utf8");
        terminal.truncated = true;
    }

    private requireTerminal(id: unknown): ManagedTerminal {
        const terminal = this.terminals.get(String(id ?? ""));
        if (!terminal) {
            throw new Error("终端不存在或已释放");
        }
        return terminal;
    }

    private assertTrusted(): void {
        if (!this.isWorkspaceTrusted()) {
            throw new Error("工作区未受信任，已拒绝执行");
        }
    }

    private assertAllowed(target: string): void {
        const roots = this.roots();
        const full = path.resolve(target);
        const allowed = roots.some((root) => {
            const base = path.resolve(root);
            const relative = path.relative(base, full);
            return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
        });
        if (!allowed) {
            throw new Error("路径超出当前工作区");
        }
    }
}

function requiredPath(value: unknown): string {
    const filePath = String(value ?? "");
    if (!filePath) {
        throw new Error("缺少文件路径");
    }
    return filePath;
}

function killProcessTree(proc: ChildProcess): void {
    const pid = proc.pid;
    if (process.platform === "win32" && pid) {
        spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", detached: false });
        return;
    }
    proc.kill();
}
