import { buildContinuation } from "../cursor/parse";
import { buildPromptContentBlocks, formatAttachedPrompt } from "./prompt";
import type { ChatRecord, CodeAttachment, PromptPreview, StoredMessage } from "./types";

/** The preview and the wire request use the same selection fences, path text, history and image filtering. */
export function preparePrompt(chat: ChatRecord | undefined, text: string, attachments: readonly CodeAttachment[],
    historyMode: PromptPreview["historyMode"], delivered: (message: StoredMessage) => boolean) {
    const body = formatAttachedPrompt(text, attachments);
    let history = "";
    if (chat && historyMode !== "none") {
        const messages = chat.messages.filter((m) => !m.imported && m.role !== "system" && delivered(m));
        history = buildContinuation(chat.importedHistory?.title ?? "", messages, undefined, chat.importedHistory);
    }
    const full = history ? `${history}\n\n# 当前请求\n${body || "请查看附带的图片。"}` : body;
    const preview: PromptPreview = { body, history,
        historyMode: history ? historyMode : "none",
        attachments: attachments.map((a) => ({ id: a.id, kind: a.kind ?? "selection", name: a.relativePath || a.fileName, sizeBytes: a.sizeBytes })),
    };
    return { preview, full, blocks: buildPromptContentBlocks(full, attachments) };
}
