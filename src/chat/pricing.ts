import type { TokenCostBreakdown, TokenUsage } from "./types";

export interface ModelPricingProfile {
    id: string;
    label: string;
    inputPer1M: number;
    outputPer1M: number;
    cachedReadPer1M: number;
    cachedWritePer1M: number;
    longContextThreshold?: number;
    longInputPer1M?: number;
    longOutputPer1M?: number;
    longCachedReadPer1M?: number;
    longCachedWritePer1M?: number;
    matched: boolean;
}

export interface CacheMetrics {
    uncachedInputTokens: number;
    cachedReadTokens: number;
    cachedWriteTokens: number;
    totalInputTokens: number;
    outputTokens: number;
    billableOutputTokens: number;
    cacheHitRate: number;
}

export interface TokenCostEstimate {
    pricing: ModelPricingProfile;
    cache: CacheMetrics;
    breakdown: TokenCostBreakdown;
}

interface PricingRule {
    test: (norm: string) => boolean;
    profile: Omit<ModelPricingProfile, "matched">;
}

const PRICING_RULES: PricingRule[] = [
    {
        test: (n) => /gemini\s*4\s*hydrogen|\bhydrogen\b/.test(n),
        profile: {
            id: "gemini-4-hydrogen",
            label: "Gemini 4 Hydrogen",
            inputPer1M: 1.5,
            outputPer1M: 7.5,
            cachedReadPer1M: 0.075,
            cachedWritePer1M: 1.5,
        },
    },
    {
        test: (n) => /gemini\s*4\s*neon|orchestrator\s*neon|\bneon\b/.test(n),
        profile: {
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            inputPer1M: 3.0,
            outputPer1M: 15.0,
            cachedReadPer1M: 0.15,
            cachedWritePer1M: 3.0,
        },
    },
    {
        test: (n) => /gemini\s*4\s*(?:carbon|argon)|\b(?:carbon|argon|orchestrator)\b/.test(n),
        profile: {
            id: "gemini-4-pro",
            label: "Gemini 4 Carbon/Argon",
            inputPer1M: 4.0,
            outputPer1M: 20.0,
            cachedReadPer1M: 0.2,
            cachedWritePer1M: 4.0,
        },
    },
    {
        test: (n) => /gemini\s*3\.8\s*flash|3\.8\s*flash/.test(n),
        profile: {
            id: "gemini-3.8-flash",
            label: "Gemini 3.8 Flash",
            inputPer1M: 0.75,
            outputPer1M: 3.75,
            cachedReadPer1M: 0.075,
            cachedWritePer1M: 0.75,
        },
    },
    {
        test: (n) => /gemini\s*2\.5\s*flash|2\.5\s*flash/.test(n),
        profile: {
            id: "gemini-2.5-flash",
            label: "Gemini 2.5 Flash",
            inputPer1M: 0.3,
            outputPer1M: 2.5,
            cachedReadPer1M: 0.03,
            cachedWritePer1M: 0.3,
        },
    },
    {
        test: (n) => /gemini\s*2\.5\s*pro|2\.5\s*pro/.test(n),
        profile: {
            id: "gemini-2.5-pro",
            label: "Gemini 2.5 Pro",
            inputPer1M: 1.25,
            outputPer1M: 10.0,
            cachedReadPer1M: 0.125,
            cachedWritePer1M: 1.25,
            longContextThreshold: 200_000,
            longInputPer1M: 2.5,
            longOutputPer1M: 15.0,
            longCachedReadPer1M: 0.25,
            longCachedWritePer1M: 2.5,
        },
    },
    {
        test: (n) => /gemini\s*3(?:\.\d+)?\s*pro/.test(n),
        profile: {
            id: "gemini-3-pro",
            label: "Gemini 3 Pro",
            inputPer1M: 2.0,
            outputPer1M: 12.0,
            cachedReadPer1M: 0.2,
            cachedWritePer1M: 2.0,
            longContextThreshold: 200_000,
            longInputPer1M: 4.0,
            longOutputPer1M: 18.0,
            longCachedReadPer1M: 0.4,
            longCachedWritePer1M: 4.0,
        },
    },
    {
        test: (n) => /claude\s*opus\s*5\.5|\bopus\s*5\.5/.test(n),
        profile: {
            id: "claude-opus-5.5",
            label: "Claude Opus 5.5",
            inputPer1M: 4.0,
            outputPer1M: 20.0,
            cachedReadPer1M: 0.2,
            cachedWritePer1M: 5.0,
        },
    },
    {
        test: (n) => /claude\s*opus|\bopus\b/.test(n),
        profile: {
            id: "claude-opus",
            label: "Claude Opus",
            inputPer1M: 5.0,
            outputPer1M: 25.0,
            cachedReadPer1M: 0.5,
            cachedWritePer1M: 6.25,
        },
    },
    {
        test: (n) => /claude\s*sonnet\s*5|\bsonnet\s*5/.test(n),
        profile: {
            id: "claude-sonnet-5.5",
            label: "Claude Sonnet 5.5",
            inputPer1M: 2.0,
            outputPer1M: 10.0,
            cachedReadPer1M: 0.1,
            cachedWritePer1M: 2.5,
        },
    },
    {
        test: (n) => /claude\s*sonnet|\bsonnet\b/.test(n),
        profile: {
            id: "claude-sonnet",
            label: "Claude Sonnet",
            inputPer1M: 3.0,
            outputPer1M: 15.0,
            cachedReadPer1M: 0.3,
            cachedWritePer1M: 3.75,
        },
    },
    {
        test: (n) => /claude\s*haiku|\bhaiku\b/.test(n),
        profile: {
            id: "claude-haiku",
            label: "Claude Haiku",
            inputPer1M: 1.0,
            outputPer1M: 5.0,
            cachedReadPer1M: 0.1,
            cachedWritePer1M: 1.25,
        },
    },
    {
        test: (n) => /gpt\s*oss/.test(n),
        profile: {
            id: "gpt-oss-120b",
            label: "GPT-OSS 120B",
            inputPer1M: 0.15,
            outputPer1M: 0.6,
            cachedReadPer1M: 0.075,
            cachedWritePer1M: 0.15,
        },
    },
    {
        test: (n) => /\bflash\b/.test(n),
        profile: {
            id: "gemini-flash",
            label: "Gemini Flash",
            inputPer1M: 0.75,
            outputPer1M: 3.75,
            cachedReadPer1M: 0.075,
            cachedWritePer1M: 0.75,
        },
    },
    {
        test: (n) => /\bpro\b/.test(n),
        profile: {
            id: "gemini-pro",
            label: "Gemini Pro",
            inputPer1M: 2.0,
            outputPer1M: 12.0,
            cachedReadPer1M: 0.2,
            cachedWritePer1M: 2.0,
        },
    },
];

const DEFAULT_PRICING: ModelPricingProfile = {
    id: "default",
    label: "参考默认费率",
    inputPer1M: 1.5,
    outputPer1M: 7.5,
    cachedReadPer1M: 0.075,
    cachedWritePer1M: 1.5,
    matched: false,
};

/** Resolves an API pricing profile from a model ID or display name. */
export function resolveModelPricing(modelHint?: string): ModelPricingProfile {
    const raw = String(modelHint || "").trim();
    if (!raw) {
        return DEFAULT_PRICING;
    }
    const normalized = raw
        .toLowerCase()
        .replace(/(\d+)-(\d+)/g, "$1.$2")
        .replace(/[_/()-]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    for (const rule of PRICING_RULES) {
        if (rule.test(normalized)) {
            return { ...rule.profile, matched: true };
        }
    }
    return DEFAULT_PRICING;
}

/** Computes cache hit rate and non-overlapping input/output token counts from a TokenUsage snapshot. */
export function computeCacheMetrics(usage: TokenUsage): CacheMetrics {
    const rawInput = Math.max(0, usage.inputTokens || 0);
    const output = Math.max(0, usage.outputTokens || 0);
    const cachedRead = Math.max(0, usage.cachedReadTokens || 0);
    const cachedWrite = Math.max(0, usage.cachedWriteTokens || 0);
    const thought = Math.max(0, usage.thoughtTokens || 0);
    const total = Math.max(0, usage.totalTokens || 0);

    // ACP agents (like agy) report uncached inputTokens separately so totalTokens = input + cachedRead + cachedWrite + output.
    // Some providers (e.g. raw Gemini usageMetadata) include cachedRead inside inputTokens so totalTokens = input + output.
    const additiveTotal = rawInput + cachedRead + cachedWrite + output;
    const inputIncludesCache = total > 0
        && (cachedRead + cachedWrite) > 0
        && (cachedRead + cachedWrite) <= rawInput
        && additiveTotal > total;

    const uncachedInputTokens = inputIncludesCache
        ? Math.max(0, rawInput - cachedRead - cachedWrite)
        : rawInput;
    const totalInputTokens = uncachedInputTokens + cachedRead + cachedWrite;
    const cacheHitRate = totalInputTokens > 0 ? cachedRead / totalInputTokens : 0;

    // Thought tokens are typically already counted in outputTokens when totalTokens == uncachedInput + cached + output.
    const billableOutputTokens = total > 0 && thought > 0 && total >= uncachedInputTokens + cachedRead + cachedWrite + output + thought
        ? output + thought
        : output;

    return {
        uncachedInputTokens,
        cachedReadTokens: cachedRead,
        cachedWriteTokens: cachedWrite,
        totalInputTokens,
        outputTokens: output,
        billableOutputTokens,
        cacheHitRate,
    };
}

/** Estimates API dollar cost and cache savings for a TokenUsage snapshot. */
export function estimateTokenCost(usage: TokenUsage, modelHint?: string, contextUsed?: number): TokenCostEstimate {
    const pricing = resolveModelPricing(modelHint);
    const cache = computeCacheMetrics(usage);

    // Long-context (>200k) rates depend on per-request context window size when known,
    // not cumulative multi-step API input sums reported by ACP.
    const effectiveContext = contextUsed && contextUsed > 0 ? contextUsed : cache.totalInputTokens;
    const isLongContext = Boolean(
        pricing.longContextThreshold
        && effectiveContext > pricing.longContextThreshold,
    );

    const inputRate = isLongContext && pricing.longInputPer1M !== undefined ? pricing.longInputPer1M : pricing.inputPer1M;
    const outputRate = isLongContext && pricing.longOutputPer1M !== undefined ? pricing.longOutputPer1M : pricing.outputPer1M;
    const cachedReadRate = isLongContext && pricing.longCachedReadPer1M !== undefined ? pricing.longCachedReadPer1M : pricing.cachedReadPer1M;
    const cachedWriteRate = isLongContext && pricing.longCachedWritePer1M !== undefined ? pricing.longCachedWritePer1M : pricing.cachedWritePer1M;

    const perMillion = 1_000_000;
    const inputCostUsd = (cache.uncachedInputTokens / perMillion) * inputRate;
    const cachedReadCostUsd = (cache.cachedReadTokens / perMillion) * cachedReadRate;
    const cachedWriteCostUsd = (cache.cachedWriteTokens / perMillion) * cachedWriteRate;
    const outputCostUsd = (cache.billableOutputTokens / perMillion) * outputRate;
    const totalCostUsd = inputCostUsd + cachedReadCostUsd + cachedWriteCostUsd + outputCostUsd;

    const fullPriceForCached = (cache.cachedReadTokens / perMillion) * inputRate;
    const savedCostUsd = Math.max(0, fullPriceForCached - cachedReadCostUsd);

    return {
        pricing,
        cache,
        breakdown: {
            inputCostUsd,
            cachedReadCostUsd,
            cachedWriteCostUsd,
            outputCostUsd,
            totalCostUsd,
            savedCostUsd,
        },
    };
}

export function emptyCostBreakdown(): TokenCostBreakdown {
    return {
        inputCostUsd: 0,
        cachedReadCostUsd: 0,
        cachedWriteCostUsd: 0,
        outputCostUsd: 0,
        totalCostUsd: 0,
        savedCostUsd: 0,
    };
}

export function mergeCostBreakdown(acc: TokenCostBreakdown, turn: TokenCostBreakdown): TokenCostBreakdown {
    return {
        inputCostUsd: acc.inputCostUsd + turn.inputCostUsd,
        cachedReadCostUsd: acc.cachedReadCostUsd + turn.cachedReadCostUsd,
        cachedWriteCostUsd: acc.cachedWriteCostUsd + turn.cachedWriteCostUsd,
        outputCostUsd: acc.outputCostUsd + turn.outputCostUsd,
        totalCostUsd: acc.totalCostUsd + turn.totalCostUsd,
        savedCostUsd: acc.savedCostUsd + turn.savedCostUsd,
    };
}

/** Formats USD cost compactly (e.g. `$0.497`, `$1.34`, `<$0.0001`). */
export function formatUsd(amount: number): string {
    if (!Number.isFinite(amount) || amount <= 0) {
        return "$0.00";
    }
    if (amount < 0.0001) {
        return "<$0.0001";
    }
    if (amount < 0.01) {
        return `$${amount.toFixed(4)}`;
    }
    if (amount < 1) {
        return `$${amount.toFixed(3)}`;
    }
    return `$${amount.toFixed(2)}`;
}

/** Formats cache hit rate (0..1) cleanly as a percentage string. */
export function formatHitRate(rate: number): string {
    if (!Number.isFinite(rate) || rate <= 0) {
        return "0%";
    }
    const pct = Math.min(100, Math.max(0, rate * 100));
    if (pct >= 99.95) {
        return "100%";
    }
    return `${pct.toFixed(1).replace(/\.0$/, "")}%`;
}

export const CONTEXT_COMPACT_THRESHOLDS = [300_000, 600_000, 900_000] as const;

export interface CompactMilestone {
    key: string;
    threshold: number;
    label: string;
    severity: "warn" | "danger";
}

/** Resolves the highest reached context compaction milestone (e.g. 300K, 600K, 900K). */
export function resolveCompactMilestone(contextUsed: number, contextSize: number): CompactMilestone | null {
    if (!Number.isFinite(contextUsed) || contextUsed <= 0) {
        return null;
    }
    if (Number.isFinite(contextSize) && contextSize > 0 && contextSize < 350_000) {
        const highThreshold = Math.round(contextSize * 0.85);
        const midThreshold = Math.round(contextSize * 0.6);
        if (contextUsed >= highThreshold) {
            return { key: `pct:${highThreshold}`, threshold: highThreshold, label: "85%", severity: "danger" };
        }
        if (contextUsed >= midThreshold) {
            return { key: `pct:${midThreshold}`, threshold: midThreshold, label: "60%", severity: "warn" };
        }
        return null;
    }
    for (let idx = CONTEXT_COMPACT_THRESHOLDS.length - 1; idx >= 0; idx -= 1) {
        const threshold = CONTEXT_COMPACT_THRESHOLDS[idx];
        if (contextUsed >= threshold) {
            return {
                key: `tok:${threshold}`,
                threshold,
                label: `${Math.round(threshold / 1_000)}K`,
                severity: threshold >= 900_000 ? "danger" : "warn",
            };
        }
    }
    return null;
}
