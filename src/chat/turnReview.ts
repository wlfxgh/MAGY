import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import { readSnapshot, restoreSnapshot, sameFile } from "./fileSnapshots";
import type { TurnFile } from "./turnJournal";

const SCHEME = "magy-turn-diff";

/** Read-only documents keep historical comparisons separate from the working tree. */
export class TurnReview implements vscode.Disposable {
    private readonly texts = new Map<string, string>();
    private readonly listeners: vscode.Disposable[] = [];

    constructor(private readonly ask: (message: string, action: string) => Thenable<string | undefined> =
        (message, action) => vscode.window.showWarningMessage(message, { modal: true }, action)) {}

    dispose(): void {
        for (const listener of this.listeners) { listener.dispose(); }
        this.texts.clear();
    }

    private async compare(file: TurnFile, before: string, after: string, label: string): Promise<void> {
        if (!this.listeners.length) {
            this.listeners.push(vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
                provideTextDocumentContent: (uri) => this.texts.get(uri.toString()) ?? "",
            }), vscode.workspace.onDidCloseTextDocument((doc) => this.texts.delete(doc.uri.toString())));
        }
        const id = randomUUID();
        const uri = (side: string) => vscode.Uri.from({ scheme: SCHEME, path: `/${id}/${side}/${path.basename(file.path)}` });
        const left = uri("before"), right = uri("after");
        this.texts.set(left.toString(), before);
        this.texts.set(right.toString(), after);
        try {
            await vscode.commands.executeCommand("vscode.diff", left, right, `${file.label} · ${label}`, { preview: true });
        } catch (error) {
            this.texts.delete(left.toString());
            this.texts.delete(right.toString());
            throw error;
        }
    }

    async show(file: TurnFile): Promise<void> {
        if (file.snapshot) {
            await this.compare(file, file.snapshot.before ?? "", file.snapshot.after, "回合前 ↔ 回合后");
        } else if (file.reported?.length) {
            const join = (side: "before" | "after") => file.reported!.map((hunk) => hunk[side]).join("\n\n⋯\n\n");
            await this.compare(file, join("before"), join("after"), "AGY 报告的 Diff 片段");
        }
    }

    async undo(file: TurnFile, roots: () => string[], available: () => boolean): Promise<boolean> {
        const snapshot = file.snapshot;
        if (!snapshot || file.undone || !available()) { return false; }
        const dirtyDoc = () => vscode.workspace.textDocuments.find((doc) => doc.isDirty && doc.uri.scheme === "file"
            && sameFile(doc.uri.fsPath, file.path));
        const conflict = async () => {
            const choice = await this.ask(`「${file.label}」有后续修改、未保存内容或路径已变化。已保留当前文件。`, "比较当前内容");
            if (choice === "比较当前内容" && available()) {
                const current = dirtyDoc()?.getText() ?? readSnapshot(file.path, roots());
                if (current !== undefined) {
                    await this.compare(file, snapshot.after, current ?? "", current === null ? "回合后 ↔ 当前（文件已移除）" : "回合后 ↔ 当前编辑内容");
                } else {
                    void vscode.window.showInformationMessage("当前路径没有可安全比较的文本，可在编辑器中手动核对。");
                }
            }
        };
        if (dirtyDoc() || readSnapshot(file.path, roots()) !== snapshot.after) {
            await conflict();
            return false;
        }
        const question = snapshot.before === null ? `删除本轮新建的「${file.label}」？` : `将「${file.label}」还原到本轮首次写入前？`;
        const choice = await this.ask(question, "撤销此文件");
        if (choice !== "撤销此文件" || !available() || file.undone) { return false; }
        if (!restoreSnapshot(file.path, snapshot, roots(), () => !!dirtyDoc())) {
            await conflict();
            return false;
        }
        file.undone = true;
        return true;
    }
}
