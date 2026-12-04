import * as os from "node:os";
import * as vscode from "vscode";
import { DEFAULT_OUTPUT_DETAIL, normalizeOutputDetail } from "./chat/outputDetail";
import type { OutputDetailLevel } from "./chat/types";
import { normalizeProxy, normalizeSocksProxy, resolveProxy, resolveSocksProxy } from "./util";

export { DEFAULT_OUTPUT_DETAIL, normalizeOutputDetail };

export const DEFAULT_FONT_SIZE = 14;
export const MIN_FONT_SIZE = 11;
export const MAX_FONT_SIZE = 22;

export function normalizeFontSize(value: unknown): number {
    const num = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(num)) {
        return DEFAULT_FONT_SIZE;
    }
    return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(num)));
}

export interface AgySettings {
    proxy: string;
    socksProxy: string;
    noProxy: string;
    binaryPath: string;
    sandbox: boolean;
    dangerouslySkipPermissions: boolean;
    extraArgs: string[];
    cursorDataDir: string;
    fontSize: number;
    outputDetail: OutputDetailLevel;
}

export function readSettings(): AgySettings {
    const configuredHttp = normalizeProxy(readString("proxy"));
    const configuredSocks = normalizeSocksProxy(readString("socksProxy"));
    const editor = editorProxy();
    const http = resolveProxy(configuredHttp || editor.proxy, process.env, readString("noProxy").trim() || editor.noProxy || "localhost,127.0.0.1,::1");
    return {
        proxy: http.proxy,
        socksProxy: configuredSocks || resolveSocksProxy("", process.env),
        noProxy: http.noProxy,
        binaryPath: readString("binaryPath").trim(),
        sandbox: readBoolean("sandbox", false),
        dangerouslySkipPermissions: readBoolean("dangerouslySkipPermissions", false),
        extraArgs: readStrings("extraArgs").map((item) => item.trim()).filter(Boolean),
        cursorDataDir: readString("cursorDataDir").trim(),
        fontSize: normalizeFontSize(readConfigured("fontSize", DEFAULT_FONT_SIZE)),
        outputDetail: normalizeOutputDetail(readConfigured("outputDetail", DEFAULT_OUTPUT_DETAIL)),
    };
}

export function agentEnv(settings: AgySettings, apiKey?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (settings.proxy) {
        for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
            env[key] = settings.proxy;
        }
    }
    if (settings.socksProxy) {
        // Go x/net/proxy only reads ALL_PROXY; http:// there falls back to a direct dial.
        env.ALL_PROXY = settings.socksProxy;
        env.all_proxy = settings.socksProxy;
    } else {
        delete env.ALL_PROXY;
        delete env.all_proxy;
    }
    if (settings.proxy || settings.socksProxy) {
        env.NO_PROXY = settings.noProxy;
        env.no_proxy = settings.noProxy;
    }
    if (apiKey) {
        env.GEMINI_API_KEY = apiKey;
    }
    return env;
}

export function workspaceCwd(): string {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir();
}

export function workspacePaths(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
}

function readString(key: string): string {
    const value = readConfigured(key, "");
    return typeof value === "string" ? value : "";
}

function readBoolean(key: string, fallback: boolean): boolean {
    const value = readConfigured(key, fallback);
    return typeof value === "boolean" ? value : fallback;
}

function readStrings(key: string): string[] {
    const value = readConfigured(key, [] as string[]);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function editorProxy(): { proxy: string; noProxy: string } {
    const http = vscode.workspace.getConfiguration("http");
    if (String(http.get("proxySupport", "override")) === "off") {
        return { proxy: "", noProxy: "" };
    }
    const proxy = http.get("proxy", "");
    const noProxy = http.get("noProxy", "");
    return {
        proxy: normalizeProxy(typeof proxy === "string" ? proxy : ""),
        noProxy: typeof noProxy === "string" ? noProxy.trim() : "",
    };
}

function readConfigured<T>(key: string, fallback: T): T {
    const sections = ["magy", "agy"];
    for (const section of sections) {
        const config = vscode.workspace.getConfiguration(section);
        if (isConfigured(config, key)) {
            return config.get(key, fallback);
        }
    }
    return vscode.workspace.getConfiguration("magy").get(key, fallback);
}

function isConfigured(config: vscode.WorkspaceConfiguration, key: string): boolean {
    const inspected = config.inspect(key);
    if (!inspected) {
        return false;
    }
    return inspected.globalValue !== undefined
        || inspected.workspaceValue !== undefined
        || inspected.workspaceFolderValue !== undefined
        || inspected.globalLanguageValue !== undefined
        || inspected.workspaceLanguageValue !== undefined
        || inspected.workspaceFolderLanguageValue !== undefined;
}
