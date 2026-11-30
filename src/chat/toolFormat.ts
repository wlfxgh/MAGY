import * as path from "node:path";
import { contentText } from "../acp/content";
import { asRecord, clip, countDiffLines } from "../util";
import type { StoredMessage, ToolDiff } from "./types";

/** Builds readable body text and exit code for an ACP tool update. */
export function toolBody(
    update: Record<string, unknown>,
    diffs: ToolDiff[] | undefined,
    workspaceRoots: readonly string[],
): { text: string; hasBody: boolean; exitCode?: number } {
    const parts: string[] = [];
    let exitCode: number | undefined;
    const content = contentTextWithoutDiff(update.content).trim();
    if (content) {
        parts.push(content);
    }
    if (!content && !diffs?.length && Array.isArray(update.locations)) {
        const paths = update.locations
            .map((item) => asRecord(item).path)
            .filter((item): item is string => typeof item === "string");
        if (paths.length) {
            parts.push(paths.map((item) => toDisplayPath(item, workspaceRoots)).join("\n"));
        }
    }
    if (!content && !diffs?.length && update.rawInput) {
        const cmdLine = extractCommandInput(update.rawInput);
        if (cmdLine) {
            parts.push(`$ ${cmdLine}`);
        } else {
            parts.push(clip(JSON.stringify(update.rawInput, null, 2), 1500));
        }
    }
    if (update.rawOutput !== undefined) {
        const extracted = unwrapRawOutput(update.rawOutput);
        if (extracted.exitCode !== undefined) {
            exitCode = extracted.exitCode;
        }
        if (extracted.text) {
            const joined = parts.join("\n");
            if (!joined.includes(extracted.text)) {
                parts.push(clip(extracted.text, 4000));
            }
        }
    }
    return { text: parts.join("\n"), hasBody: parts.length > 0 || Boolean(diffs?.length), exitCode };
}

/** Extracts a command line string from tool input payloads. */
export function extractCommandInput(rawInput: unknown): string {
    const input = asRecord(rawInput);
    for (const key of ["CommandLine", "commandLine", "command", "cmd", "script"]) {
        const value = input[key];
        if (typeof value === "string" && value.trim()) {
            return value.trim();
        }
    }
    return "";
}

/** Unwraps structured or serialized raw tool outputs into plain text and exit code. */
export function unwrapRawOutput(rawOutput: unknown): { text: string; exitCode?: number } {
    if (rawOutput === undefined || rawOutput === null) {
        return { text: "" };
    }
    let obj: Record<string, unknown> | undefined;
    if (typeof rawOutput === "string") {
        const trimmed = rawOutput.trim();
        if (!trimmed || trimmed === "undefined") {
            return { text: "" };
        }
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    obj = parsed as Record<string, unknown>;
                }
            } catch {
                // Keep raw string
            }
        }
        if (!obj) {
            return { text: rawOutput.replace(/\r\n/g, "\n").trimEnd() };
        }
    } else if (typeof rawOutput === "object" && !Array.isArray(rawOutput)) {
        obj = rawOutput as Record<string, unknown>;
    }
    if (obj) {
        const exitRaw = obj.exitCode ?? obj.exit_code ?? obj.code;
        const exitCode = typeof exitRaw === "number" && Number.isFinite(exitRaw) ? exitRaw : undefined;
        const chunks: string[] = [];
        for (const key of ["stdout", "output", "content", "text", "result"]) {
            const val = obj[key];
            if (typeof val === "string" && val.trim()) {
                chunks.push(val.replace(/\r\n/g, "\n").trimEnd());
            }
        }
        if (typeof obj.stderr === "string" && obj.stderr.trim()) {
            chunks.push(obj.stderr.replace(/\r\n/g, "\n").trimEnd());
        }
        if (chunks.length) {
            return { text: chunks.join("\n"), exitCode };
        }
        if (Object.keys(obj).every((k) => k === "exitCode" || k === "exit_code" || k === "code")) {
            return { text: "", exitCode };
        }
    }
    const serialized = JSON.stringify(rawOutput, null, 2);
    return { text: serialized && serialized !== "undefined" ? serialized : "" };
}

/** Joins tool content blocks excluding embedded diff items. */
export function contentTextWithoutDiff(content: unknown): string {
    if (Array.isArray(content)) {
        return content.filter((item) => asRecord(item).type !== "diff").map((item) => contentText(item)).join("");
    }
    if (asRecord(content).type === "diff") {
        return "";
    }
    return contentText(content);
}

/** Formats an absolute path relative to known workspace roots when possible. */
export function toDisplayPath(raw: string, workspaceRoots: readonly string[]): string {
    const cleaned = raw.replace(/^\/([A-Za-z]:[\\/])/, "$1");
    for (const root of workspaceRoots) {
        const rel = path.relative(path.resolve(root), path.resolve(cleaned));
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
            return rel.replace(/\\/g, "/");
        }
    }
    return cleaned.replace(/\\/g, "/");
}

/** Infers normalized UI tool kind (`edit`, `read`, `search`, `execute`, `tool`). */
export function inferToolKind(
    update: Record<string, unknown>,
    existingKind: string | undefined,
    rawTitle: string | undefined,
    diffs: ToolDiff[] | undefined,
    text: string,
): string {
    if (typeof update.kind === "string" && update.kind && update.kind !== "other") {
        return update.kind;
    }
    if (diffs?.length) {
        return "edit";
    }
    if (existingKind && existingKind !== "other") {
        return existingKind;
    }
    const title = rawTitle || "";
    if (/^File\s+/i.test(title) || /^Read\b/i.test(title)) {
        return "read";
    }
    if (/^(Glob|Grep|Find|Search)\b/i.test(title)) {
        return "search";
    }
    if (/^(Shell|Bash|PowerShell|Command|Run\s+command)\b/i.test(title) || /^Created At:/m.test(text) || /^Command exited/m.test(text)) {
        return "execute";
    }
    if (typeof update.kind === "string" && update.kind) {
        return update.kind;
    }
    return "tool";
}

/** Formats tool title, subtitle detail, link metadata, and cleaned body text. */
export function formatToolSummary(
    kind: string,
    rawTitle: string,
    rawInput: unknown,
    diffs: ToolDiff[] | undefined,
    bodyText: string,
    workspaceRoots: readonly string[],
    existing?: StoredMessage,
    rawExitCode?: number,
): { title: string; detail?: string; text: string; filePath?: string; line?: number } {
    const input = asRecord(rawInput);
    if (kind === "edit" && diffs?.length) {
        const first = diffs[0];
        const name = path.basename(first.path) || first.path;
        const extra = diffs.length > 1 ? ` 等 ${diffs.length} 个文件` : "";
        let add = 0;
        let del = 0;
        for (const d of diffs) {
            const counts = countDiffLines(d.oldText, d.newText);
            add += counts.add;
            del += counts.del;
        }
        const stat = (add || del) ? `+${add} -${del}` : undefined;
        const displayFirst = toDisplayPath(first.path, workspaceRoots);
        return {
            title: `编辑 ${name}${extra}`,
            detail: stat || displayFirst,
            text: bodyText,
            filePath: displayFirst,
        };
    }

    if (kind === "read") {
        const fileMatch = /^File\s+(.+)$/i.exec(rawTitle);
        const pathCandidate = fileMatch?.[1] || (typeof input.Path === "string" ? input.Path : "") || (typeof input.path === "string" ? input.path : "");
        if (pathCandidate) {
            const rel = toDisplayPath(pathCandidate, workspaceRoots);
            const name = path.basename(rel) || rel;
            const startLine = Number(input.StartLine ?? input.startLine ?? input.line ?? 0);
            const endLine = Number(input.EndLine ?? input.endLine ?? 0);
            const range = startLine && endLine ? `:${startLine}-${endLine}` : startLine ? `:${startLine}` : "";
            const stripped = stripRedundantPathJson(bodyText, pathCandidate);
            return {
                title: `读取 ${name}${range}`,
                detail: rel !== name ? rel : (existing?.detail || undefined),
                text: stripped,
                filePath: rel,
                line: startLine > 0 ? startLine : undefined,
            };
        }
    }

    if (kind === "execute") {
        const cleanedRawTitle = rawTitle.replace(/^Run\s+command\s+/i, "").trim();
        const inputCmd = extractCommandInput(rawInput);
        const cmd = inputCmd || (cleanedRawTitle && !/^运行命令|^执行命令/.test(cleanedRawTitle)
            ? cleanedRawTitle
            : (existing?.title && !/^运行命令|^执行命令/.test(existing.title) ? existing.title : ""));
        const parsed = parseCommandOutput(bodyText);
        const exitCode = parsed.exitCode ?? rawExitCode;
        const compactCmd = cmd.replace(/\s+/g, " ").trim();
        const detailParts: string[] = [];
        if (exitCode !== undefined) {
            detailParts.push(`退出 ${exitCode}`);
        }
        if (parsed.durationSec !== undefined) {
            detailParts.push(`${parsed.durationSec}s`);
        }
        let cleanBody = bodyText;
        if (parsed.output !== undefined) {
            cleanBody = cmd ? `$ ${cmd}\n\n${parsed.output}` : parsed.output;
        } else if (cmd && bodyText && !bodyText.startsWith("$ ")) {
            cleanBody = `$ ${cmd}\n\n${bodyText}`;
        } else if (cmd && !bodyText) {
            cleanBody = `$ ${cmd}`;
        }
        return {
            title: compactCmd || "运行命令",
            detail: detailParts.length ? detailParts.join(" · ") : undefined,
            text: cleanBody,
        };
    }

    return {
        title: /^ask_question$/i.test(rawTitle) ? "交互式问答" : rawTitle,
        detail: existing?.detail,
        text: bodyText,
    };
}

/** Strips redundant JSON argument echoes from read-file tool cards. */
export function stripRedundantPathJson(text: string, pathCandidate: string): string {
    const trimmed = text.trim();
    if (!trimmed) {
        return "";
    }
    const lines = trimmed.split(/\r?\n/);
    const first = lines[0]?.trim() || "";
    const rest = lines.slice(1).join("\n").trim();
    const jsonCandidate = first === pathCandidate || first.startsWith("/") ? rest : trimmed;
    if (jsonCandidate.startsWith("{") && jsonCandidate.endsWith("}")) {
        try {
            const parsed = asRecord(JSON.parse(jsonCandidate));
            const keys = Object.keys(parsed);
            if (keys.length && keys.every((k) => k === "Path" || k === "StartLine" || k === "EndLine" || k === "path" || k === "line" || k === "limit")) {
                return "";
            }
        } catch {
            // Keep original text if not simple metadata JSON
        }
    }
    return text;
}

/** Parses exit code, duration, and output body from CLI shell output envelopes. */
export function parseCommandOutput(text: string): { exitCode?: number; durationSec?: string; output?: string } {
    if (!text) {
        return {};
    }
    const createdMatch = /^Created At:\s*(.+)$/m.exec(text);
    const completedMatch = /^Completed At:\s*(.+)$/m.exec(text);
    const exitMatch = /^Command exited with code (-?\d+)\.?$/m.exec(text);
    const outMarker = /\r?\nCommand output:\r?\n([\s\S]*)$/.exec(text);
    if (!createdMatch && !completedMatch && !exitMatch && !outMarker) {
        return {};
    }
    let durationSec: string | undefined;
    if (createdMatch && completedMatch) {
        const start = Date.parse(createdMatch[1].trim());
        const end = Date.parse(completedMatch[1].trim());
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
            const sec = (end - start) / 1000;
            durationSec = sec < 10 ? sec.toFixed(1) : String(Math.round(sec));
        }
    }
    const exitCode = exitMatch ? Number.parseInt(exitMatch[1], 10) : undefined;
    const output = outMarker ? outMarker[1].replace(/^\r?\n+/, "").trimEnd() : "";
    return { exitCode, durationSec, output };
}
