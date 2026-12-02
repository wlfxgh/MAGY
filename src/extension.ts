import * as vscode from "vscode";
import { AgyRuntime } from "./agent/runtime";
import { ChatController } from "./chat/controller";

let disposeOnDeactivate: (() => void) | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    const output = vscode.window.createOutputChannel("MAGY");
    const runtime = new AgyRuntime((line) => output.appendLine(line));
    const controller = new ChatController(context, output, runtime);
    disposeOnDeactivate = () => controller.dispose();
    const provider: vscode.WebviewViewProvider = {
        resolveWebviewView(webviewView) {
            controller.attach(webviewView, context.extensionUri);
            webviewView.onDidDispose(() => controller.detach(webviewView.webview));
        },
    };
    context.subscriptions.push(
        output,
        controller,
        vscode.window.registerWebviewViewProvider("magy.chat", provider, { webviewOptions: { retainContextWhenHidden: true } }),
        vscode.commands.registerCommand("magy.focus", async () => {
            try {
                await vscode.commands.executeCommand("magy.chat.focus");
            } catch {
                await vscode.commands.executeCommand("workbench.view.extension.magy");
            }
        }),
        vscode.commands.registerCommand("magy.showHistory", () => controller.toggleHistory()),
        vscode.commands.registerCommand("magy.newChat", () => controller.newChat()),
        vscode.commands.registerCommand("magy.importCursorChat", () => controller.importCursor()),
        vscode.commands.registerCommand("magy.addSelection", () => controller.addSelection()),
        vscode.commands.registerCommand("magy.addPath", (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
            const targets = Array.isArray(uris) && uris.length ? uris : uri ? [uri] : [];
            return controller.addPaths(targets);
        }),
        vscode.commands.registerCommand("magy.checkRuntime", () => controller.checkRuntime()),
        vscode.commands.registerCommand("magy.login", () => controller.loginGoogle()),
        vscode.commands.registerCommand("magy.logout", () => controller.logout()),
        vscode.commands.registerCommand("magy.exportChat", () => controller.exportChat()),
        vscode.commands.registerCommand("magy.setApiKey", () => controller.setApiKey()),
        vscode.commands.registerCommand("magy.toggleSkipPermissions", () => controller.toggleSkipPermissions()),
        vscode.commands.registerCommand("magy.openSettings", () => controller.toggleSettings()),
        vscode.commands.registerCommand("magy.manageExtensions", () => controller.toggleExtensions()),
        vscode.commands.registerCommand("magy.showUsage", () => controller.toggleUsage()),
        vscode.commands.registerCommand("magy.moveView", async () => {
            try {
                await vscode.commands.executeCommand("magy.chat.focus");
            } catch {
                await vscode.commands.executeCommand("workbench.view.extension.magy");
            }
            try {
                await vscode.commands.executeCommand("workbench.action.moveFocusedView", "magy.chat");
            } catch {
                await vscode.commands.executeCommand("workbench.action.moveView");
            }
        }),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration("magy") || event.affectsConfiguration("agy") || event.affectsConfiguration("http.proxy") || event.affectsConfiguration("http.proxySupport") || event.affectsConfiguration("http.noProxy")) {
                controller.onSettingsChanged();
            }
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => controller.onWorkspaceFoldersChanged()),
        vscode.workspace.onDidSaveTextDocument((doc) => controller.onExtensionConfigFileSaved(doc.uri.fsPath)),
    );
}

export function deactivate(): void {
    disposeOnDeactivate?.();
    disposeOnDeactivate = undefined;
}
