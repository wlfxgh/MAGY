import type * as vscode from "vscode";
import { asRecord } from "../util";
import type { AccountTierView, QuotaBucketView, QuotaGroupView, QuotaStateView } from "./types";

export const CACHED_QUOTA_KEY = "magy.cachedQuota";

/** Restores cached account quota data from extension globalState. */
export function loadCachedQuota(storage: vscode.Memento): QuotaStateView {
    const raw = asRecord(storage.get(CACHED_QUOTA_KEY));
    const fetchedAt = typeof raw.fetchedAt === "number" && Number.isFinite(raw.fetchedAt) ? raw.fetchedAt : undefined;
    const description = typeof raw.description === "string" && raw.description ? raw.description : undefined;
    const remainingCredits = typeof raw.remainingCredits === "number" && Number.isFinite(raw.remainingCredits)
        ? raw.remainingCredits
        : undefined;
    const upgradeUri = typeof raw.upgradeUri === "string" && raw.upgradeUri ? raw.upgradeUri : undefined;
    const tier = parseTier(raw.tier);
    const groups = parseQuotaGroups(raw.groups);
    return {
        loading: false,
        fetchedAt,
        tier,
        description,
        groups,
        remainingCredits,
        upgradeUri,
    };
}

/** Persists account quota state into extension globalState. */
export function saveCachedQuota(storage: vscode.Memento, quota: QuotaStateView): void {
    if (!quota.fetchedAt && !quota.groups.length && !quota.tier) {
        return;
    }
    void storage.update(CACHED_QUOTA_KEY, {
        fetchedAt: quota.fetchedAt,
        tier: quota.tier,
        description: quota.description,
        groups: quota.groups,
        remainingCredits: quota.remainingCredits,
        upgradeUri: quota.upgradeUri,
    });
}

function parseTier(rawTierValue: unknown): AccountTierView | undefined {
    const rawTier = asRecord(rawTierValue);
    const name = typeof rawTier.name === "string" ? rawTier.name : "";
    if (!name) {
        return undefined;
    }
    return {
        id: typeof rawTier.id === "string" ? rawTier.id : "",
        name,
        upgradeUri: typeof rawTier.upgradeUri === "string" && rawTier.upgradeUri ? rawTier.upgradeUri : undefined,
    };
}

function parseQuotaGroups(rawGroups: unknown): QuotaGroupView[] {
    if (!Array.isArray(rawGroups)) {
        return [];
    }
    const groups: QuotaGroupView[] = [];
    for (const entry of rawGroups) {
        const g = asRecord(entry);
        const name = typeof g.name === "string" ? g.name : "";
        if (!name) {
            continue;
        }
        groups.push({
            name,
            description: typeof g.description === "string" && g.description ? g.description : undefined,
            buckets: parseQuotaBuckets(g.buckets),
        });
    }
    return groups;
}

function parseQuotaBuckets(rawBuckets: unknown): QuotaBucketView[] {
    if (!Array.isArray(rawBuckets)) {
        return [];
    }
    const buckets: QuotaBucketView[] = [];
    for (const entry of rawBuckets) {
        const b = asRecord(entry);
        const bName = typeof b.name === "string" ? b.name : "";
        const bId = typeof b.id === "string" ? b.id : bName;
        if (!bName && !bId) {
            continue;
        }
        const remainingFraction = typeof b.remainingFraction === "number" && Number.isFinite(b.remainingFraction)
            ? Math.min(1, Math.max(0, b.remainingFraction))
            : 0;
        buckets.push({
            id: bId || bName,
            name: bName || bId,
            window: typeof b.window === "string" ? b.window : "",
            remainingFraction,
            resetTime: typeof b.resetTime === "string" && b.resetTime ? b.resetTime : undefined,
            description: typeof b.description === "string" && b.description ? b.description : undefined,
        });
    }
    return buckets;
}
