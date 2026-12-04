import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { MAX_SNAPSHOT_BYTES, readSnapshot, restoreSnapshot } from "./chat/fileSnapshots";
import { TurnJournal, TurnRecorder, turnView } from "./chat/turnJournal";
import { buildHandoff } from "./chat/handoff";
import { AcpConnection, isAuthError, RpcError } from "./acp/connection";
import { FrameDecoder } from "./acp/framer";
import { flattenOptions, mergeTokenUsage, readAntigravityTier, readPromptCapabilities, readPromptUsage } from "./acp/content";
import { buildElicitationResponse, parseElicitationRequest } from "./acp/elicitation";
import {
    ClientTools,
    DEFAULT_READ_LINE_LIMIT,
    DEFAULT_TERMINAL_OUTPUT_BYTES,
    MAX_READ_CHARS,
    MAX_READ_LINE_LIMIT,
    MAX_TERMINAL_OUTPUT_BYTES,
    readTextFileSlice,
    resolveTerminalOutputLimit,
} from "./acp/tools";
import {
    buildSkillMarkdown,
    deleteMcpServer,
    deleteSkill,
    discoverSkills,
    loadExtensionsState,
    loadWorkspaceAcpMcpServers,
    normalizeSkillName,
    parseSkillMarkdown,
    readSkillDetail,
    saveMcpServer,
    saveSkill,
    toggleMcpServer,
    toggleSkill,
} from "./agent/extensions";
import { AgyRuntime, compareVersions, createAbortError, isAbortError } from "./agent/runtime";
import { formatChatAsJson, formatChatAsMarkdown, sanitizeExportFileName } from "./chat/export";
import { computeCacheMetrics, estimateTokenCost, formatHitRate, formatUsd, resolveCompactMilestone, resolveModelPricing } from "./chat/pricing";
import { applyContextUsage, applyTurnUsage, ensureChatTokenStats } from "./chat/tokenStats";
import { formatToolSummary, toDisplayPath } from "./chat/toolFormat";
import type { ChatRecord } from "./chat/types";
import { parseCreditsCommandOutput, parseUsageCommandOutput } from "./agent/quota";
import { buildPromptContentBlocks, createImageAttachment, displayLineRange, fitsAttachmentTextBudget, formatAttachedPrompt, imageMimeFromPath, MAX_ATTACHMENT_TEXT_CHARS, MAX_IMAGE_BYTES } from "./chat/prompt";
import { describeOutputDetail, normalizeOutputDetail, resolveDetailsDefaultOpen, shouldHideMessageForDetail } from "./chat/outputDetail";
import { applyReplayUpdate, finalizeReplay } from "./chat/sessionReplay";
import {
    createDraftChat,
    isCwdInWorkspace,
    isFileLockedError,
    isSafeSessionId,
    mergeSessionLists,
    normalizeSessionCwd,
    parseAcpSessionList,
    sanitizeStaleChatRecord,
    summarizeDeleteError,
    TokenStatsCache,
    type MementoLike,
} from "./chat/store";
import { assertReadOnlySql, discoverCursorConversations, loadCursorConversation } from "./cursor/discover";
import { CursorScanner } from "./cursor/scanner";
import { buildContinuation, captureContinuation, DEFAULT_CONTINUATION_BUDGET, cleanUserText, messagesFromComposer, parseTranscript, titleFrom } from "./cursor/parse";
import { cursorProjectKey, pathsEqual } from "./cursor/paths";
import { bypassesProxy, countDiffLines, normalizeProxy, normalizeSocksProxy, resolveProxy, resolveSocksProxy } from "./util";

test("cursor project key matches the local folder encoding", () => {
    assert.equal(cursorProjectKey("c:\\workspace\\demo-project"), "c-workspace-demo-project");
    assert.equal(cursorProjectKey("/Users/dev/demo_app"), "Users-dev-demo-app");
});

test("proxy value gets a scheme when missing", () => {
    assert.equal(normalizeProxy("127.0.0.1:7890"), "http://127.0.0.1:7890");
    assert.equal(normalizeProxy("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
    assert.equal(normalizeProxy("  "), "");
});

test("configured proxy covers downloads and ignores a different environment proxy", () => {
    const resolved = resolveProxy("127.0.0.1:7890", { HTTPS_PROXY: "http://env.example:1" }, "localhost,127.0.0.1");
    assert.equal(resolved.proxy, "http://127.0.0.1:7890");
    assert.equal(resolved.noProxy, "localhost,127.0.0.1");
    assert.equal(resolveProxy("", { HTTPS_PROXY: "http://env.example:1" }, "localhost").proxy, "http://env.example:1");
    assert.equal(bypassesProxy("127.0.0.1", resolved.noProxy), true);
    assert.equal(bypassesProxy("storage.googleapis.com", resolved.noProxy), false);
});

test("http and socks proxies are normalized and resolved separately", () => {
    assert.equal(normalizeSocksProxy("127.0.0.1:10000"), "socks5://127.0.0.1:10000");
    assert.equal(normalizeSocksProxy("http://127.0.0.1:10000"), "socks5://127.0.0.1:10000");
    assert.equal(normalizeSocksProxy("socks5h://127.0.0.1:10000"), "socks5h://127.0.0.1:10000");
    assert.equal(resolveSocksProxy("127.0.0.1:10000", { ALL_PROXY: "socks5://env:1" }), "socks5://127.0.0.1:10000");
    assert.equal(resolveSocksProxy("", { ALL_PROXY: "socks5://env:1" }), "socks5://env:1");
    assert.equal(resolveProxy("", { HTTPS_PROXY: "http://env.example:1", ALL_PROXY: "socks5://env:1" }, "localhost").proxy, "http://env.example:1");
});

test("cursor import rejects statements that would write", () => {
    assert.doesNotThrow(() => assertReadOnlySql("SELECT value FROM cursorDiskKV WHERE key = ?"));
    assert.doesNotThrow(() => assertReadOnlySql("SELECT json_extract(value, '$.createdAt') AS createdAt, json_extract(value, '$.lastUpdatedAt') AS updatedAt FROM cursorDiskKV"));
    assert.throws(() => assertReadOnlySql("UPDATE cursorDiskKV SET value = 1"));
    assert.throws(() => assertReadOnlySql("SELECT 1; DELETE FROM cursorDiskKV"));
});

test("editor selection becomes a file reference in the prompt", () => {
    assert.deepEqual(displayLineRange(9, 11, 0), { startLine: 10, endLine: 11 });
    assert.deepEqual(displayLineRange(9, 23, 5), { startLine: 10, endLine: 24 });
    const prompt = formatAttachedPrompt("解释这段", [{
        id: "1",
        fileName: "controller.ts",
        relativePath: "src/chat/controller.ts",
        languageId: "typescript",
        startLine: 10,
        endLine: 12,
        text: "const value = 1;\n",
    }]);
    assert.match(prompt, /src\/chat\/controller\.ts/);
    assert.match(prompt, /第 10–12 行/);
    assert.match(prompt, /解释这段/);
});

test("transcript parser keeps the user query and tool call", () => {
    const raw = [
        JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "<timestamp>Monday</timestamp>\n<user_query>\nhello world\n</user_query>" }] } }),
        JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "hi" }, { type: "tool_use", name: "Read", input: { path: "src/a.ts" } }] } }),
        JSON.stringify({ type: "turn_ended", status: "success" }),
    ].join("\n");
    const messages = parseTranscript(raw);
    assert.equal(messages[0].role, "user");
    assert.equal(messages[0].text, "hello world");
    assert.equal(messages[1].text, "hi");
    assert.equal(messages[2].title, "Read");
    assert.equal(messages[2].text, "src/a.ts");
});

test("composer bubbles use text, thinking and tool names", () => {
    const messages = messagesFromComposer({
        name: "修复缓存",
        fullConversationHeadersOnly: [
            { bubbleId: "u1", type: 1 },
            { bubbleId: "a1", type: 2 },
        ],
    }, new Map([
        ["u1", { type: 1, text: "为什么缓存没有失效？" }],
        ["a1", { type: 2, text: "键里少了语言。", thinking: { text: "先看键" }, toolFormerData: { name: "read_file_v2", params: { path: "src/cache.ts" } } }],
    ]));
    assert.equal(messages[0].text, "为什么缓存没有失效？");
    assert.equal(messages[1].role, "thought");
    assert.equal(messages[2].text, "键里少了语言。");
    assert.equal(messages[3].title, "read_file_v2");
    assert.equal(titleFrom(messages[0].text), "为什么缓存没有失效？");
    assert.equal(cleanUserText("<user_query>继续</user_query>"), "继续");
});

test("continuation keeps the latest messages inside the budget", () => {
    const text = buildContinuation("标题", [
        { role: "user", text: "早期问题 ".repeat(500) },
        { role: "assistant", text: "最新结论" },
    ], 80);
    assert.match(text, /最新结论/);
    assert.match(text, /已省略/);
});

test("config options accept flat and grouped lists", () => {
    const choices = flattenOptions([
        { value: "low", name: "Low" },
        { name: "Gemini", options: [{ value: "pro", name: "Pro" }] },
    ]);
    assert.deepEqual(choices.map((item) => item.value), ["low", "pro"]);
});

test("frame decoder reads newline json and content length frames", () => {
    const decoder = new FrameDecoder();
    const first = decoder.push(Buffer.from('{"jsonrpc":"2.0","method":"session/update"}\n'));
    assert.equal((first[0] as { method: string }).method, "session/update");
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    const framed = Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    const second = decoder.push(framed);
    assert.equal((second[0] as { id: number }).id, 1);
});

test("normalizeSessionCwd and isCwdInWorkspace handle Windows drive paths and subdirectories", () => {
    assert.equal(normalizeSessionCwd("/c:/Project/Mine/mine-demo/magy/"), "c:\\Project\\Mine\\mine-demo\\magy");
    assert.equal(normalizeSessionCwd("C:/Project/Work/"), "C:\\Project\\Work");
    assert.equal(isCwdInWorkspace("/c:/Project/Mine/mine-demo/magy", ["C:\\Project\\Mine\\mine-demo\\magy"]), true);
    assert.equal(isCwdInWorkspace("/c:/Project/Mine/mine-demo/magy/src", ["C:\\Project\\Mine\\mine-demo\\magy"]), true);
    assert.equal(isCwdInWorkspace("/C:/Project/Work", ["C:\\Project\\Mine\\mine-demo\\magy"]), false);
    assert.equal(isCwdInWorkspace("", ["C:\\Project\\Mine"]), false);
    assert.equal(isCwdInWorkspace("/C:/Project/Work", []), true);
    assert.equal(isSafeSessionId("44491015-3c77-4036-a6e1-1d2e574a139d"), true);
    assert.equal(isSafeSessionId("--all"), false);
});

test("readPromptUsage and mergeTokenUsage normalize camelCase, snake_case and accumulate", () => {
    const camel = readPromptUsage({
        stopReason: "end_turn",
        usage: {
            inputTokens: 10787,
            outputTokens: 22,
            cachedReadTokens: 1200,
            cachedWriteTokens: 0,
            thoughtTokens: 20,
            totalTokens: 10809,
        },
    });
    assert.deepEqual(camel, {
        inputTokens: 10787,
        outputTokens: 22,
        cachedReadTokens: 1200,
        cachedWriteTokens: 0,
        thoughtTokens: 20,
        totalTokens: 10809,
    });

    const snake = readPromptUsage({
        usage: {
            input_tokens: 500,
            output_tokens: 150,
            cache_read_tokens: 80,
            thinking_tokens: 40,
        },
    });
    assert.deepEqual(snake, {
        inputTokens: 500,
        outputTokens: 150,
        cachedReadTokens: 80,
        cachedWriteTokens: 0,
        thoughtTokens: 40,
        totalTokens: 650,
    });

    assert.equal(readPromptUsage({ usage: { inputTokens: 0, outputTokens: 0 } }), undefined);
    assert.equal(readPromptUsage({}), undefined);

    const merged = mergeTokenUsage(camel!, snake!);
    assert.deepEqual(merged, {
        inputTokens: 11287,
        outputTokens: 172,
        cachedReadTokens: 1280,
        cachedWriteTokens: 0,
        thoughtTokens: 60,
        totalTokens: 11459,
    });
});

test("readAntigravityTier extracts tier metadata safely", () => {
    const tier = readAntigravityTier({
        _meta: {
            antigravity: {
                tier: {
                    id: "g1-pro-tier",
                    name: "Google AI Pro",
                    upgradeUri: "https://antigravity.google/g1-upgrade",
                },
            },
        },
    });
    assert.deepEqual(tier, {
        id: "g1-pro-tier",
        name: "Google AI Pro",
        upgradeUri: "https://antigravity.google/g1-upgrade",
    });
    assert.equal(readAntigravityTier({}), undefined);
});

test("parseUsageCommandOutput handles JSON, epoch-0 filtering, TSV fallback and errors", () => {
    const jsonOut = JSON.stringify({
        status: "SUCCESS",
        command: {
            name: "usage",
            data: {
                description: "Quota desc",
                groups: [
                    {
                        name: "Gemini Models",
                        description: "Models within this group: Gemini 4 Neon",
                        buckets: [
                            {
                                id: "gemini-5h",
                                name: "Five Hour Limit Remaining",
                                window: "5h",
                                remaining_fraction: 0.65,
                                reset_time: "2026-11-27T06:28:36Z",
                            },
                            {
                                id: "3p-5h",
                                name: "Five Hour Limit Remaining",
                                window: "5h",
                                remaining_fraction: 1,
                                reset_time: "1970-01-01T00:00:00Z",
                            },
                        ],
                    },
                ],
            },
        },
    });
    const parsed = parseUsageCommandOutput(`Fetching...\n${jsonOut}`);
    assert.equal(parsed.description, "Quota desc");
    assert.equal(parsed.groups.length, 1);
    assert.equal(parsed.groups[0].buckets[0].remainingFraction, 0.65);
    assert.equal(parsed.groups[0].buckets[0].resetTime, "2026-11-27T06:28:36Z");
    assert.equal(parsed.groups[0].buckets[1].remainingFraction, 1);
    assert.equal(parsed.groups[0].buckets[1].resetTime, undefined);

    const tsvFallback = parseUsageCommandOutput(JSON.stringify({
        status: "SUCCESS",
        response: "Gemini Models\tFive Hour Limit Remaining\t82%\t2026-11-27T08:00:00Z\nGemini Models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z\n",
        command: { name: "usage", data: {} },
    }));
    assert.equal(tsvFallback.groups.length, 1);
    assert.equal(tsvFallback.groups[0].buckets[0].window, "5h");
    assert.equal(tsvFallback.groups[0].buckets[0].remainingFraction, 0.82);
    assert.equal(tsvFallback.groups[0].buckets[1].window, "weekly");
    assert.equal(tsvFallback.groups[0].buckets[1].resetTime, undefined);

    assert.throws(() => parseUsageCommandOutput(JSON.stringify({ status: "ERROR", error: "unauthenticated" })), /unauthenticated/);
});

test("parseCreditsCommandOutput extracts remaining credits and upgrade uri", () => {
    const parsed = parseCreditsCommandOutput(JSON.stringify({
        status: "SUCCESS",
        command: {
            name: "credits",
            data: {
                remaining_credits: 42,
                upgrade_uri: "https://antigravity.google/g1-upgrade",
            },
        },
    }));
    assert.equal(parsed.remainingCredits, 42);
    assert.equal(parsed.upgradeUri, "https://antigravity.google/g1-upgrade");
});

function makeMemoryMemento(): MementoLike & { dump(): Record<string, unknown> } {
    const data: Record<string, unknown> = {};
    return {
        get<T>(key: string): T | undefined {
            return data[key] as T | undefined;
        },
        update(key: string, value: unknown): void {
            data[key] = value;
        },
        dump(): Record<string, unknown> {
            return data;
        },
    };
}

test("TokenStatsCache, parseAcpSessionList, and mergeSessionLists sync AGY sessions and token totals", () => {
    const memento = makeMemoryMemento();
    const cache = new TokenStatsCache(memento);
    cache.set("sess-cli-1", {
        contextUsed: 10809,
        contextSize: 1048576,
        total: {
            inputTokens: 10787,
            outputTokens: 22,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            thoughtTokens: 20,
            totalTokens: 10809,
        },
        turns: 1,
        updatedAt: 2_000,
    });

    const parsed = parseAcpSessionList({
        sessions: [
            {
                sessionId: "sess-cli-1",
                cwd: "/c:/Project/Mine/mine-demo/magy",
                title: "CLI 对话",
                updatedAt: "2026-11-30T09:00:00Z",
            },
            {
                sessionId: "sess-other",
                cwd: "/C:/Project/Work",
                title: "别的项目",
                updatedAt: "2026-11-30T09:10:00Z",
            },
        ],
        nextCursor: "page-2",
    }, ["c:\\Project\\Mine\\mine-demo\\magy"], (id) => cache.get(id));

    assert.equal(parsed.nextCursor, "page-2");
    assert.equal(parsed.sessions.length, 2);
    assert.equal(parsed.sessions[0].inWorkspace, true);
    assert.equal(parsed.sessions[0].totalTokens, 10809);
    assert.equal(parsed.sessions[1].inWorkspace, false);

    // Empty unsent draft does not appear in merged history
    const emptyDraft = createDraftChat({ title: "新对话", cwd: "c:\\Project\\Mine\\mine-demo\\magy" });
    const mergedEmpty = mergeSessionLists(parsed.sessions, emptyDraft, ["c:\\Project\\Mine\\mine-demo\\magy"]);
    assert.equal(mergedEmpty.length, 2);
    assert.equal(mergedEmpty[0].id, "sess-other");

    // Reload TokenStatsCache from memento and merge active running chat
    const reloaded = new TokenStatsCache(memento);
    assert.equal(reloaded.get("sess-cli-1")?.contextUsed, 10809);
    reloaded.delete("sess-cli-1");
    assert.equal(reloaded.get("sess-cli-1"), undefined);
});

test("countDiffLines computes accurate line additions and deletions", () => {
    assert.deepEqual(countDiffLines("const a = 1;\nconst b = 2;", "const a = 1;\nconst b = 3;\nconst c = 4;"), { add: 2, del: 1 });
    assert.deepEqual(countDiffLines("", "line1\nline2"), { add: 2, del: 0 });
    assert.deepEqual(countDiffLines("line1\nline2", ""), { add: 0, del: 2 });
    assert.deepEqual(countDiffLines("a\nb\nc", "a\nx\nc"), { add: 1, del: 1 });
    assert.deepEqual(countDiffLines("same\nline", "same\nline"), { add: 0, del: 0 });
});

test("cursor discover and load use range queries, composerHeaders and worker_threads cleanly", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "magy-cursor-db-"));
    const sqlite = await import("node:sqlite") as typeof import("node:sqlite");
    const scanner = new CursorScanner();
    try {
        const userDir = path.join(root, "User");
        const globalDir = path.join(userDir, "globalStorage");
        const wsStorageId = "ws-hash-1";
        const wsDir = path.join(userDir, "workspaceStorage", wsStorageId);
        const projectsDir = path.join(root, "projects");
        const wsPath = path.join(root, "demo-project");
        fs.mkdirSync(globalDir, { recursive: true });
        fs.mkdirSync(wsDir, { recursive: true });
        fs.mkdirSync(projectsDir, { recursive: true });
        fs.mkdirSync(wsPath, { recursive: true });

        const wsUri = `file:///${wsPath.replace(/\\/g, "/").replace(/^\/+/, "")}`;
        fs.writeFileSync(path.join(wsDir, "workspace.json"), JSON.stringify({ folder: wsUri }), "utf8");

        const dbPath = path.join(globalDir, "state.vscdb");
        const db = new sqlite.DatabaseSync(dbPath);
        try {
            db.exec(`
                CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
                CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
                CREATE TABLE composerHeaders (
                    composerId TEXT PRIMARY KEY,
                    workspaceId TEXT,
                    createdAt INTEGER,
                    lastUpdatedAt INTEGER,
                    isArchived INTEGER,
                    isSubagent INTEGER,
                    recency INTEGER,
                    checkpointAt INTEGER,
                    subagentTypeName TEXT,
                    value TEXT
                );
            `);

            const insertKv = db.prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)");
            const insertHeader = db.prepare("INSERT INTO composerHeaders (composerId, workspaceId, createdAt, lastUpdatedAt, isSubagent, value) VALUES (?, ?, ?, ?, ?, ?)");

            insertHeader.run(
                "comp-a",
                wsStorageId,
                1000,
                3000,
                0,
                JSON.stringify({ composerId: "comp-a", name: "工作区测试对话", unifiedMode: "agent", createdAt: 1000, lastUpdatedAt: 3000 }),
            );
            insertHeader.run(
                "comp-sub",
                wsStorageId,
                1000,
                2500,
                1,
                JSON.stringify({ composerId: "comp-sub", name: "子代理不应出现", unifiedMode: "agent" }),
            );
            insertHeader.run(
                "task-hidden",
                wsStorageId,
                1000,
                2600,
                0,
                JSON.stringify({ composerId: "task-hidden", name: "任务记录不应出现" }),
            );
            insertKv.run(
                "composerData:comp-a",
                JSON.stringify({
                    name: "工作区测试对话",
                    lastUpdatedAt: 3000,
                    unifiedMode: "agent",
                    workspaceIdentifier: { id: wsStorageId, uri: { fsPath: wsPath } },
                    fullConversationHeadersOnly: [
                        { bubbleId: "b1", type: 1 },
                        { bubbleId: "b2", type: 2 },
                    ],
                }),
            );
            insertKv.run("bubbleId:comp-a:b1", JSON.stringify({ type: 1, text: "帮我看下这个问题" }));
            insertKv.run("bubbleId:comp-a:b2", JSON.stringify({ type: 2, text: "已经查到原因了" }));
            insertKv.run(
                "composerData:comp-a-extra",
                JSON.stringify({
                    name: "其他项目对话",
                    lastUpdatedAt: 2000,
                    unifiedMode: "chat",
                    workspaceIdentifier: { uri: { fsPath: path.join(root, "other-project") } },
                }),
            );
            insertKv.run("bubbleId:comp-a-extra:b9", JSON.stringify({ type: 1, text: "不应混入 comp-a" }));
        } finally {
            db.close();
        }

        const direct = await discoverCursorConversations({
            userDir,
            projectsDir,
            workspacePaths: [wsPath],
            all: true,
        });
        assert.deepEqual(direct.conversations.map((item) => item.id), ["comp-a", "comp-a-extra"]);
        assert.equal(direct.conversations[0].inWorkspace, true);
        assert.equal(pathsEqual(direct.conversations[0].project ?? "", wsPath), true);
        assert.equal(direct.conversations[1].inWorkspace, false);

        const loadedDirect = await loadCursorConversation(direct.conversations[0], userDir);
        assert.equal(loadedDirect.messages.length, 2);
        assert.equal(loadedDirect.messages[0].text, "帮我看下这个问题");
        assert.equal(loadedDirect.messages[1].text, "已经查到原因了");

        const viaWorker = await scanner.discover({
            userDir,
            projectsDir,
            workspacePaths: [wsPath],
            all: true,
        });
        assert.deepEqual(viaWorker.conversations.map((item) => item.id), ["comp-a", "comp-a-extra"]);

        const loadedWorker = await scanner.load(viaWorker.conversations[0], userDir);
        assert.equal(loadedWorker.messages.length, 2);
        assert.equal(loadedWorker.messages[0].text, "帮我看下这个问题");
    } finally {
        scanner.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("elicitation parser pairs _other fields, handles enums, and builds valid ACP responses", () => {
    const view = parseElicitationRequest("req-1", {
        mode: "form",
        message: "The agent has 2 questions.",
        requestedSchema: {
            type: "object",
            required: ["q1", "confirm"],
            properties: {
                q1: {
                    type: "string",
                    title: "Preferred DB?",
                    oneOf: [
                        { const: "1", title: "(Recommended) PostgreSQL" },
                        { const: "2", title: "SQLite" },
                    ],
                },
                q1_other: {
                    type: "string",
                    title: "Other",
                    description: "Optional free-form answer to: Preferred DB?",
                },
                q2: {
                    type: "array",
                    title: "Features?",
                    items: {
                        anyOf: [
                            { const: "a", title: "Auth" },
                            { const: "b", title: "Cache（推荐）" },
                        ],
                    },
                },
                q2_other: {
                    type: "string",
                    title: "Other",
                },
                mode_enum: {
                    type: "string",
                    title: "Mode",
                    enum: ["fast", "safe"],
                    enumNames: ["Fast Mode", "Safe Mode"],
                },
                port: {
                    type: "integer",
                    title: "Port",
                    minimum: 1,
                    maximum: 65535,
                    default: 8080,
                },
                confirm: {
                    type: "boolean",
                    title: "Confirm changes",
                    default: true,
                },
            },
        },
    });

    assert.equal(view.title, "请回答以下问题");
    assert.equal(view.message, "共 5 个问题");
    assert.equal(view.fields.length, 5);
    assert.equal(view.fields[0].kind, "single");
    assert.equal(view.fields[0].otherKey, "q1_other");
    assert.equal(view.fields[0].required, true);
    assert.deepEqual(view.fields[0].options?.[0], { value: "1", label: "PostgreSQL", recommended: true });
    assert.equal(view.fields[1].kind, "multi");
    assert.equal(view.fields[1].otherKey, "q2_other");
    assert.deepEqual(view.fields[1].options?.[1], { value: "b", label: "Cache", recommended: true });
    assert.deepEqual(view.fields[2].options, [
        { value: "fast", label: "Fast Mode" },
        { value: "safe", label: "Safe Mode" },
    ]);
    assert.equal(view.fields[3].kind, "number");
    assert.equal(view.fields[3].integer, true);
    assert.equal(view.fields[4].kind, "boolean");

    // When only q1_other is filled, q1 should be omitted cleanly while keeping q1_other
    const freeformResp = buildElicitationResponse(view, "accept", {
        q1: "",
        q1_other: "DuckDB",
        q2: ["a"],
        q2_other: "Tracing",
        mode_enum: "safe",
        port: "3000.9",
        confirm: false,
    });
    assert.deepEqual(freeformResp, {
        action: "accept",
        content: {
            q1_other: "DuckDB",
            q2: ["a"],
            q2_other: "Tracing",
            mode_enum: "safe",
            port: 3000,
            confirm: false,
        },
    });

    assert.deepEqual(buildElicitationResponse(view, "decline"), { action: "decline" });
    assert.deepEqual(buildElicitationResponse(view, "cancel"), { action: "cancel" });

    const urlView = parseElicitationRequest("req-url", {
        mode: "url",
        message: "Open browser to authorize",
        url: "https://example.com/oauth",
    });
    assert.equal(urlView.mode, "url");
    assert.equal(urlView.url, "https://example.com/oauth");
});

test("isAuthError distinguishes real authentication errors from transport/timeout failures", () => {
    assert.equal(isAuthError(new RpcError(-32000, "Authentication required")), true);
    assert.equal(isAuthError(new RpcError(-32000, "")), true);
    assert.equal(isAuthError(new RpcError(-32001, "auth_required")), true);
    assert.equal(isAuthError(new Error("You are not logged into Antigravity")), true);
    assert.equal(isAuthError(new RpcError(-32000, "proxyconnect tcp: connection refused")), false);
    assert.equal(isAuthError(new RpcError(-32000, "context deadline exceeded")), false);
    assert.equal(isAuthError(new RpcError(-32603, "internal error")), false);
});

test("abort helpers and AgyRuntime resolve system PATH, fallback dirs, and custom binaryPath cleanly", async () => {
    assert.equal(isAbortError(createAbortError()), true);
    assert.equal(isAbortError(new Error("other")), false);
    assert.equal(normalizeProxy("socks5://127.0.0.1:1080"), "socks5://127.0.0.1:1080");
    assert.equal(normalizeProxy("127.0.0.1:10000"), "http://127.0.0.1:10000");

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "magy-rt-"));
    try {
        const emptyHome = path.join(root, "empty-home");
        const emptyLocalAppData = path.join(root, "empty-local");
        fs.mkdirSync(emptyHome, { recursive: true });
        fs.mkdirSync(emptyLocalAppData, { recursive: true });

        const missingRuntime = new AgyRuntime(() => undefined, {
            platform: "win32",
            homeDir: emptyHome,
            env: { PATH: "", LOCALAPPDATA: emptyLocalAppData },
            probeVersion: false,
        });
        assert.equal(await missingRuntime.inspectInstalled(), undefined);
        assert.equal(await missingRuntime.inspectInstalled(path.join(root, "missing.exe")), undefined);
        await assert.rejects(() => missingRuntime.ensure(), /未在系统 PATH/);

        const controller = new AbortController();
        controller.abort();
        await assert.rejects(
            () => missingRuntime.ensure({ signal: controller.signal }),
            (error: unknown) => isAbortError(error),
        );

        // PATH resolution prefers .exe over .cmd on Windows
        const pathDir = path.join(root, "path-bin");
        fs.mkdirSync(pathDir, { recursive: true });
        const cmdPath = path.join(pathDir, "agy.cmd");
        const exePath = path.join(pathDir, "agy.exe");
        fs.writeFileSync(cmdPath, "@echo off\r\n", "utf8");
        fs.writeFileSync(exePath, "stub", "utf8");
        const winPathRuntime = new AgyRuntime(() => undefined, {
            platform: "win32",
            homeDir: emptyHome,
            env: { PATH: pathDir, PATHEXT: ".CMD;.EXE", LOCALAPPDATA: emptyLocalAppData },
            probeVersion: false,
        });
        assert.deepEqual(await winPathRuntime.inspectInstalled(), {
            binary: path.resolve(exePath),
            version: "系统",
            source: "system",
        });

        // Standard system install dir (%LOCALAPPDATA%\agy\bin\agy.exe)
        const binDir = path.join(emptyLocalAppData, "agy", "bin");
        fs.mkdirSync(binDir, { recursive: true });
        const binExe = path.join(binDir, "agy.exe");
        fs.writeFileSync(binExe, "real", "utf8");
        assert.deepEqual(await missingRuntime.inspectInstalled(), {
            binary: path.resolve(binExe),
            version: "系统",
            source: "system",
        });

        // Custom binaryPath takes precedence and is kept as-is
        const customPath = path.join(root, "custom-agy.exe");
        fs.writeFileSync(customPath, "custom", "utf8");
        assert.deepEqual(await missingRuntime.inspectInstalled(customPath), {
            binary: path.resolve(customPath),
            version: "自定义",
            source: "custom",
        });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("compareVersions handles semver, prefixes, and invalid inputs accurately", () => {
    assert.equal(compareVersions("1.5.18", "1.5.17") > 0, true);
    assert.equal(compareVersions("v1.10.0", "1.9.9") > 0, true);
    assert.equal(compareVersions("1.5.18", "1.5.18"), 0);
    assert.equal(compareVersions("1.5.17", "1.5.18") < 0, true);
    assert.equal(compareVersions("1.5.18", "未知") > 0, true);
});

test("chat export formats Markdown, JSON, and safe filenames cleanly", () => {
    assert.equal(sanitizeExportFileName('fix: bug <a/b> "test"?.md '), "fix bug a b test .md");
    assert.equal(sanitizeExportFileName("   "), "magy-chat");

    const chat = {
        id: "c1",
        title: "重构登录状态",
        createdAt: 1700000000000,
        updatedAt: 1700000005000,
        needsContext: false,
        tokenStats: {
            contextUsed: 1200,
            contextSize: 100000,
            total: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 1200 },
            turns: 1,
        },
        messages: [
            {
                id: "m1",
                role: "user" as const,
                text: "解释下这里的实现",
                attachments: [{
                    id: "a1",
                    kind: "selection" as const,
                    fileName: "a.ts",
                    relativePath: "src/a.ts",
                    languageId: "typescript",
                    startLine: 1,
                    endLine: 2,
                    text: "const x = ```1```;",
                }],
            },
            { id: "m2", role: "thought" as const, text: "先分析登录逻辑", title: "思考" },
            { id: "m3", role: "tool" as const, text: "ok", title: "读取文件", status: "completed", diffs: [{ path: "src/a.ts", oldText: "old", newText: "new" }] },
            { id: "m4", role: "assistant" as const, text: "已经处理完毕。" },
        ],
    };

    const md = formatChatAsMarkdown(chat);
    assert.match(md, /^# 重构登录状态/);
    assert.match(md, /累计 Token：1,200/);
    assert.match(md, /````typescript/);
    assert.match(md, /<summary>思考<\/summary>/);
    assert.match(md, /### 工具：读取文件（completed）/);
    assert.match(md, /## 助手\n\n已经处理完毕。/);

    const json = JSON.parse(formatChatAsJson(chat)) as { version: number; chat: { title: string; messages: unknown[] } };
    assert.equal(json.version, 1);
    assert.equal(json.chat.title, "重构登录状态");
    assert.equal(json.chat.messages.length, 4);
});

test("pricing and cache metrics compute hit rate, cost and savings accurately across conventions", () => {
    // Real agy acp additive reporting: totalTokens == inputTokens + cachedReadTokens + outputTokens
    const agyUsage = {
        inputTokens: 229517,
        outputTokens: 10884,
        cachedReadTokens: 941796,
        cachedWriteTokens: 0,
        thoughtTokens: 5409,
        totalTokens: 1182197,
    };
    const agyMetrics = computeCacheMetrics(agyUsage);
    assert.equal(agyMetrics.uncachedInputTokens, 229517);
    assert.equal(agyMetrics.totalInputTokens, 1171313);
    assert.equal(agyMetrics.billableOutputTokens, 10884);
    assert.ok(Math.abs(agyMetrics.cacheHitRate - 941796 / 1171313) < 1e-6);

    const hydrogenEst = estimateTokenCost(agyUsage, "Gemini 4 Hydrogen (XHigh)", 276229);
    assert.equal(hydrogenEst.pricing.id, "gemini-4-hydrogen");
    assert.equal(hydrogenEst.pricing.matched, true);
    // 229517/1e6*1.5 + 941796/1e6*0.075 + 10884/1e6*7.5 = 0.3442755 + 0.0706347 + 0.08163 = 0.4965402
    assert.ok(Math.abs(hydrogenEst.breakdown.totalCostUsd - 0.4965402) < 1e-6);
    assert.ok(Math.abs(hydrogenEst.breakdown.savedCostUsd - 1.3420593) < 1e-6);

    // Inclusive Gemini usageMetadata style: totalTokens == inputTokens + outputTokens
    const inclusiveUsage = {
        inputTokens: 10787,
        outputTokens: 22,
        cachedReadTokens: 1200,
        cachedWriteTokens: 0,
        thoughtTokens: 20,
        totalTokens: 10809,
    };
    const incMetrics = computeCacheMetrics(inclusiveUsage);
    assert.equal(incMetrics.uncachedInputTokens, 9587);
    assert.equal(incMetrics.totalInputTokens, 10787);
    assert.ok(Math.abs(incMetrics.cacheHitRate - 1200 / 10787) < 1e-6);

    // Model matching & long-context pricing
    assert.equal(resolveModelPricing("claude-opus-5-5-high").id, "claude-opus-5.5");
    assert.equal(resolveModelPricing("Gemini 3.8 Flash (Low)").id, "gemini-3.8-flash");
    assert.equal(resolveModelPricing("MODEL_PLACEHOLDER_M999").matched, false);

    const longPro = estimateTokenCost(
        { inputTokens: 250_000, outputTokens: 10_000, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 260_000 },
        "Gemini 3.1 Pro",
        250_000,
    );
    // >200k tier: $4/1M input + $18/1M output = $1.00 + $0.18 = $1.18
    assert.ok(Math.abs(longPro.breakdown.totalCostUsd - 1.18) < 1e-6);

    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(0.00005), "<$0.0001");
    assert.equal(formatUsd(0.0042), "$0.0042");
    assert.equal(formatUsd(0.4966), "$0.497");
    assert.equal(formatUsd(1.342), "$1.34");
    assert.equal(formatHitRate(0.80405), "80.4%");
    assert.equal(formatHitRate(1), "100%");

    const exported = formatChatAsMarkdown({
        id: "c-cost",
        title: "缓存成本测试",
        createdAt: 1700000000000,
        updatedAt: 1700000005000,
        needsContext: false,
        tokenStats: {
            contextUsed: 276229,
            contextSize: 1048576,
            total: agyUsage,
            turns: 1,
            modelName: "Gemini 4 Hydrogen (XHigh)",
            totalCostUsd: hydrogenEst.breakdown.totalCostUsd,
        },
        messages: [{ id: "m1", role: "assistant", text: "ok" }],
    });
    assert.match(exported, /缓存命中 80\.4%/);
    assert.match(exported, /API 估算 \$0\.497/);
});

test("MCP and Skill manager supports global/workspace CRUD, toggling, ACP payload and builtin protection", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "magy-ext-"));
    const homeDir = path.join(root, "home");
    const wsDir = path.join(root, "workspace");
    const customDir = path.join(root, "shared-skills", "team-helper");
    const builtinDir = path.join(homeDir, ".gemini", "antigravity-cli", "builtin", "skills", "core-builtin");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(customDir, { recursive: true });
    fs.mkdirSync(builtinDir, { recursive: true });

    try {
        const paths = { homeDir, workspaceRoots: [wsDir] };

        // 1. MCP global HTTP + workspace stdio CRUD
        await saveMcpServer({
            scope: "global",
            name: "remote-api",
            transport: "http",
            url: "https://mcp.example.com/mcp",
            headers: { Authorization: "Bearer secret" },
            enabled: true,
        }, paths);

        await saveMcpServer({
            scope: "workspace",
            name: "local-db",
            transport: "stdio",
            command: "npx",
            args: ["-y", "db-mcp", "--readonly"],
            env: { DB_HOST: "127.0.0.1" },
            enabled: true,
        }, paths);

        await saveMcpServer({
            scope: "workspace",
            name: "disabled-tool",
            transport: "stdio",
            command: "node",
            args: ["tool.js"],
            enabled: false,
        }, paths);

        let acpServers = await loadWorkspaceAcpMcpServers(paths);
        assert.equal(acpServers.length, 1);
        assert.deepEqual(acpServers[0], {
            name: "local-db",
            command: "npx",
            args: ["-y", "db-mcp", "--readonly"],
            env: [{ name: "DB_HOST", value: "127.0.0.1" }],
        });

        await toggleMcpServer("workspace", "local-db", false, paths);
        acpServers = await loadWorkspaceAcpMcpServers(paths);
        assert.equal(acpServers.length, 0);

        await saveMcpServer({
            originalName: "local-db",
            scope: "workspace",
            name: "local-db-v2",
            transport: "stdio",
            command: "uvx",
            args: ["db-mcp"],
            enabled: true,
        }, paths);
        acpServers = await loadWorkspaceAcpMcpServers(paths);
        assert.equal(acpServers.length, 1);
        assert.equal(acpServers[0].name, "local-db-v2");

        await deleteMcpServer("workspace", "disabled-tool", paths);

        // 2. Skill YAML parsing, creation, toggling, custom skills.json & builtin protection
        assert.equal(normalizeSkillName("  My_Code Reviewer! "), "my-code-reviewer");
        const sampleMd = buildSkillMarkdown("code-reviewer", "Review PRs: check bugs & tests.", "# Steps\n\n1. Inspect diff.");
        const parsedMd = parseSkillMarkdown(sampleMd);
        assert.equal(parsedMd.name, "code-reviewer");
        assert.equal(parsedMd.description, "Review PRs: check bugs & tests.");
        assert.match(parsedMd.body, /1\. Inspect diff\./);

        fs.writeFileSync(
            path.join(customDir, "SKILL.md"),
            "---\nname: team-helper\ndescription: >-\n  Multi-line shared\n  team skill.\n---\n\n# Team\n",
            "utf8",
        );
        fs.mkdirSync(path.join(wsDir, ".agents"), { recursive: true });
        fs.writeFileSync(
            path.join(wsDir, ".agents", "skills.json"),
            JSON.stringify({ entries: [{ path: path.relative(wsDir, path.join(root, "shared-skills")) }] }),
            "utf8",
        );
        fs.writeFileSync(
            path.join(builtinDir, "SKILL.md"),
            "---\nname: core-builtin\ndescription: Built-in skill.\n---\n\n# Core\n",
            "utf8",
        );

        const createdWs = await saveSkill({
            scope: "workspace",
            name: "api_checker",
            description: "Validate OpenAPI specs.",
            content: "# API Checker\n\nRun checks.",
        }, paths);
        assert.equal(createdWs.name, "api-checker");
        assert.equal(createdWs.scope, "workspace");

        const createdGlobal = await saveSkill({
            scope: "global",
            name: "notes-helper",
            description: "Format release notes.",
            content: "# Notes\n\nSummarize commits.",
        }, paths);
        assert.equal(createdGlobal.scope, "global");

        await toggleSkill(createdWs.id, false, paths);
        const state = await loadExtensionsState(paths);
        assert.equal(state.mcpServers.length, 2);
        const disabledSkill = state.skills.find((s) => s.name === "api-checker");
        assert.equal(disabledSkill?.enabled, false);
        assert.ok((disabledSkill?.sizeBytes ?? 0) > 0);
        assert.ok(state.skills.some((s) => s.name === "team-helper" && s.scope === "custom"));
        const builtinSkill = state.skills.find((s) => s.name === "core-builtin" && s.scope === "builtin");
        assert.ok(builtinSkill);

        const detail = await readSkillDetail(createdGlobal.id, paths);
        assert.equal(detail.name, "notes-helper");
        assert.match(detail.content, /Summarize commits\./);

        // Builtin skills cannot be toggled or deleted
        await assert.rejects(() => toggleSkill(builtinSkill.id, false, paths));
        await assert.rejects(() => deleteSkill(builtinSkill.id, paths));

        await deleteSkill(createdGlobal.id, paths);
        const afterDelete = await discoverSkills(paths);
        assert.equal(afterDelete.some((s) => s.name === "notes-helper"), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("ClientTools bounds file reads and terminal output limits while keeping small reads exact", async () => {
    const small = readTextFileSlice("alpha\nbeta\ngamma");
    assert.equal(small.truncated, false);
    assert.equal(small.content, "alpha\nbeta\ngamma");

    const manyLines = Array.from({ length: 750 }, (_, idx) => `line-${idx + 1}`).join("\n");
    const defaultSlice = readTextFileSlice(manyLines);
    assert.equal(defaultSlice.truncated, true);
    assert.match(defaultSlice.content, /^line-1\n/);
    assert.match(defaultSlice.content, /line-600\n/);
    assert.ok(!defaultSlice.content.includes("line-601\n"));
    assert.match(defaultSlice.content, new RegExp(`line: ${DEFAULT_READ_LINE_LIMIT + 1}, limit: ${DEFAULT_READ_LINE_LIMIT}`));

    const nextSlice = readTextFileSlice(manyLines, DEFAULT_READ_LINE_LIMIT + 1, 200);
    assert.equal(nextSlice.truncated, false);
    assert.match(nextSlice.content, /^line-601\n/);
    assert.match(nextSlice.content, /\nline-750$/);

    const clampedLimit = readTextFileSlice(Array.from({ length: 900 }, (_, i) => `r-${i + 1}`).join("\n"), 1, 5000);
    assert.equal(clampedLimit.truncated, true);
    assert.match(clampedLimit.content, new RegExp(`第 1–${MAX_READ_LINE_LIMIT} 行`));

    const longContent = Array.from({ length: 200 }, (_, i) => `L${i + 1}: ` + "x".repeat(400)).join("\n");
    const charCapped = readTextFileSlice(longContent);
    assert.equal(charCapped.truncated, true);
    assert.ok(charCapped.content.length <= MAX_READ_CHARS + 200);
    assert.match(charCapped.content, /单次读取字符上限/);

    assert.equal(resolveTerminalOutputLimit(undefined), DEFAULT_TERMINAL_OUTPUT_BYTES);
    assert.equal(resolveTerminalOutputLimit(10_000_000), MAX_TERMINAL_OUTPUT_BYTES);
    assert.equal(resolveTerminalOutputLimit(256), 1024);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magy-tools-"));
    try {
        const sampleFile = path.join(dir, "sample.txt");
        fs.writeFileSync(sampleFile, manyLines, "utf8");
        const untrusted = new ClientTools(() => [dir], () => false);
        const readRes = await untrusted.handle("fs/read_text_file", { path: sampleFile }) as { content: string };
        assert.match(readRes.content, /line-600/);
        await assert.rejects(() => untrusted.handle("fs/write_text_file", { path: sampleFile, content: "nope" }), /未受信任/);

        const trusted = new ClientTools(() => [dir], () => true);
        await assert.rejects(() => trusted.handle("fs/write_text_file", { path: path.join(dir, "..", "escape.txt"), content: "nope" }), /超出当前工作区/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("continuation skips internal thoughts and applyTurnUsage does not inflate contextUsed", () => {
    const cont = buildContinuation("对话", [
        { role: "thought", text: "内部大段推理 ".repeat(500) },
        { role: "user", text: "修复构建脚本" },
        { role: "assistant", text: "已修改 esbuild.mjs" },
    ]);
    assert.ok(!cont.includes("内部大段推理"));
    assert.match(cont, /已修改 esbuild\.mjs/);

    const chat: ChatRecord = {
        id: "c-stats",
        title: "测试",
        createdAt: 1,
        updatedAt: 1,
        needsContext: false,
        messages: [],
    };
    ensureChatTokenStats(chat);
    // Multi-step turn reports cumulative tokens > 200k, must not falsify contextUsed when usage_update is absent
    applyTurnUsage(chat, {
        inputTokens: 120_000,
        outputTokens: 8_000,
        cachedReadTokens: 600_000,
        cachedWriteTokens: 0,
        thoughtTokens: 4_000,
        totalTokens: 732_000,
    }, { modelName: "Gemini 4 Hydrogen (High)" });
    assert.equal(chat.tokenStats?.contextUsed, 0);
    assert.equal(chat.tokenStats?.total.totalTokens, 732_000);
    assert.equal(chat.tokenStats?.turns, 1);

    applyContextUsage(chat, 84_500, 1_048_576);
    assert.equal(chat.tokenStats?.contextUsed, 84_500);
    assert.equal(chat.tokenStats?.contextSize, 1_048_576);

    assert.equal(toDisplayPath("c:\\repo\\src\\a.ts", ["c:\\repo"]), "src/a.ts");
    const editSummary = formatToolSummary("edit", "Edit", {}, [{ path: "c:\\repo\\src\\a.ts", oldText: "a\nb", newText: "a\nc\nd" }], "", ["c:\\repo"]);
    assert.equal(editSummary.title, "编辑 a.ts");
    assert.equal(editSummary.detail, "+2 -1");

    const longUserMsg = "用户长需求".repeat(1000);
    const longCont = buildContinuation("长对话", [{ role: "user", text: longUserMsg }]);
    assert.ok(longCont.length > 4500 && longCont.length < 7000);

    assert.equal(resolveCompactMilestone(299_999, 1_048_576), null);
    assert.deepEqual(resolveCompactMilestone(300_000, 1_048_576), { key: "tok:300000", threshold: 300_000, label: "300K", severity: "warn" });
    assert.deepEqual(resolveCompactMilestone(620_000, 1_048_576), { key: "tok:600000", threshold: 600_000, label: "600K", severity: "warn" });
    assert.deepEqual(resolveCompactMilestone(910_000, 1_048_576), { key: "tok:900000", threshold: 900_000, label: "900K", severity: "danger" });
    assert.equal(resolveCompactMilestone(100_000, 200_000), null);
    assert.deepEqual(resolveCompactMilestone(125_000, 200_000), { key: "pct:120000", threshold: 120_000, label: "60%", severity: "warn" });
    assert.deepEqual(resolveCompactMilestone(175_000, 200_000), { key: "pct:170000", threshold: 170_000, label: "85%", severity: "danger" });
});

test("applyReplayUpdate and finalizeReplay reconstruct CLI sessions without live timers", () => {
    const chat = createDraftChat({ id: "sess-replay", acpSessionId: "sess-replay", draft: false });
    const roots = ["c:\\Project\\Mine\\mine-demo\\magy"];

    applyReplayUpdate(chat, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "第一句" } }, roots);
    applyReplayUpdate(chat, { sessionUpdate: "user_message_chunk", content: { type: "text", text: " 补充" } }, roots);
    applyReplayUpdate(chat, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "分析代码中" } }, roots);
    applyReplayUpdate(chat, {
        sessionUpdate: "tool_call",
        toolCallId: "call_1",
        name: "run_command",
        args: { CommandLine: "npm run lint" },
        status: "completed",
        kind: "execute",
        title: "Execute npm run lint",
        rawOutput: { exitCode: 0, stdout: "ok" },
    }, roots);
    applyReplayUpdate(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已通过检查" } }, roots);
    applyReplayUpdate(chat, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "第二轮" } }, roots);
    applyReplayUpdate(chat, {
        sessionUpdate: "tool_call",
        toolCallId: "call_2",
        name: "run_command",
        status: "in_progress",
        kind: "execute",
        title: "Interrupted",
    }, roots);
    applyReplayUpdate(chat, { sessionUpdate: "session_info_update", title: "CLI 重建标题" }, roots);
    finalizeReplay(chat);

    assert.equal(chat.title, "CLI 重建标题");
    assert.equal(chat.messages.length, 6);
    assert.equal(chat.messages[0].role, "user");
    assert.equal(chat.messages[0].text, "第一句 补充");
    assert.equal(chat.messages[1].role, "thought");
    assert.equal(chat.messages[1].status, "completed");
    assert.equal(chat.messages[1].startedAt, undefined);
    assert.equal(chat.messages[2].role, "tool");
    assert.equal(chat.messages[2].title, "npm run lint");
    assert.equal(chat.messages[2].status, "completed");
    assert.equal(chat.messages[3].role, "assistant");
    assert.equal(chat.messages[3].text, "已通过检查");
    assert.equal(chat.messages[4].role, "user");
    assert.equal(chat.messages[4].text, "第二轮");
    assert.equal(chat.messages[5].role, "tool");
    assert.equal(chat.messages[5].status, "cancelled");

    const stale = createDraftChat({
        messages: [
            { id: "t1", role: "thought", title: "思考", status: "in_progress", startedAt: 1_000, text: "..." },
            { id: "tool1", role: "tool", title: "运行测试", status: "pending", startedAt: 2_000, text: "" },
        ],
    });
    assert.equal(sanitizeStaleChatRecord(stale, 6_000), true);
    assert.equal(stale.messages[0].status, "cancelled");
    assert.equal(stale.messages[1].status, "cancelled");
});

test("AcpConnection rejects pending request and fires exitHandler when process exits unexpectedly", async () => {
    const conn = new AcpConnection(process.execPath, ["-e", "setTimeout(() => process.exit(1), 60);"], {
        cwd: process.cwd(),
        env: process.env,
    });
    let exitedCode: number | null | undefined;
    let exitFired = false;
    conn.setExitHandler((code) => {
        exitFired = true;
        exitedCode = code;
    });

    await assert.rejects(() => conn.request("session/prompt", { sessionId: "s1", prompt: [] }), /退出|断开|关闭/);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(exitFired, true);
    assert.ok(exitedCode === 1 || exitedCode === null);
    conn.dispose();
});

test("isFileLockedError and summarizeDeleteError classify Windows sharing violations cleanly", () => {
    const winLock = new Error([
        "Matched 1 conversation(s) to delete (1.5 MB on disk):",
        "ID SIZE MODIFIED ROLE TITLE",
        "88ea993c-c30f-4b0c-bcd5-ee96836ef3b5 1.5 MB 2026-12-01 main Git Commit Message Generator",
        "Deleted 0 conversation(s), reclaimed 0 B.",
        "Warning: delete 88ea993c-c30f-4b0c-bcd5-ee96836ef3b5: remove C:\\Users\\test\\.gemini\\antigravity-cli\\conversations\\88ea993c.db: The process cannot access the file because it is being used by another process.",
        "Error: 1 error(s) occurred during delete",
    ].join("\n"));
    assert.equal(isFileLockedError(winLock), true);
    assert.match(summarizeDeleteError(winLock), /^delete 88ea993c-c30f-4b0c-bcd5-ee96836ef3b5:/);
    assert.equal(isFileLockedError("另一个程序正在使用此文件，进程无法访问。"), true);
    assert.equal(isFileLockedError("EBUSY: resource busy or locked"), true);
    assert.equal(isFileLockedError(new Error("permission denied")), false);
    assert.equal(summarizeDeleteError(new Error("Matched 1 conversation(s)\nError: 1 error(s) occurred during delete")), "Matched 1 conversation(s)");
});

test("AcpConnection disposeAndWait waits for child tree exit and suppresses exitHandler", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "magy-dispose-wait-"));
    try {
        const conn = new AcpConnection(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
            cwd: tempDir,
            env: process.env,
        });
        let exitFired = false;
        conn.setExitHandler(() => {
            exitFired = true;
        });
        await conn.disposeAndWait(4000);
        assert.equal(exitFired, false);
        fs.rmSync(tempDir, { recursive: true, force: true });
        assert.equal(fs.existsSync(tempDir), false);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test("estimateTokenCost bases long-context tier on contextUsed and formatChatAsMarkdown reports totalInput", () => {
    const multiStepUnder200k = estimateTokenCost(
        {
            inputTokens: 200_000,
            cachedReadTokens: 1_000_000,
            cachedWriteTokens: 0,
            outputTokens: 10_000,
            thoughtTokens: 4_000,
            totalTokens: 1_210_000,
        },
        "Gemini 3.1 Pro",
        138_000,
    );
    // contextUsed (138k) <= 200k => standard tier ($2 input, $0.2 cachedRead, $12 output) = $0.40 + $0.20 + $0.12 = $0.72
    assert.ok(Math.abs(multiStepUnder200k.breakdown.totalCostUsd - 0.72) < 1e-6);

    const md = formatChatAsMarkdown({
        id: "img-export",
        title: "图片与 Token 导出",
        createdAt: 1700000000000,
        updatedAt: 1700000001000,
        needsContext: false,
        tokenStats: {
            contextUsed: 138_000,
            contextSize: 1_048_576,
            total: {
                inputTokens: 200_000,
                cachedReadTokens: 1_000_000,
                cachedWriteTokens: 0,
                outputTokens: 10_000,
                thoughtTokens: 4_000,
                totalTokens: 1_210_000,
            },
            turns: 1,
            modelName: "Gemini 3.1 Pro",
        },
        messages: [
            {
                id: "u1",
                role: "user",
                text: "看下这张图",
                attachments: [{
                    id: "att-img",
                    kind: "image",
                    fileName: "shot.png",
                    relativePath: "docs/shot.png",
                    languageId: "",
                    startLine: 0,
                    endLine: 0,
                    text: "",
                    mimeType: "image/png",
                    imageData: "AQID",
                    sizeBytes: 3,
                }],
            },
        ],
    });
    assert.match(md, /总输入 1,200,000：新输入 200,000 \+ 缓存 1,000,000/);
    assert.match(md, /> 图片：`docs\/shot\.png`/);
});

test("image attachment helpers validate payloads, build ACP blocks and replay inline images", () => {
    assert.equal(imageMimeFromPath("screen/Test.PNG"), "image/png");
    assert.equal(imageMimeFromPath("photo.jpeg"), "image/jpeg");
    assert.equal(imageMimeFromPath("readme.md"), undefined);

    const parsed = createImageAttachment({
        fileName: "clipboard.jpg",
        mimeType: "image/jpg",
        data: "data:image/jpeg;base64,aGVsbG8=",
    }, "img-1");
    assert.ok(parsed.attachment);
    assert.equal(parsed.attachment.mimeType, "image/jpeg");
    assert.equal(parsed.attachment.imageData, "aGVsbG8=");
    assert.equal(parsed.attachment.sizeBytes, 5);

    assert.match(createImageAttachment({ mimeType: "image/svg+xml", data: "PHN2Zz4=" }, "bad1").error || "", /仅支持/);
    assert.match(createImageAttachment({ mimeType: "image/png", data: "not base64!!" }, "bad2").error || "", /无效/);
    assert.match(createImageAttachment({ mimeType: "image/png", data: "AQID", sizeBytes: 11 * 1024 * 1024 }, "bad3").error || "", /不能超过/);

    const promptText = formatAttachedPrompt("分析问题", [
        parsed.attachment,
        { id: "f1", kind: "file", fileName: "a.ts", relativePath: "src/a.ts", languageId: "", startLine: 0, endLine: 0, text: "" },
    ]);
    assert.equal(promptText, "文件路径 `src/a.ts`\n\n分析问题");

    const blocks = buildPromptContentBlocks(promptText, [parsed.attachment]);
    assert.deepEqual(blocks, [
        { type: "text", text: "文件路径 `src/a.ts`\n\n分析问题" },
        { type: "image", mimeType: "image/jpeg", data: "aGVsbG8=" },
    ]);

    const imageOnly = buildPromptContentBlocks("", [parsed.attachment]);
    assert.deepEqual(imageOnly, [
        { type: "image", mimeType: "image/jpeg", data: "aGVsbG8=" },
    ]);

    assert.deepEqual(
        readPromptCapabilities({ agentCapabilities: { promptCapabilities: { image: true, audio: false, embeddedContext: true } } }),
        { image: true, audio: false, embeddedContext: true },
    );

    const chat = createDraftChat({ id: "replay-img", acpSessionId: "replay-img", draft: false });
    const replayed = applyReplayUpdate(chat, {
        sessionUpdate: "user_message_chunk",
        content: [
            { type: "text", text: "看看报错" },
            { type: "image", mimeType: "image/png", data: "AQID" },
        ],
    }, []);
    assert.equal(replayed.changedMessages.length, 1);
    assert.equal(chat.messages[0].text, "看看报错");
    assert.equal(chat.messages[0].attachments?.length, 1);
    assert.equal(chat.messages[0].attachments?.[0].kind, "image");
    assert.equal(chat.messages[0].attachments?.[0].imageData, "AQID");
});

test("outputDetail settings normalize cleanly and control thought visibility and tool collapse across tiers", () => {
    assert.equal(normalizeOutputDetail(undefined), "standard");
    assert.equal(normalizeOutputDetail("UNKNOWN"), "standard");
    assert.equal(normalizeOutputDetail(" Concise "), "concise");
    assert.equal(normalizeOutputDetail("DETAILED"), "detailed");
    assert.equal(normalizeOutputDetail("verbose"), "verbose");
    assert.equal(describeOutputDetail("standard").label, "标准");

    // Only concise hides non-failed thoughts
    assert.equal(shouldHideMessageForDetail({ role: "thought", status: "completed" }, "concise"), true);
    assert.equal(shouldHideMessageForDetail({ role: "thought", status: "in_progress" }, "concise"), true);
    assert.equal(shouldHideMessageForDetail({ role: "thought", status: "failed" }, "concise"), false);
    assert.equal(shouldHideMessageForDetail({ role: "tool", status: "completed" }, "concise"), false);
    assert.equal(shouldHideMessageForDetail({ role: "thought", status: "completed" }, "standard"), false);

    // concise & standard collapse both active and completed tools/thoughts, expanding only failures
    for (const tier of ["concise", "standard"] as const) {
        assert.equal(resolveDetailsDefaultOpen({ detail: tier, role: "tool", kind: "read", status: "in_progress", hasDiffs: false, hasBody: true }), false);
        assert.equal(resolveDetailsDefaultOpen({ detail: tier, role: "tool", kind: "edit", status: "completed", hasDiffs: true, hasBody: true }), false);
        assert.equal(resolveDetailsDefaultOpen({ detail: tier, role: "thought", kind: "", status: "in_progress", hasDiffs: false, hasBody: true }), false);
        assert.equal(resolveDetailsDefaultOpen({ detail: tier, role: "tool", kind: "execute", status: "failed", hasDiffs: false, hasBody: true }), true);
    }

    // detailed expands active steps and retains completed edits/diffs while folding reads
    assert.equal(resolveDetailsDefaultOpen({ detail: "detailed", role: "tool", kind: "read", status: "in_progress", hasDiffs: false, hasBody: true }), true);
    assert.equal(resolveDetailsDefaultOpen({ detail: "detailed", role: "tool", kind: "read", status: "completed", hasDiffs: false, hasBody: true }), false);
    assert.equal(resolveDetailsDefaultOpen({ detail: "detailed", role: "tool", kind: "edit", status: "completed", hasDiffs: true, hasBody: true }), true);
    assert.equal(resolveDetailsDefaultOpen({ detail: "detailed", role: "thought", kind: "", status: "completed", hasDiffs: false, hasBody: true }), false);

    // verbose expands thoughts and all non-empty tool cards while keeping empty cards collapsed
    assert.equal(resolveDetailsDefaultOpen({ detail: "verbose", role: "thought", kind: "", status: "completed", hasDiffs: false, hasBody: true }), true);
    assert.equal(resolveDetailsDefaultOpen({ detail: "verbose", role: "tool", kind: "read", status: "completed", hasDiffs: false, hasBody: true }), true);
    assert.equal(resolveDetailsDefaultOpen({ detail: "verbose", role: "tool", kind: "read", status: "completed", hasDiffs: false, hasBody: false }), false);
});


test("file reads always advance beyond a partial oversized line and retain later lines", () => {
    const large = "x".repeat(MAX_READ_CHARS * 2);
    const single = readTextFileSlice(large);
    assert.equal(single.truncated, true);
    assert.equal(single.content.split("\n\n")[0].length, MAX_READ_CHARS);
    assert.doesNotMatch(single.content, /line: /);
    assert.match(single.content, /字符范围/);
    const file = ["", large, "tail"].join("\n");
    assert.match(readTextFileSlice(file).content, /line: 2,/);
    assert.match(readTextFileSlice(file, 2).content, /line: 3,/);
    assert.deepEqual(readTextFileSlice(file, 3), { content: "tail", truncated: false });
    assert.deepEqual(readTextFileSlice("x".repeat(MAX_READ_CHARS)).truncated, false);
});

test("attachment budget includes serialized selection and path overhead, independently of ACP images", () => {
    const item = { id: "1", fileName: "a.ts", relativePath: "a.ts", languageId: "ts", startLine: 1, endLine: 1, text: "x".repeat(20_000) };
    const many = Array.from({ length: 8 }, (_, i) => ({ ...item, relativePath: `${i}.ts` }));
    const image = createImageAttachment({ data: "YQ==", mimeType: "image/png" }, "img").attachment!;
    assert.equal(fitsAttachmentTextBudget(many), false);
    assert.equal(fitsAttachmentTextBudget([...many.slice(0, 2), image]), true);
    const file = { ...item, kind: "file" as const, text: "", relativePath: "" };
    file.relativePath = "p".repeat(MAX_ATTACHMENT_TEXT_CHARS - formatAttachedPrompt("", [file]).length);
    assert.equal(formatAttachedPrompt("", [file]).length, MAX_ATTACHMENT_TEXT_CHARS);
    assert.equal(fitsAttachmentTextBudget([file, image]), true);
    assert.equal(fitsAttachmentTextBudget([file, { ...file, kind: "directory", relativePath: "dir" }]), false);
});

test("import seed and recent local history share a strict serialized budget", () => {
    const seed = captureContinuation(Array.from({ length: 25 }, (_, i) => ({ role: "user" as const, text: `${i}:` + "甲".repeat(5200) })));
    const text = buildContinuation("title".repeat(200), [{ role: "assistant", text: "most recent decision" }], DEFAULT_CONTINUATION_BUDGET, seed);
    assert.ok(text.length <= DEFAULT_CONTINUATION_BUDGET);
    assert.match(text, /24:甲/);
    assert.match(text, /most recent decision$/);
    assert.doesNotMatch(text, /## 用户\n0:/);
    assert.equal(buildContinuation("empty", []), "");
});

test("image attachment size is checked from the bytes carried on the wire", () => {
    const data = "A".repeat(Math.ceil((MAX_IMAGE_BYTES + 1) / 3) * 4);
    const result = createImageAttachment({ data, mimeType: "image/png", sizeBytes: 1 }, "oversize");
    assert.match(result.error ?? "", /不能超过/);
});

test("client read observations use actual clipped lines and response length; native read requests stay distinct", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "magy-turn-read-"));
    const file = path.join(root, "sample.txt");
    try {
        fs.writeFileSync(file, ["one", "two", "x".repeat(MAX_READ_CHARS + 1), "four"].join("\n"));
        const observer = new TurnRecorder("one", [], [root], root);
        const tools = new ClientTools(() => [root]);
        let length = 0;
        for (const line of [1, 2, 3, 3, 55]) {
            const reply = await tools.handle("fs/read_text_file", { path: file, line, limit: 12 }, observer) as { content: string };
            length += reply.content.length;
        }
        observer.agentRead("first", file, 1, 4);
        observer.agentRead("first", file);
        observer.agentRead("second", file, 3, 8);
        const turn = observer.finish("session");
        assert.equal(turn.readCount, 5);
        assert.equal(turn.readChars, length);
        assert.deepEqual(turn.reads.map((r) => [r.first, r.last, r.partial, r.repeated]),
            [[1, 2, false, []], [2, 2, false, [[2, 2]]], [3, 3, true, []], [3, 3, true, [[3, 3]]], [55, 54, false, []]]);
        assert.deepEqual(turn.agentReads.map((r) => r.repeated), [[], [[3, 4]]]);
    } finally {
        fs.unlinkSync(file);
        fs.rmdirSync(root);
    }
});

test("round-trips exact UTF-8 bytes, guards later disk/editor edits and only removes files this turn created", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "magy-turn-undo-"));
    const old = path.join(root, "old.ts"), fresh = path.join(root, "new.ts");
    const original = "\uFEFF原文\r\n";
    try {
        fs.writeFileSync(old, original);
        const observer = new TurnRecorder("edit", [], [root], root);
        const tools = new ClientTools(() => [root]);
        for (const [file, text] of [[old, "intermediate"], [old, "after"], [fresh, "created"]]) {
            await tools.handle("fs/write_text_file", { path: file, content: text }, observer);
        }
        const turn = observer.finish("one");
        const [a, b] = turn.files.map((file) => file.snapshot!);
        assert.deepEqual(a, { before: original, after: "after" });
        assert.deepEqual(b, { before: null, after: "created" });
        assert.equal(restoreSnapshot(old, a, [root], () => true), false);
        fs.writeFileSync(old, "user work");
        assert.equal(restoreSnapshot(old, a, [root], () => false), false);
        assert.equal(fs.readFileSync(old, "utf8"), "user work");
        fs.writeFileSync(old, "after");
        assert.equal(restoreSnapshot(old, a, [path.join(root, "elsewhere")], () => false), false);
        assert.equal(restoreSnapshot(old, a, [root], () => false), true);
        assert.deepEqual(fs.readFileSync(old), Buffer.from(original));
        assert.equal(restoreSnapshot(fresh, b, [root], () => false), true);
        assert.equal(fs.existsSync(fresh), false);
        assert.doesNotMatch(JSON.stringify(turnView(turn)), /原文|intermediate/);
    } finally {
        for (const file of [old, fresh]) { if (fs.existsSync(file)) { fs.unlinkSync(file); } }
        fs.rmdirSync(root);
    }
});

test("discontinuous edits, large or non-text files and AGY-only diff fragments stay review-only", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "magy-turn-diff-"));
    const file = path.join(root, "a");
    try {
        fs.writeFileSync(file, Buffer.alloc(MAX_SNAPSHOT_BYTES + 1));
        assert.equal(readSnapshot(file, [root]), undefined);
        fs.writeFileSync(file, Buffer.from([0xff, 0xfe]));
        assert.equal(readSnapshot(file, [root]), undefined);
        const rec = new TurnRecorder("edit", [], [root], root);
        rec.write(file, { before: "old", after: "first" });
        rec.write(file, { before: "edited outside", after: "second" });
        rec.report(file, { path: file, oldText: "snippet", newText: "change" });
        rec.report("b", { path: "b", oldText: "snippet2", newText: "change2" });
        const turn = rec.finish("chat");
        assert.deepEqual(turnView(turn).files.map((f) => [f.hasDiff, f.canUndo]), [[true, false], [true, false]]);
    } finally {
        fs.unlinkSync(file);
        fs.rmdirSync(root);
    }
});

test("persistent turn details match the replayed prompt and reply, leaving ambiguous and older history untouched", () => {
    const storage = makeMemoryMemento();
    const journal = new TurnJournal(storage, (error) => { throw error; });
    const make = (reply: string) => {
        const recorder = new TurnRecorder("继续", [], [], ".");
        recorder.answer(reply, { id: "a", role: "assistant", text: reply });
        const turn = recorder.finish("active");
        journal.put(turn);
        return turn.id;
    };
    const first = make("答一"), second = make("答二");
    const chat = createDraftChat({ acpSessionId: "active" });
    for (const [i, answer] of ["早期回答", "答一", "答二"].entries()) {
        chat.messages.push({ id: `${i}u`, role: "user", text: "继续" }, { id: `${i}a`, role: "assistant", text: answer });
    }
    const reload = new TurnJournal(storage, (error) => { throw error; });
    reload.attachReplay(chat);
    assert.deepEqual(chat.messages.filter((m) => m.role === "assistant").map((m) => m.turn?.id), [undefined, first, second]);
    chat.messages[3].turn = undefined;
    chat.messages.push({ id: "4u", role: "user", text: "继续" }, { id: "4a", role: "assistant", text: "答一" });
    reload.attachReplay(chat);
    assert.equal(chat.messages[3].turn, undefined);
    assert.equal(chat.messages[7].turn, undefined);
    reload.delete("active");
    assert.equal(new TurnJournal(storage, (error) => { throw error; }).get("active", second), undefined);
});

test("editable handoff uses confirmed decisions, paths, command exits and pending plan items", () => {
    const chat = createDraftChat({ title: "A", messages: [
        { id: "1", role: "user", text: "修复读取" }, { id: "2", role: "assistant", text: "决定保留换行。" },
        { id: "3", role: "tool", kind: "edit", text: "", diffs: [{ path: "a.ts", oldText: "private source" }] },
        { id: "4", role: "tool", kind: "execute", title: "npm test", detail: "退出 1", text: "private log" },
        { id: "5", role: "tool", kind: "plan", text: "- [pending] 重跑测试" },
        { id: "6", role: "user", text: "queued request" }, { id: "7", role: "thought", text: "private thought" },
    ] });
    const text = buildHandoff(chat, (m) => m.id !== "6");
    for (const expected of ["修复读取", "决定保留换行", "a.ts", "npm test（退出 1）", "重跑测试"]) { assert.ok(text.includes(expected)); }
    assert.doesNotMatch(text, /private|queued request/);
});
