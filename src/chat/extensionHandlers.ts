import * as path from "node:path";
import * as vscode from "vscode";
import {
    deleteMcpServer,
    deleteSkill,
    ensureConfigFile,
    loadExtensionsState,
    readSkillDetail,
    resolveExtensionLocations,
    saveMcpServer,
    saveSkill,
    toggleMcpServer,
    toggleSkill,
} from "../agent/extensions";
import { workspacePaths } from "../settings";
import { errorMessage } from "../util";
import type { ExtensionScope, ExtensionsStateView, HostMessage, McpServerInput, SkillInput } from "./types";

/** Coordinates MCP Server and Skill state loading, CRUD RPCs, and config file opening. */
export class ExtensionBridge {
    private state: ExtensionsStateView;
    private refreshPromise: Promise<void> | undefined;

    constructor(
        private readonly isDisposed: () => boolean,
        private readonly post: (message: HostMessage) => void,
        private readonly pushStatus: () => void,
        private readonly onExtensionChanged: (reason: string) => void,
    ) {
        const loc = resolveExtensionLocations({ workspaceRoots: workspacePaths() });
        this.state = {
            loading: false,
            hasWorkspace: Boolean(loc.primaryWorkspace),
            globalMcpPath: loc.globalMcpPath,
            workspaceMcpPath: loc.workspaceMcpPath,
            globalSkillsDir: loc.globalSkillsDir,
            workspaceSkillsDir: loc.workspaceSkillsDir,
            mcpServers: [],
            skills: [],
        };
    }

    currentState(): ExtensionsStateView {
        return this.state;
    }

    async refresh(): Promise<void> {
        if (this.refreshPromise) {
            return this.refreshPromise;
        }
        const run = (async () => {
            this.state = { ...this.state, loading: true, error: undefined };
            try {
                const next = await loadExtensionsState({ workspaceRoots: workspacePaths() });
                if (!this.isDisposed()) {
                    this.state = next;
                    this.pushStatus();
                }
            } catch (error) {
                if (!this.isDisposed()) {
                    this.state = { ...this.state, loading: false, error: errorMessage(error) };
                    this.pushStatus();
                }
            }
        })().finally(() => {
            this.refreshPromise = undefined;
        });
        this.refreshPromise = run;
        return run;
    }

    async saveMcp(input: McpServerInput): Promise<void> {
        await this.runExtensionAction("mcp", `已保存 MCP「${String(input.name || "").trim()}」`, "MCP 配置已更新", async () => {
            await saveMcpServer(input, { workspaceRoots: workspacePaths() });
        });
    }

    async toggleMcp(scope: ExtensionScope, name: string, enabled: boolean): Promise<void> {
        await this.runExtensionAction("mcp", enabled ? `已启用 ${name}` : `已禁用 ${name}`, "MCP 状态已更新", async () => {
            await toggleMcpServer(scope, name, enabled, { workspaceRoots: workspacePaths() });
        });
    }

    async deleteMcp(scope: ExtensionScope, name: string): Promise<void> {
        await this.runExtensionAction("mcp", `已删除 MCP「${name}」`, "MCP 配置已更新", async () => {
            await deleteMcpServer(scope, name, { workspaceRoots: workspacePaths() });
        });
    }

    async openMcpConfig(scope: ExtensionScope): Promise<void> {
        const loc = resolveExtensionLocations({ workspaceRoots: workspacePaths() });
        const target = scope === "workspace" ? loc.workspaceMcpPath : loc.globalMcpPath;
        if (!target) {
            void vscode.window.showInformationMessage("当前未打开工作区，无法打开工作区级 mcp_config.json");
            return;
        }
        await ensureConfigFile(target, '{\n  "mcpServers": {}\n}\n');
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
        await vscode.window.showTextDocument(doc, { preview: false });
    }

    async saveSkill(input: SkillInput): Promise<void> {
        try {
            const saved = await saveSkill(input, { workspaceRoots: workspacePaths() });
            await this.refresh();
            this.post({ type: "extensionActionResult", ok: true, kind: "skill", message: `已保存 Skill「${saved.name}」` });
            this.onExtensionChanged("Skill 已更新");
        } catch (error) {
            this.post({ type: "extensionActionResult", ok: false, kind: "skill", message: errorMessage(error) });
        }
    }

    async loadSkillDetail(id: string): Promise<void> {
        try {
            const detail = await readSkillDetail(id, { workspaceRoots: workspacePaths() });
            this.post({ type: "skillDetail", ...detail });
        } catch (error) {
            this.post({ type: "extensionActionResult", ok: false, kind: "skill", message: errorMessage(error) });
        }
    }

    async toggleSkill(id: string, enabled: boolean): Promise<void> {
        await this.runExtensionAction("skill", enabled ? "已启用 Skill" : "已禁用 Skill", "Skill 状态已更新", async () => {
            await toggleSkill(id, enabled, { workspaceRoots: workspacePaths() });
        });
    }

    async deleteSkill(id: string): Promise<void> {
        await this.runExtensionAction("skill", "已删除 Skill", "Skill 已更新", async () => {
            await deleteSkill(id, { workspaceRoots: workspacePaths() });
        });
    }

    async openSkillsConfig(scope: ExtensionScope): Promise<void> {
        const loc = resolveExtensionLocations({ workspaceRoots: workspacePaths() });
        const target = scope === "workspace"
            ? (loc.primaryWorkspace ? path.join(loc.primaryWorkspace, ".agents", "skills.json") : undefined)
            : path.join(loc.homeDir, ".gemini", "config", "skills.json");
        if (!target) {
            void vscode.window.showInformationMessage("当前未打开工作区，无法打开工作区级 skills.json");
            return;
        }
        await ensureConfigFile(target, '{\n  "entries": []\n}\n');
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
        await vscode.window.showTextDocument(doc, { preview: false });
    }

    private async runExtensionAction(
        kind: "mcp" | "skill",
        successMessage: string,
        reloadReason: string,
        action: () => Promise<void>,
    ): Promise<void> {
        try {
            await action();
            await this.refresh();
            this.post({ type: "extensionActionResult", ok: true, kind, message: successMessage });
            this.onExtensionChanged(reloadReason);
        } catch (error) {
            this.post({ type: "extensionActionResult", ok: false, kind, message: errorMessage(error) });
        }
    }
}
