import type { OutputDetailLevel, StoredMessage } from "./types";

export interface OutputDetailOption {
    value: OutputDetailLevel;
    label: string;
    description: string;
}

export const DEFAULT_OUTPUT_DETAIL: OutputDetailLevel = "standard";

export const OUTPUT_DETAIL_OPTIONS: readonly OutputDetailOption[] = [
    {
        value: "concise",
        label: "简洁",
        description: "隐藏思考过程，工具调用全部默认折叠并精简展示",
    },
    {
        value: "standard",
        label: "标准",
        description: "思考与工具默认折叠（含执行中），点击可按需展开",
    },
    {
        value: "detailed",
        label: "详细",
        description: "执行中自动展开，完成后保留代码改动 Diff 与失败详情",
    },
    {
        value: "verbose",
        label: "完整",
        description: "始终默认展开全部思考过程与工具调用明细",
    },
];

const OUTPUT_DETAIL_SET = new Set<OutputDetailLevel>(["concise", "standard", "detailed", "verbose"]);

/** Normalizes arbitrary config values to a supported `OutputDetailLevel`. */
export function normalizeOutputDetail(value: unknown): OutputDetailLevel {
    if (typeof value === "string") {
        const normalized = value.trim().toLowerCase() as OutputDetailLevel;
        if (OUTPUT_DETAIL_SET.has(normalized)) {
            return normalized;
        }
    }
    return DEFAULT_OUTPUT_DETAIL;
}

/** Returns user-facing label and description metadata for a detail level. */
export function describeOutputDetail(level: OutputDetailLevel): OutputDetailOption {
    return OUTPUT_DETAIL_OPTIONS.find((item) => item.value === level) ?? OUTPUT_DETAIL_OPTIONS[1];
}

/** Returns whether a non-failed message row should be omitted in the current verbosity mode. */
export function shouldHideMessageForDetail(message: Pick<StoredMessage, "role" | "status">, detail: OutputDetailLevel): boolean {
    if (detail !== "concise") {
        return false;
    }
    return message.role === "thought" && message.status !== "failed";
}

/** Computes the default `<details>.open` state for a `tool` or `thought` card. */
export function resolveDetailsDefaultOpen(params: {
    detail: OutputDetailLevel;
    role: StoredMessage["role"];
    kind: string;
    status: string;
    hasDiffs: boolean;
    hasBody: boolean;
}): boolean {
    const { detail, role, kind, status, hasDiffs, hasBody } = params;
    const isActive = status === "in_progress" || status === "pending";
    const isFailed = status === "failed";
    if (!hasBody) {
        return false;
    }
    if (isFailed) {
        return true;
    }
    switch (detail) {
        case "concise":
        case "standard":
            return false;
        case "detailed":
            if (isActive) {
                return true;
            }
            return role === "tool" && (kind === "edit" || hasDiffs);
        case "verbose":
            return true;
    }
}
