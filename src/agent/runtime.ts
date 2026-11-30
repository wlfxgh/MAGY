import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { errorMessage } from "../util";

export interface RuntimeInfo {
    binary: string;
    version: string;
    source: "custom" | "system";
}

export interface EnsureOptions {
    binaryPath?: string;
    signal?: AbortSignal;
}

export interface RuntimeProbeEnv {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    probeVersion?: boolean;
}

export function createAbortError(message = "操作已取消"): Error {
    const error = new Error(message);
    error.name = "AbortError";
    return error;
}

export function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
}

/** Compares two dot-separated version strings (`v1.5.18` vs `1.5.17`). Returns >0 if `a > b`. */
export function compareVersions(a: string, b: string): number {
    const clean = (v: string): number[] | undefined => {
        const normalized = String(v || "").trim().replace(/^v/i, "").split(/[-+]/)[0];
        if (!normalized || !/^\d+(?:\.\d+)*$/.test(normalized)) {
            return undefined;
        }
        return normalized.split(".").map((part) => Number.parseInt(part, 10));
    };
    const left = clean(a);
    const right = clean(b);
    if (!left && !right) {
        return 0;
    }
    if (!left) {
        return -1;
    }
    if (!right) {
        return 1;
    }
    const len = Math.max(left.length, right.length);
    for (let i = 0; i < len; i += 1) {
        const x = left[i] ?? 0;
        const y = right[i] ?? 0;
        if (x !== y) {
            return x > y ? 1 : -1;
        }
    }
    return 0;
}

/** Resolves the Antigravity CLI (`agy`) from custom `binaryPath` or the system environment. */
export class AgyRuntime {
    private tail: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly log: (line: string) => void,
        private readonly probe: RuntimeProbeEnv = {},
    ) {}

    ensure(options: EnsureOptions = {}): Promise<RuntimeInfo> {
        const run = this.tail.then(() => this.ensureInner(options));
        this.tail = run.then(() => undefined, () => undefined);
        return run;
    }

    async inspectInstalled(binaryPath?: string): Promise<RuntimeInfo | undefined> {
        const trimmed = String(binaryPath || "").trim();
        if (trimmed) {
            const resolved = await this.resolveExplicitBinary(trimmed);
            if (!resolved) {
                return undefined;
            }
            const version = await this.readVersion(resolved);
            return { binary: resolved, version: version || "自定义", source: "custom" };
        }
        const systemBinary = await this.findSystemBinary();
        if (!systemBinary) {
            return undefined;
        }
        const version = await this.readVersion(systemBinary);
        return { binary: systemBinary, version: version || "系统", source: "system" };
    }

    private async ensureInner(options: EnsureOptions): Promise<RuntimeInfo> {
        if (options.signal?.aborted) {
            throw createAbortError();
        }
        const trimmed = String(options.binaryPath || "").trim();
        const info = await this.inspectInstalled(trimmed || undefined);
        if (options.signal?.aborted) {
            throw createAbortError();
        }
        if (!info) {
            if (trimmed) {
                throw new Error(`未找到指定的 Antigravity CLI 可执行文件：${trimmed}`);
            }
            throw new Error("未在系统 PATH 或常见安装目录中找到 Antigravity CLI (agy)，请先安装系统 agy 或在设置中指定 magy.binaryPath");
        }
        const tag = info.source === "custom" ? "自定义" : "系统";
        const ver = info.version !== "自定义" && info.version !== "系统" ? ` (${info.version})` : "";
        this.log(`使用${tag} Antigravity CLI${ver}：${info.binary}`);
        return info;
    }

    private async resolveExplicitBinary(target: string): Promise<string | undefined> {
        const expanded = expandHome(target, this.probe.homeDir || os.homedir());
        if (expanded.includes("/") || expanded.includes("\\") || path.isAbsolute(expanded)) {
            return (await isExecutableFile(expanded, this.platform())) ? path.resolve(expanded) : undefined;
        }
        return this.findInPath(expanded);
    }

    private async findSystemBinary(): Promise<string | undefined> {
        for (const candidate of systemInstallCandidates(this.platform(), this.env(), this.probe.homeDir || os.homedir())) {
            if (await isExecutableFile(candidate, this.platform())) {
                return path.resolve(candidate);
            }
        }
        return this.findInPath("agy");
    }

    private async findInPath(commandName: string): Promise<string | undefined> {
        const platform = this.platform();
        const env = this.env();
        const rawPath = env.PATH || env.Path || env.path || "";
        if (!rawPath) {
            return undefined;
        }
        const dirs = rawPath
            .split(platform === "win32" ? ";" : ":")
            .map((item) => item.trim().replace(/^"(.*)"$/, "$1"))
            .filter(Boolean);
        const names = candidateExecutableNames(commandName, platform, env);
        for (const dir of dirs) {
            for (const name of names) {
                const full = path.join(dir, name);
                if (await isExecutableFile(full, platform)) {
                    return path.resolve(full);
                }
            }
        }
        return undefined;
    }

    private async readVersion(binary: string): Promise<string> {
        if (this.probe.probeVersion === false) {
            return "";
        }
        try {
            const raw = await runVersionCommand(binary, this.platform(), this.env());
            const line = raw.split(/\r?\n/).map((item) => item.trim()).find(Boolean) || "";
            const match = /v?\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/.exec(line);
            return match ? match[0].replace(/^v/i, "") : "";
        } catch (error) {
            this.log(`读取 agy 版本失败：${errorMessage(error)}`);
            return "";
        }
    }

    private platform(): NodeJS.Platform {
        return this.probe.platform ?? process.platform;
    }

    private env(): NodeJS.ProcessEnv {
        return this.probe.env ?? process.env;
    }
}

function candidateExecutableNames(commandName: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
    if (platform !== "win32") {
        return [commandName];
    }
    if (/\.(exe|cmd|bat|com)$/i.test(commandName)) {
        return [commandName];
    }
    const rawExt: string[] = (env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((ext) => ext.trim().toLowerCase())
        .filter((ext) => ext === ".exe" || ext === ".cmd" || ext === ".bat" || ext === ".com");
    const preferred: string[] = [".exe", ".com", ".cmd", ".bat"];
    const ordered = Array.from(new Set([...preferred.filter((ext) => !rawExt.length || rawExt.includes(ext)), ...rawExt]));
    return ordered.map((ext) => `${commandName}${ext}`);
}

function systemInstallCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, homeDir: string): string[] {
    if (platform === "win32") {
        const localAppData = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
        return [
            path.join(localAppData, "agy", "bin", "agy.exe"),
            path.join(localAppData, "Programs", "agy", "agy.exe"),
            path.join(homeDir, ".local", "bin", "agy.exe"),
            path.join(homeDir, ".gemini", "antigravity-cli", "bin", "agy.exe"),
        ];
    }
    const base = [
        path.join(homeDir, ".local", "bin", "agy"),
        path.join(homeDir, "bin", "agy"),
        "/usr/local/bin/agy",
        "/usr/bin/agy",
    ];
    if (platform === "darwin") {
        return ["/opt/homebrew/bin/agy", ...base];
    }
    return base;
}

function expandHome(target: string, homeDir: string): string {
    if (target === "~") {
        return homeDir;
    }
    if (target.startsWith("~/") || target.startsWith("~\\")) {
        return path.join(homeDir, target.slice(2));
    }
    return target;
}

async function isExecutableFile(file: string, platform: NodeJS.Platform): Promise<boolean> {
    try {
        const stat = await fs.stat(file);
        if (!stat.isFile()) {
            return false;
        }
        if (platform !== "win32") {
            const mode = stat.mode & 0o111;
            if (mode === 0) {
                return false;
            }
        }
        return true;
    } catch {
        return false;
    }
}

function runVersionCommand(binary: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Promise<string> {
    return new Promise((resolve, reject) => {
        const isWinScript = platform === "win32" && /\.(cmd|bat)$/i.test(binary);
        const child = spawn(binary, ["--version"], {
            env,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            detached: false,
            shell: isWinScript,
        });
        let stdout = "";
        let stderr = "";
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            child.kill();
            reject(new Error("读取版本超时"));
        }, 4000);
        child.stdout?.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
        });
        child.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
        });
        child.on("error", (error) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
        child.on("close", (code) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            if (code === 0) {
                resolve(stdout);
            } else {
                reject(new Error(stderr.trim() || `退出码 ${code ?? "未知"}`));
            }
        });
    });
}
