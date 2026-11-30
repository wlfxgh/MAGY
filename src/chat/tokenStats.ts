import { emptyTokenUsage, mergeTokenUsage } from "../acp/content";
import { emptyCostBreakdown, estimateTokenCost, mergeCostBreakdown } from "./pricing";
import type { ChatRecord, ChatTokenStats, TokenUsage } from "./types";

/** Ensures `chat.tokenStats` is initialized with default counters. */
export function ensureChatTokenStats(chat: ChatRecord): ChatTokenStats {
    if (!chat.tokenStats) {
        chat.tokenStats = {
            contextUsed: 0,
            contextSize: 0,
            total: emptyTokenUsage(),
            turns: 0,
        };
    }
    return chat.tokenStats;
}

/** Updates active context window occupancy reported by ACP `usage_update`. */
export function applyContextUsage(chat: ChatRecord, used: number, size: number, now = Date.now()): ChatTokenStats {
    const stats = ensureChatTokenStats(chat);
    stats.contextUsed = Math.max(0, Math.round(used));
    stats.contextSize = Math.max(0, Math.round(size));
    stats.updatedAt = now;
    return stats;
}

/** Records per-turn cumulative token consumption and estimated API cost without inflating `contextUsed`. */
export function applyTurnUsage(
    chat: ChatRecord,
    turnUsage: TokenUsage,
    model: { modelId?: string; modelName?: string },
    now = Date.now(),
): ChatTokenStats {
    const stats = ensureChatTokenStats(chat);
    const modelHint = model.modelName || model.modelId || stats.modelName || stats.modelId;
    if (stats.turns > 0 && stats.totalCostUsd === undefined && stats.total.totalTokens > 0) {
        const legacy = estimateTokenCost(stats.total, modelHint, stats.contextUsed);
        stats.totalCostUsd = legacy.breakdown.totalCostUsd;
        stats.savedCostUsd = legacy.breakdown.savedCostUsd;
        stats.costBreakdown = legacy.breakdown;
    }
    stats.total = mergeTokenUsage(stats.total, turnUsage);
    stats.lastTurn = turnUsage;
    stats.turns += 1;
    // Note: Do not fall back stats.contextUsed to turnUsage.totalTokens because ACP turn totals
    // sum across every internal tool-call step rather than representing the single-turn context window.
    const turnCost = estimateTokenCost(turnUsage, modelHint, stats.contextUsed);
    stats.modelId = model.modelId ?? stats.modelId;
    stats.modelName = model.modelName ?? stats.modelName;
    stats.lastTurnCostUsd = turnCost.breakdown.totalCostUsd;
    stats.totalCostUsd = (stats.totalCostUsd ?? 0) + turnCost.breakdown.totalCostUsd;
    stats.savedCostUsd = (stats.savedCostUsd ?? 0) + turnCost.breakdown.savedCostUsd;
    stats.costBreakdown = mergeCostBreakdown(stats.costBreakdown ?? emptyCostBreakdown(), turnCost.breakdown);
    stats.updatedAt = now;
    return stats;
}
