import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { AcpConnection, RequestNotSentError, RpcError } from "../acp/connection";
import { AgyRuntime } from "../agent/runtime";
import { ChatController } from "../chat/controller";
import { blankMessage, createDraftChat } from "../chat/store";
import type { ChatRecord } from "../chat/types";
import type { PromptContentBlock } from "../chat/prompt";
import { captureContinuation, DEFAULT_CONTINUATION_BUDGET } from "../cursor/parse";

const end = { stopReason: "end_turn" };

/** Exercise the webview send handler through to the ACP boundary, without running a model. */
function setup(chat: ChatRecord) {
    const storage = { get: () => undefined, update: async () => undefined };
    const output = { appendLine: () => undefined } as unknown as vscode.OutputChannel;
    const controller = new ChatController({ globalState: storage, workspaceState: storage } as unknown as vscode.ExtensionContext,
        output, new AgyRuntime(() => undefined));
    const prompts: string[] = [];
    const methods: string[] = [];
    const hooks = {
        resume: async (): Promise<unknown> => ({}),
        load: async (): Promise<unknown> => ({}),
        prompt: async (): Promise<unknown> => end,
    };
    Object.assign(controller, {
        active: chat, activeSessionId: chat.acpSessionId, initialized: true, initialQuotaWarmed: true, status: "ready",
        connection: {
            dispose() {},
            async request(method: string, params: { prompt?: PromptContentBlock[] }) {
                methods.push(method);
                switch (method) {
                    case "session/new": return { sessionId: "replacement" };
                    case "session/list": return { sessions: [] };
                    case "session/resume": return hooks.resume();
                    case "session/load": return hooks.load();
                    case "session/prompt":
                        prompts.push(params.prompt?.find((block) => block.type === "text")?.text ?? "");
                        return hooks.prompt();
                    default: throw new Error(`Unexpected ACP method ${method}`);
                }
            },
        } as unknown as AcpConnection,
    });
    return { controller, prompts, methods, hooks,
        send: (text: string) => controller["onMessage"]({ type: "send", text }),
        update: (sessionUpdate: string, fields = {}) => controller["onUpdate"]({ sessionId: chat.acpSessionId, update: { sessionUpdate, ...fields } }),
    };
}

function signal() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
}

function missingSession(): never {
    throw new RpcError(-32002, "Session not found");
}

suite("MAGY prompt delivery", () => {
    let controller: ChatController;
    function fixture(chat: ChatRecord) {
        const h = setup(chat);
        controller = h.controller;
        return h;
    }
    teardown(() => controller?.dispose());

    test("replacement includes delivered history, keeps queued instructions out of the current prompt", async () => {
        const chat = createDraftChat({ acpSessionId: "old", messages: [blankMessage("assistant", "delivered-history")] });
        const h = fixture(chat);
        const resuming = signal(), release = signal(), second = signal();
        h.controller["activeSessionId"] = undefined;
        h.hooks.resume = async () => { resuming.resolve(); await release.promise; return missingSession(); };
        h.hooks.prompt = async () => {
            if (h.prompts.length === 1) {
                h.update("agent_message_chunk", { content: { type: "text", text: "first-answer" } });
            } else {
                second.resolve();
            }
            return end;
        };
        const request = "CURRENT_" + "甲".repeat(4000);
        const sending = h.send(request);
        await resuming.promise;
        await h.send("QUEUED_INSTRUCTION");
        release.resolve();
        await sending;
        await second.promise;
        assert.match(h.prompts[0], /delivered-history/);
        assert.equal(h.prompts[0].split(request).length - 1, 1);
        assert.doesNotMatch(h.prompts[0], /QUEUED_INSTRUCTION/);
        assert.deepEqual(h.prompts.slice(1), ["QUEUED_INSTRUCTION"]);
        assert.deepEqual(chat.messages.map((item) => item.text), ["delivered-history", request, "first-answer", "QUEUED_INSTRUCTION"]);
    });

    test("rebuilding a Cursor import uses the original seed and the latest local decisions under one budget", async () => {
        const chat = createDraftChat({ acpSessionId: "imported", imported: true, needsContext: true,
            importedHistory: captureContinuation([{ role: "user", text: "import-only-in-seed" }]),
            messages: [blankMessage("user", "imported-visible", { imported: true })] });
        const h = fixture(chat);
        await h.send("first-local");
        h.hooks.prompt = async () => { h.update("agent_message_chunk", { content: { type: "text", text: "new-local-decision" } }); return end; };
        await h.send("second-local");
        h.hooks.prompt = async () => end;
        h.controller["activeSessionId"] = undefined;
        h.hooks.resume = async () => missingSession();
        await h.send("RECONNECT");
        assert.equal(h.prompts[1], "second-local");
        const recovered = h.prompts[2];
        for (const item of ["import-only-in-seed", "first-local", "second-local", "new-local-decision", "RECONNECT"]) {
            assert.equal(recovered.split(item).length - 1, 1, item);
        }
        assert.ok(recovered.length <= DEFAULT_CONTINUATION_BUDGET + "\n\n# 当前请求\nRECONNECT".length);
    });

    test("temporary resume failure retains the session and sends nothing until the next user action", async () => {
        const chat = createDraftChat({ acpSessionId: "retained", messages: [blankMessage("assistant", "known-history")] });
        const h = fixture(chat);
        h.controller["activeSessionId"] = undefined;
        h.hooks.resume = async () => { throw new Error("connection closed"); };
        await h.send("never-delivered");
        assert.deepEqual(h.methods, ["session/resume"]);
        assert.equal(chat.acpSessionId, "retained");
        h.hooks.resume = async () => ({});
        await h.send("next-request");
        assert.deepEqual(h.prompts, ["next-request"]);
        h.controller["activeSessionId"] = undefined;
        h.hooks.resume = async () => missingSession();
        await h.send("new-session");
        assert.doesNotMatch(h.prompts[1], /never-delivered/);
    });

    for (const present of [true, false]) {
        test(`AGY resume requests a replay and session/load finds the session: ${present}`, async () => {
            const chat = createDraftChat({ acpSessionId: "original", messages: [blankMessage("assistant", "previous-work")] });
            const h = fixture(chat);
            h.controller["activeSessionId"] = undefined;
            h.hooks.resume = async () => { throw new RpcError(-32603, "Failed to read session original; retry, or load it with session/load"); };
            h.hooks.load = async () => {
                if (!present) { return missingSession(); }
                h.update("user_message_chunk", { content: { type: "text", text: "replayed-from-disk" } });
                return {};
            };
            await h.send("current-work");
            assert.deepEqual(h.methods.filter((method) => method !== "session/list"),
                present ? ["session/resume", "session/load", "session/prompt"] : ["session/resume", "session/load", "session/new", "session/prompt"]);
            assert.equal(chat.acpSessionId, present ? "original" : "replacement");
            assert.equal(h.prompts[0].includes("previous-work"), !present);
            assert.equal(h.prompts[0].split("current-work").length - 1, 1);
            assert.equal(chat.messages.length, 2);
        });
    }

    for (const outcome of ["unsent", "echo", "persisted", "empty", "unavailable"] as const) {
        test(`interrupted continuation with ${outcome} delivery evidence`, async () => {
            const chat = createDraftChat({ acpSessionId: "original", needsContext: true,
                importedHistory: captureContinuation([{ role: "assistant", text: "bounded-import" }]) });
            const h = fixture(chat);
            h.hooks.prompt = async () => {
                if (outcome === "unsent") { throw new RequestNotSentError("stdin closed"); }
                if (outcome === "echo") { h.update("user_message_chunk", { content: { type: "text", text: h.prompts[0] } }); }
                throw new Error("connection lost");
            };
            h.hooks.load = async () => {
                if (outcome === "unavailable") { throw new Error("cannot replay"); }
                if (outcome === "persisted") { h.update("user_message_chunk", { content: { type: "text", text: h.prompts[0] } }); }
                return {};
            };
            await h.send("original-request");
            h.hooks.prompt = async () => end;
            await h.send("second-request");
            assert.equal(h.prompts.length, 2);
            assert.equal(h.methods.includes("session/load"), ["persisted", "empty", "unavailable"].some((s) => s === outcome));
            assert.equal(h.prompts[1].includes("bounded-import"), outcome === "unsent" || outcome === "empty");
            assert.equal(h.prompts[1].includes("original-request"), false);
        });
    }

    test("adding eight editor selections sends only the ones that fit the draft", async () => {
        const h = fixture(createDraftChat({ acpSessionId: "attachments" }));
        h.controller["focus"] = async () => undefined;
        const lines = Array.from({ length: 8 }, (_, index) => String(index).repeat(20_000));
        const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: lines.join("\n") }));
        try {
            editor.selections = lines.map((line, index) => new vscode.Selection(index, 0, index, line.length));
            await h.controller.addSelection();
            const attached = h.controller["draft"].length;
            assert.equal(attached, 2);
            await h.send("check selection");
            assert.ok(h.prompts[0].length < 48_000);
            assert.ok(h.prompts[0].includes(lines[1]));
            assert.ok(!h.prompts[0].includes(lines[2]));
        } finally {
            await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
        }
    });

    test("uses final turn usage, latest partial on failure, and ignores idle reports", async () => {
        const chat = createDraftChat({ acpSessionId: "usage" });
        const h = fixture(chat);
        const update = (n: number) => h.update("usage_update", { usage: { totalTokens: n }, used: 30, size: 100 });
        h.hooks.prompt = async () => { update(100); return { ...end, usage: { totalTokens: 500 } }; };
        await h.send("one");
        update(900);
        assert.equal(chat.tokenStats?.total.totalTokens, 500);
        assert.equal(chat.tokenStats?.contextUsed, 30);
        h.hooks.prompt = async () => { update(80); update(120); throw new Error("stream interrupted"); };
        await h.send("two");
        update(700);
        assert.equal(chat.tokenStats?.turns, 2);
        assert.equal(chat.tokenStats?.lastTurn?.totalTokens, 120);
        assert.equal(chat.tokenStats?.total.totalTokens, 620);
    });
});
