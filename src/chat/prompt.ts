import * as path from "node:path";
import type { CodeAttachment, ImageAttachmentInput } from "./types";

export const MAX_ATTACHMENT_TEXT_CHARS = 48_000;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_ATTACHMENTS = 8;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
};

const SUPPORTED_IMAGE_MIMES = new Set<string>(Object.values(IMAGE_MIME_BY_EXT));

export type PromptContentBlock =
    | { type: "text"; text: string }
    | { type: "image"; mimeType: string; data: string };

export function displayLineRange(startLine: number, endLine: number, endCharacter: number): { startLine: number; endLine: number } {
    const start = startLine + 1;
    const end = endCharacter === 0 ? Math.max(start, endLine) : endLine + 1;
    return { startLine: start, endLine: Math.max(start, end) };
}

/** Infers a supported image MIME type from a local file extension, or returns `undefined`. */
export function imageMimeFromPath(filePath: string): string | undefined {
    const ext = path.extname(filePath).toLowerCase();
    return IMAGE_MIME_BY_EXT[ext];
}

/** Normalizes and validates an image MIME type against ACP vision-supported formats. */
export function normalizeImageMime(rawMime: string): string | undefined {
    const base = String(rawMime || "").split(";")[0].trim().toLowerCase();
    const mapped = base === "image/jpg" ? "image/jpeg" : base;
    return SUPPORTED_IMAGE_MIMES.has(mapped) ? mapped : undefined;
}

/** Computes decoded byte count from a standard base64 string without padding inflation. */
export function imageByteSizeFromBase64(base64: string): number {
    const clean = base64.replace(/\s+/g, "");
    if (!clean) {
        return 0;
    }
    const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** Validates and constructs a `CodeAttachment` (`kind: "image"`) from raw input or data URL. */
export function createImageAttachment(
    input: ImageAttachmentInput,
    id: string,
): { attachment?: CodeAttachment; error?: string } {
    const rawData = String(input.data || "").trim();
    let rawMime = String(input.mimeType || "");
    let base64 = rawData;

    const dataUrlMatch = /^data:([^;,]+);base64,(.+)$/is.exec(rawData);
    if (dataUrlMatch) {
        if (!rawMime) {
            rawMime = dataUrlMatch[1];
        }
        base64 = dataUrlMatch[2];
    }

    const mimeType = normalizeImageMime(rawMime);
    if (!mimeType) {
        return { error: "仅支持 PNG、JPEG、WebP 或 GIF 格式的图片" };
    }

    const compactBase64 = base64.replace(/\s+/g, "");
    if (!compactBase64 || !/^[A-Za-z0-9+/]+=*$/.test(compactBase64)) {
        return { error: "图片编码无效，无法读取" };
    }

    const sizeBytes = imageByteSizeFromBase64(compactBase64);
    if (sizeBytes <= 0) {
        return { error: "图片内容为空" };
    }
    if (sizeBytes > MAX_IMAGE_BYTES || (input.sizeBytes ?? 0) > MAX_IMAGE_BYTES) {
        return { error: `单张图片不能超过 ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB` };
    }

    const relativePath = typeof input.relativePath === "string" ? input.relativePath.replace(/\\/g, "/").trim() : "";
    const rawName = typeof input.fileName === "string" ? input.fileName.trim() : "";
    const fallbackExt = mimeType === "image/jpeg" ? "jpg" : mimeType.slice("image/".length);
    const fileName = rawName || (relativePath ? path.posix.basename(relativePath) : `图片.${fallbackExt}`);

    return {
        attachment: {
            id,
            kind: "image",
            fileName,
            relativePath,
            languageId: "",
            startLine: 0,
            endLine: 0,
            text: "",
            mimeType,
            imageData: compactBase64,
            sizeBytes,
        },
    };
}

function formatTextAttachment(item: CodeAttachment): string {
    if (item.kind === "directory") {
        return `目录路径 \`${item.relativePath}\``;
    }
    if (item.kind === "file" || (!item.startLine && !item.text)) {
        return `文件路径 \`${item.relativePath}\``;
    }
    const range = item.startLine === item.endLine ? `第 ${item.startLine} 行` : `第 ${item.startLine}–${item.endLine} 行`;
    const language = item.languageId && item.languageId !== "plaintext" ? item.languageId : "";
    return `文件 \`${item.relativePath}\` ${range}\n\`\`\`${language}\n${item.text.replace(/\s+$/, "")}\n\`\`\``;
}

/** Counts the actual serialized text (including paths, fences and separators). Images are separate ACP blocks. */
export function fitsAttachmentTextBudget(attachments: readonly CodeAttachment[]): boolean {
    let chars = 0;
    for (const item of attachments) {
        if (item.kind === "image") {
            continue;
        }
        chars += (chars ? 2 : 0) + formatTextAttachment(item).length;
        if (chars > MAX_ATTACHMENT_TEXT_CHARS) {
            return false;
        }
    }
    return true;
}

export function formatAttachedPrompt(text: string, attachments: readonly CodeAttachment[]): string {
    const body = text.trim();
    const blocks = attachments.filter((item) => item.kind !== "image").map(formatTextAttachment).join("\n\n");
    if (!blocks) {
        return body;
    }
    return body ? `${blocks}\n\n${body}` : blocks;
}

/** Builds ACP `session/prompt` content blocks with text context and attached images. */
export function buildPromptContentBlocks(promptText: string, attachments: readonly CodeAttachment[]): PromptContentBlock[] {
    const blocks: PromptContentBlock[] = [];
    const trimmed = promptText.trim();
    if (trimmed) {
        blocks.push({ type: "text", text: promptText });
    }
    for (const item of attachments) {
        if (item.kind === "image" && item.mimeType && item.imageData) {
            blocks.push({
                type: "image",
                mimeType: item.mimeType,
                data: item.imageData,
            });
        }
    }
    if (!blocks.length) {
        blocks.push({ type: "text", text: promptText });
    }
    return blocks;
}
