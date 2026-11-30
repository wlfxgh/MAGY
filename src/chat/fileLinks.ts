import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { workspacePaths } from "../settings";

/** Opens an HTTP/file URI or resolves a workspace-relative file link in the editor. */
export async function openChatLink(href: string): Promise<void> {
    if (/^https?:\/\//i.test(href)) {
        await vscode.env.openExternal(vscode.Uri.parse(href));
        return;
    }
    if (/^file:\/\//i.test(href)) {
        try {
            const parsed = vscode.Uri.parse(href);
            const lineMatch = /^L(\d+)(?:-L?\d+)?$/i.exec(parsed.fragment || "");
            const cleanUri = parsed.with({ fragment: "" });
            const doc = await vscode.workspace.openTextDocument(cleanUri);
            const editor = await vscode.window.showTextDocument(doc, { preview: true });
            if (lineMatch) {
                revealEditorLine(editor, Number.parseInt(lineMatch[1], 10));
            }
        } catch {
            // Ignore broken local links
        }
        return;
    }
    if (href.trim()) {
        await openWorkspaceFile(href);
    }
}

/** Opens a local or workspace-relative file path at an optional 1-based line number. */
export async function openWorkspaceFile(rawPath: string, rawLine?: number): Promise<void> {
    const trimmed = rawPath.trim();
    if (!trimmed) {
        return;
    }
    if (/^https?:\/\//i.test(trimmed) || /^file:\/\//i.test(trimmed)) {
        await openChatLink(trimmed);
        return;
    }
    let target = trimmed.replace(/^\/([A-Za-z]:[\\/])/, "$1");
    let lineNum = typeof rawLine === "number" && rawLine > 0 ? Math.floor(rawLine) : undefined;
    const suffixMatch = /^(.*?):(\d+)(?:-\d+)?(?::\d+)?$/.exec(target) || /^(.*?)#L(\d+)(?:-L?\d+)?$/i.exec(target);
    if (suffixMatch && suffixMatch[1] && !/^[A-Za-z]$/.test(suffixMatch[1])) {
        target = suffixMatch[1];
        if (!lineNum) {
            lineNum = Number.parseInt(suffixMatch[2], 10);
        }
    }

    const resolvedUri = await resolveLocalEntryUri(target, false);
    if (!resolvedUri) {
        return;
    }
    try {
        const doc = await vscode.workspace.openTextDocument(resolvedUri);
        const editor = await vscode.window.showTextDocument(doc, { preview: true });
        if (lineNum && lineNum > 0) {
            revealEditorLine(editor, lineNum, doc.lineCount);
        }
    } catch {
        // Ignore unreadable or binary files if openTextDocument rejects
    }
}

/** Reveals a file or directory inside VS Code Explorer. */
export async function revealWorkspacePath(rawPath: string): Promise<void> {
    const trimmed = rawPath.trim().replace(/^\/([A-Za-z]:[\\/])/, "$1");
    if (!trimmed) {
        return;
    }
    const uri = /^file:\/\//i.test(trimmed)
        ? vscode.Uri.parse(trimmed)
        : await resolveLocalEntryUri(trimmed, true);
    if (!uri) {
        return;
    }
    try {
        await vscode.commands.executeCommand("revealInExplorer", uri);
    } catch {
        // Ignore if explorer reveal fails
    }
}

/** Resolves a local filesystem path or workspace glob pattern to a file/directory URI. */
export async function resolveLocalEntryUri(target: string, allowDirectory: boolean): Promise<vscode.Uri | undefined> {
    const candidates: string[] = [];
    const normalized = target.replace(/\\/g, "/").replace(/^\.\//, "");
    if (path.isAbsolute(target)) {
        candidates.push(target);
    }
    for (const root of workspacePaths()) {
        candidates.push(path.resolve(root, target));
        const rootName = path.basename(root);
        if (rootName && normalized.startsWith(`${rootName}/`)) {
            candidates.push(path.resolve(root, normalized.slice(rootName.length + 1)));
        }
    }
    for (const candidate of candidates) {
        try {
            const stat = await fs.stat(candidate);
            if (stat.isFile() || (allowDirectory && stat.isDirectory())) {
                return vscode.Uri.file(candidate);
            }
        } catch {
            // Continue probing next candidate
        }
    }
    if (allowDirectory) {
        return undefined;
    }
    const cleanPattern = normalized.replace(/^\/+/, "");
    if (cleanPattern && !cleanPattern.includes("..")) {
        try {
            const matches = await vscode.workspace.findFiles(cleanPattern, "**/node_modules/**", 1);
            if (matches.length) {
                return matches[0];
            }
            if (!cleanPattern.includes("/")) {
                const deep = await vscode.workspace.findFiles(`**/${cleanPattern}`, "**/node_modules/**", 1);
                if (deep.length) {
                    return deep[0];
                }
            }
        } catch {
            // Ignore invalid glob patterns
        }
    }
    return undefined;
}

function revealEditorLine(editor: vscode.TextEditor, rawLine: number, maxLines?: number): void {
    const bounded = maxLines ? Math.min(Math.max(0, rawLine - 1), Math.max(0, maxLines - 1)) : Math.max(0, rawLine - 1);
    const pos = new vscode.Position(bounded, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
}
