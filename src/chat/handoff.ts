import { clip } from "../util";
import type { ChatRecord, StoredMessage } from "./types";

export const MAX_HANDOFF_CHARS = 24_000;

/** Build a small, editable handoff from local evidence without another model request. */
export function buildHandoff(chat: ChatRecord, delivered: (m: StoredMessage) => boolean): string {
    const messages = chat.messages.filter(delivered);
    const latest = (role: StoredMessage["role"]) => messages.filter((m) => m.role === role).at(-1);
    const files = new Set<string>();
    const checks: string[] = [], decisions: string[] = [], pending: string[] = [];
    for (const message of messages) {
        for (const file of message.turn?.files ?? []) { files.add(file.path); }
        for (const diff of message.diffs ?? []) { files.add(diff.path); }
        if (message.kind === "execute" && /\b(test|lint|compile|build|check|pytest|tsc|jest|vitest|mocha)\b|测试|验证/i.test(message.title ?? "")) {
            const status = message.detail || (message.status === "failed" ? "执行失败" : "未记录退出码");
            checks.push(`${clip(message.title ?? "验证命令", 160)}（${status}）`);
        }
        if (message.role === "assistant") {
            for (const line of message.text.split(/\r?\n/)) {
                if (/决定|采用|选用|约定|保留|decided|we chose/i.test(line)) { decisions.push(clip(line.trim(), 250)); }
            }
        }
    }
    const plan = messages.filter((m) => m.kind === "plan").at(-1);
    for (const line of plan?.text.split(/\r?\n/) ?? []) {
        if (/\[(pending|in_progress|todo|blocked)\]/i.test(line)) { pending.push(line.replace(/^-\s*/, "")); }
    }
    const reply = latest("assistant")?.text.trim() ?? "";
    for (const line of reply.split(/\r?\n/)) {
        if (/尚需|待办|待验证|下一步|仍需|剩余|TODO\b|next step/i.test(line)) { pending.push(clip(line.trim(), 250)); }
    }
    const bullets = (items: string[], count: number, fallback: string) => {
        const recent = [...new Set(items)].slice(-count);
        return recent.length ? recent.map((item) => `- ${item}`).join("\n") : fallback;
    };
    const request = latest("user")?.text.split("\n\n# 当前请求\n").at(-1)?.trim();
    return [`# 交接摘要 · ${clip(chat.title, 100)}`, "## 最近请求", request ? clip(request, 900) : "待补充。",
        "## 已做决定", bullets(decisions, 6, "未找到明确的决策记录，可在此补充。"),
        "## 最近回复摘录", reply ? clip(reply, 1400) : "暂无回复。",
        "## 改动文件", bullets([...files], 24, "暂无可追踪的文件改动。"),
        "## 验证结果", bullets(checks, 8, "暂无可核对的验证命令记录。"),
        "## 剩余工作", bullets(pending, 8, "请补充下一步任务。"),
    ].join("\n\n");
}
