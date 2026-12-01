import { randomUUID } from "node:crypto";
import { contentText, extractContentImages, extractDiffs } from "../acp/content";
import { asRecord, clip } from "../util";
import { createImageAttachment } from "./prompt";
import { blankMessage, sanitizeStaleChatRecord } from "./store";
import { applyContextUsage } from "./tokenStats";
import { formatToolSummary, inferToolKind, toDisplayPath, toolBody } from "./toolFormat";
import type { ChatRecord, CodeAttachment, StoredMessage } from "./types";

export interface AppliedUpdate {
    changedMessages: StoredMessage[];
    metaChanged: boolean;
}

/** Finalizes any open `thought` entries on a chat record. */
export function finalizeThoughts(
    chat: ChatRecord,
    status: "completed" | "cancelled" | "failed" = "completed",
    now = Date.now(),
): StoredMessage[] {
    const changed: StoredMessage[] = [];
    for (const message of chat.messages) {
        if (message.role === "thought" && (message.status === "in_progress" || message.status === "pending")) {
            message.status = status;
            if (!message.finishedAt && message.startedAt) {
                message.finishedAt = now;
            }
            changed.push(message);
        }
    }
    return changed;
}

/** Normalizes and applies an ACP `tool_call` / `tool_call_update` payload onto `chat`. */
export function applyToolUpdate(
    chat: ChatRecord,
    update: Record<string, unknown>,
    fresh: boolean,
    workspaceRoots: readonly string[],
    replaying = false,
): StoredMessage {
    const toolCallId = String(update.toolCallId ?? randomUUID());
    const id = `tool:${toolCallId}`;
    const existing = chat.messages.find((item) => item.id === id);
    const rawTitle = typeof update.title === "string" && update.title.trim() ? update.title.trim() : undefined;
    const nextStatus = typeof update.status === "string" ? update.status : (existing?.status ?? (fresh ? "in_progress" : undefined));
    const rawInput = update.rawInput !== undefined ? update.rawInput : update.args;
    const normalizedUpdate = rawInput !== update.rawInput ? { ...update, rawInput } : update;
    const diffs = extractDiffs(update.content);
    const finalDiffs = diffs.length ? diffs.map((d) => ({ ...d, path: toDisplayPath(d.path, workspaceRoots) })) : existing?.diffs;
    const body = toolBody(normalizedUpdate, finalDiffs, workspaceRoots);
    const mergedText = body.hasBody || fresh ? clip(body.text, 20000) : existing?.text ?? "";
    const kind = inferToolKind(update, existing?.kind, rawTitle, finalDiffs, mergedText);
    const formatted = formatToolSummary(
        kind,
        rawTitle ?? existing?.title ?? String(update.name ?? "工具"),
        rawInput,
        finalDiffs,
        mergedText,
        workspaceRoots,
        existing,
        body.exitCode,
    );
    const now = Date.now();
    const startedAt = replaying ? existing?.startedAt : (existing?.startedAt ?? now);
    const finished = nextStatus === "completed" || nextStatus === "failed" || nextStatus === "cancelled";
    const finishedAt = replaying
        ? existing?.finishedAt
        : (finished ? (existing?.finishedAt ?? now) : undefined);
    const message: StoredMessage = {
        id,
        role: "tool",
        kind,
        title: formatted.title,
        detail: formatted.detail,
        filePath: formatted.filePath ?? existing?.filePath,
        line: formatted.line ?? existing?.line,
        status: nextStatus,
        diffs: finalDiffs,
        startedAt,
        finishedAt,
        text: formatted.text,
    };
    const index = chat.messages.findIndex((item) => item.id === id);
    if (index >= 0) {
        chat.messages[index] = { ...chat.messages[index], ...message };
        return chat.messages[index];
    }
    chat.messages.push(message);
    return message;
}

/** Applies one `session/update` payload emitted during ACP `session/load` replay. */
export function applyReplayUpdate(
    chat: ChatRecord,
    params: unknown,
    workspaceRoots: readonly string[],
): AppliedUpdate {
    const envelope = asRecord(params);
    const update = asRecord(envelope.update ?? envelope);
    const kind = String(update.sessionUpdate ?? "");
    const changedMessages: StoredMessage[] = [];
    let metaChanged = false;

    if (kind === "user_message_chunk") {
        const inlineImages = extractContentImages(update.content);
        const rawBlocks = Array.isArray(update.content) ? update.content : [update.content];
        const filteredTextContent = inlineImages.length
            ? rawBlocks.filter((item) => {
                const r = asRecord(item);
                return !(r.type === "image" && typeof r.data === "string" && r.data.trim());
            })
            : update.content;
        const chunk = contentText(filteredTextContent);
        const replayedAttachments: CodeAttachment[] = [];
        for (const img of inlineImages) {
            const built = createImageAttachment({ mimeType: img.mimeType, data: img.data }, randomUUID());
            if (built.attachment) {
                replayedAttachments.push(built.attachment);
            }
        }
        if (chunk || replayedAttachments.length) {
            finalizeThoughts(chat, "completed");
            const last = chat.messages.at(-1);
            if (last && last.role === "user" && !last.imported) {
                if (chunk) {
                    last.text += chunk;
                }
                if (replayedAttachments.length) {
                    last.attachments = [...(last.attachments ?? []), ...replayedAttachments];
                }
                changedMessages.push(last);
            } else {
                const msg = blankMessage("user", chunk, replayedAttachments.length ? { attachments: replayedAttachments } : undefined);
                chat.messages.push(msg);
                changedMessages.push(msg);
            }
        }
    } else if (kind === "agent_thought_chunk") {
        const chunk = contentText(update.content);
        if (chunk) {
            const last = chat.messages.at(-1);
            if (last && last.role === "thought" && last.status !== "completed") {
                last.text += chunk;
                changedMessages.push(last);
            } else {
                changedMessages.push(...finalizeThoughts(chat, "completed"));
                const msg = blankMessage("thought", chunk, { title: "思考", status: "in_progress" });
                chat.messages.push(msg);
                changedMessages.push(msg);
            }
        }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
        if (kind === "tool_call") {
            changedMessages.push(...finalizeThoughts(chat, "completed"));
        }
        changedMessages.push(applyToolUpdate(chat, update, kind === "tool_call", workspaceRoots, true));
    } else if (kind === "agent_message_chunk") {
        const chunk = contentText(update.content);
        if (chunk) {
            changedMessages.push(...finalizeThoughts(chat, "completed"));
            const last = chat.messages.at(-1);
            if (last && last.role === "assistant") {
                last.text += chunk;
                changedMessages.push(last);
            } else {
                const msg = blankMessage("assistant", chunk);
                chat.messages.push(msg);
                changedMessages.push(msg);
            }
        }
    } else if (kind === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
        chat.title = update.title.trim();
        metaChanged = true;
    } else if (kind === "usage_update") {
        if (typeof update.used === "number" && typeof update.size === "number" && update.size > 0) {
            applyContextUsage(chat, update.used, update.size);
            metaChanged = true;
        }
    }

    return { changedMessages, metaChanged };
}

/** Finalizes open replay thoughts/tools after ACP `session/load` resolves cleanly. */
export function finalizeReplay(chat: ChatRecord): void {
    finalizeThoughts(chat, "completed");
    sanitizeStaleChatRecord(chat);
}
