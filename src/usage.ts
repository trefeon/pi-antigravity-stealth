/**
 * src/usage.ts
 *
 * UsageProvider override for google-antigravity that delegates to OMP's built-in
 * usage fetcher and separates Gemini 4 Argon quota buckets (`gemini-argon-*`) out
 * of the `google` counter into an `argon` counter.
 *
 * Without this separation, an exhausted Gemini 4 Argon weekly bucket (0%) gets sorted
 * to index 0 of `google-antigravity:google:*`, poisoning Gemini 3.8 Flash / 3.1 Pro
 * and blocking healthy Google AI Pro accounts with 60–100% Gemini quota left.
 */

import { ANTIGRAVITY_ENDPOINT_DAILY, FALLBACK_PROJECT_ID } from "./constants.ts";
import { buildHubUserAgent } from "./manifest.ts";
import { getBuiltinAntigravityUsageProvider } from "./omp-builtin.ts";

export interface UsageLimitLike {
  id: string;
  label?: string;
  scope?: Record<string, unknown>;
  window?: {
    id?: string;
    label?: string;
    durationMs?: number;
    resetsAt?: number;
  };
  amount: {
    unit?: string;
    used?: number;
    limit?: number;
    remaining?: number;
    usedFraction?: number;
    remainingFraction?: number;
  };
  status?: string;
}

export interface UsageReportLike {
  provider: string;
  fetchedAt: number;
  limits: UsageLimitLike[];
  metadata?: Record<string, unknown>;
  raw?: unknown;
}

interface SummaryBucket {
  bucketId?: string;
  displayName?: string;
  window?: string;
  resetTime?: string;
  remainingFraction?: number;
  remainingAmount?: number | string;
  disabled?: boolean;
}

interface SummaryGroup {
  displayName?: string;
  buckets?: SummaryBucket[];
}

interface SummaryResponse {
  groups?: SummaryGroup[];
  buckets?: SummaryBucket[];
}

function collectArgonBucketIds(raw: unknown): Set<string> {
  const ids = new Set<string>();
  if (!raw || typeof raw !== "object") return ids;
  const r = raw as SummaryResponse;
  const groups = Array.isArray(r.groups) ? r.groups : [];
  for (const g of groups) {
    const groupArgon = (g.displayName ?? "").toLowerCase().includes("argon");
    for (const b of g.buckets ?? []) {
      const bid = b.bucketId?.toLowerCase() ?? "";
      if (bid && (groupArgon || bid.includes("argon"))) {
        ids.add(bid);
      }
    }
  }
  for (const b of r.buckets ?? []) {
    const bid = b.bucketId?.toLowerCase() ?? "";
    if (bid && bid.includes("argon")) {
      ids.add(bid);
    }
  }
  return ids;
}

function isArgonLimit(limit: UsageLimitLike, argonBucketIds: Set<string>): boolean {
  const idLower = limit.id.toLowerCase();
  const labelLower = (limit.label ?? "").toLowerCase();
  if (labelLower.includes("argon")) return true;
  if (idLower.includes(":gemini-argon-")) return true;
  const suffix = idLower.split(":").slice(3).join(":");
  if (suffix && argonBucketIds.has(suffix)) return true;
  return false;
}

export type QuotaPoolKey = "gemini" | "argon" | "claudeGpt";
export type QuotaWindowKey = "5h" | "weekly" | "daily" | "unspecified";

export function classifyQuotaPool(
  id: string,
  label?: string,
  windowLabel?: string
): QuotaPoolKey {
  const idLower = id.toLowerCase();
  const lblLower = (label ?? "").toLowerCase();
  const winLower = (windowLabel ?? "").toLowerCase();

  if (
    idLower.includes("argon") ||
    lblLower.includes("argon") ||
    winLower.includes("argon")
  ) {
    return "argon";
  }

  if (
    idLower.includes("claude") ||
    idLower.includes("gpt") ||
    idLower.includes("3p-") ||
    idLower.includes(":anthropic:") ||
    idLower.includes(":openai:") ||
    lblLower.includes("claude") ||
    lblLower.includes("gpt") ||
    lblLower.includes("third party") ||
    winLower.includes("claude") ||
    winLower.includes("gpt")
  ) {
    return "claudeGpt";
  }

  return "gemini";
}

export function classifyWindowKey(
  windowId?: string,
  windowLabel?: string,
  resetsAt?: number,
  nowMs: number = Date.now()
): QuotaWindowKey {
  const wId = (windowId ?? "").toLowerCase();
  const wLbl = (windowLabel ?? "").toLowerCase();

  if (
    wId === "5h" ||
    wId.includes("5hour") ||
    wLbl.includes("5-hour") ||
    wLbl.includes("5 hour") ||
    wLbl.includes("five hour") ||
    wLbl.includes("5h")
  ) {
    return "5h";
  }

  if (
    wId === "weekly" ||
    wId.includes("week") ||
    wLbl.includes("weekly") ||
    wLbl.includes("week") ||
    wLbl.includes("7-day") ||
    wLbl.includes("7d")
  ) {
    return "weekly";
  }

  if (
    wId === "daily" ||
    wId.includes("day") ||
    wLbl.includes("daily") ||
    wLbl.includes("24h")
  ) {
    return "daily";
  }

  if (typeof resetsAt === "number" && Number.isFinite(resetsAt)) {
    const diff = resetsAt - nowMs;
    if (diff <= 5.5 * 3600 * 1000) return "5h";
    if (diff > 24 * 3600 * 1000) return "weekly";
    return "daily";
  }

  return "unspecified";
}

export function hasPerModelLimits(limits: UsageLimitLike[]): boolean {
  if (limits.length > 5) return true;
  return limits.some((lim) => {
    const idLower = lim.id.toLowerCase();
    const winLblLower = (lim.window?.label ?? "").toLowerCase();

    if (
      idLower.includes("-medium") ||
      idLower.includes("-high") ||
      idLower.includes("-low") ||
      idLower.includes("-max")
    ) {
      return true;
    }
    if (
      idLower.includes("carbon") ||
      idLower.includes("hydrogen") ||
      idLower.includes("neon") ||
      idLower.includes("claude-opus") ||
      idLower.includes("claude-sonnet") ||
      idLower.includes("claude-haiku") ||
      idLower.includes("gemini-3.") ||
      idLower.includes("gemini-4-")
    ) {
      return true;
    }
    if (
      winLblLower.includes("(") &&
      (winLblLower.includes("gemini") || winLblLower.includes("claude") || winLblLower.includes("gpt"))
    ) {
      return true;
    }
    return false;
  });
}

const CANONICAL_ORDER: Record<string, number> = {
  "google:default:5h": 1,
  "google:default:weekly": 2,
  "google:default:daily": 3,
  "anthropic:default:5h": 4,
  "openai:default:5h": 5,
  "anthropic:default:weekly": 6,
  "openai:default:weekly": 7,
  "anthropic:default:daily": 8,
  "openai:default:daily": 9,
  "google-argon:default:weekly": 10,
};

function getAggregateAmountAndReset(items: UsageLimitLike[]) {
  if (items.length === 0) return null;
  let minFrac = 1;
  let soonestReset: number | undefined = undefined;
  for (const item of items) {
    const frac = item.amount?.remainingFraction;
    if (typeof frac === "number" && Number.isFinite(frac) && frac < minFrac) {
      minFrac = frac;
    }
    const r = item.window?.resetsAt;
    if (typeof r === "number" && Number.isFinite(r)) {
      soonestReset = soonestReset === undefined ? r : Math.min(soonestReset, r);
    }
  }
  return { remainingFraction: minFrac, resetsAt: soonestReset };
}

function buildCanonicalLimit(
  provider: string,
  counterKey: string,
  windowId: string,
  windowLabel: string,
  durationMs: number,
  label: string,
  remFraction: number,
  resetsAt: number | undefined,
  scopeInfo: {
    accountId?: unknown;
    projectId?: unknown;
    shared?: boolean;
    sharedGroup?: string;
  }
): UsageLimitLike {
  const rem = clampFrac(remFraction) ?? 1;
  return {
    id: `${provider}:${counterKey}:default:${windowId}`,
    label,
    scope: {
      provider,
      ...(scopeInfo.accountId !== undefined ? { accountId: scopeInfo.accountId } : {}),
      projectId: scopeInfo.projectId ?? FALLBACK_PROJECT_ID,
      windowId,
      ...(scopeInfo.shared ? { shared: true, sharedGroup: scopeInfo.sharedGroup } : {}),
    },
    window: {
      id: windowId,
      label: windowLabel,
      durationMs,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    },
    amount: {
      unit: "percent",
      used: Math.round((1 - rem) * 1000) / 10,
      limit: 100,
      remaining: Math.round(rem * 1000) / 10,
      usedFraction: Math.round((1 - rem) * 10000) / 10000,
      remainingFraction: rem,
    },
    status: rem <= 0 ? "exhausted" : rem <= 0.1 ? "warning" : "ok",
  };
}

/**
 * Rewrites and aggregates Antigravity quota limits:
 * 1. Isolates Argon quota (`gemini-argon-*`) out of the `google` counter into `google-argon`.
 * 2. Aggregates raw per-model quota items into the 5 canonical user-expected quota pools:
 *    - Gemini (5-Hour & Weekly)
 *    - Claude & GPT (shared) (5-Hour & Weekly)
 *    - Gemini (Argon) (Weekly)
 */
export function sanitizeAntigravityUsageReport<T extends UsageReportLike>(report: T): T {
  if (!report || !Array.isArray(report.limits) || report.limits.length === 0) {
    return report;
  }

  const nowMs = Date.now();
  const provider = report.provider || "google-antigravity";
  const argonBucketIds = collectArgonBucketIds(report.raw);

  // If the report does not have per-model unaggregated buckets, maintain legacy
  // behavior (renaming google -> google-argon on Argon buckets and ensuring Claude is mapped).
  if (!hasPerModelLimits(report.limits)) {
    let changed = false;
    const limits = report.limits.map((limit) => {
      if (!isArgonLimit(limit, argonBucketIds)) {
        return limit;
      }
      const parts = limit.id.split(":");
      if (parts.length >= 2 && parts[1] !== "google-argon" && parts[1] !== "argon") {
        parts[1] = "google-argon";
        changed = true;
        return {
          ...limit,
          id: parts.join(":"),
        };
      }
      return limit;
    });

    if (!changed) {
      return report;
    }

    limits.sort((a, b) => {
      const aFrac = a.amount?.remainingFraction ?? 1;
      const bFrac = b.amount?.remainingFraction ?? 1;
      return aFrac - bFrac;
    });

    return {
      ...report,
      limits,
    };
  }

  // Aggregate raw per-model limits into canonical quota pools:
  // 1. Gemini (5-Hour & Weekly)
  // 2. Claude & GPT (shared) (5-Hour & Weekly)
  // 3. Gemini (Argon) (Weekly)
  const metadata = (report.metadata ?? {}) as Record<string, unknown>;
  const firstScope = report.limits[0]?.scope ?? {};
  const accountId = metadata.accountId ?? firstScope.accountId;
  const projectId = metadata.projectId ?? firstScope.projectId ?? FALLBACK_PROJECT_ID;

  const pools: Record<QuotaPoolKey, Record<QuotaWindowKey, UsageLimitLike[]>> = {
    gemini: { unspecified: [], "5h": [], weekly: [], daily: [] },
    argon: { unspecified: [], "5h": [], weekly: [], daily: [] },
    claudeGpt: { unspecified: [], "5h": [], weekly: [], daily: [] },
  };

  for (const lim of report.limits) {
    const isArgon = isArgonLimit(lim, argonBucketIds);
    const pool = isArgon ? "argon" : classifyQuotaPool(lim.id, lim.label, lim.window?.label);
    const win = classifyWindowKey(lim.window?.id, lim.window?.label, lim.window?.resetsAt, nowMs);
    pools[pool][win].push(lim);
  }

  const outLimits: UsageLimitLike[] = [];

  // 1. Gemini Quota Pool
  const geminiHasAny = Object.values(pools.gemini).some((arr) => arr.length > 0);
  if (geminiHasAny) {
    const unspec = getAggregateAmountAndReset(pools.gemini.unspecified);
    const h5 = getAggregateAmountAndReset(pools.gemini["5h"]) || unspec || { remainingFraction: 1, resetsAt: undefined };
    const wk = getAggregateAmountAndReset(pools.gemini.weekly) || unspec || { remainingFraction: 1, resetsAt: undefined };

    outLimits.push(
      buildCanonicalLimit(
        provider,
        "google",
        "5h",
        "5-Hour",
        5 * 3600 * 1000,
        "Gemini",
        h5.remainingFraction,
        h5.resetsAt,
        { accountId, projectId }
      )
    );

    outLimits.push(
      buildCanonicalLimit(
        provider,
        "google",
        "weekly",
        "Weekly",
        7 * 24 * 3600 * 1000,
        "Gemini",
        wk.remainingFraction,
        wk.resetsAt,
        { accountId, projectId }
      )
    );

    if (pools.gemini.daily.length > 0) {
      const dy = getAggregateAmountAndReset(pools.gemini.daily)!;
      outLimits.push(
        buildCanonicalLimit(
          provider,
          "google",
          "daily",
          "Daily",
          24 * 3600 * 1000,
          "Gemini",
          dy.remainingFraction,
          dy.resetsAt,
          { accountId, projectId }
        )
      );
    }
  }

  // 2. Claude & GPT Quota Pool (shared across Anthropic and OpenAI counters)
  const claudeHasAny = Object.values(pools.claudeGpt).some((arr) => arr.length > 0);
  if (claudeHasAny) {
    const unspec = getAggregateAmountAndReset(pools.claudeGpt.unspecified);
    const h5 = getAggregateAmountAndReset(pools.claudeGpt["5h"]) || unspec || { remainingFraction: 1, resetsAt: undefined };
    const wk = getAggregateAmountAndReset(pools.claudeGpt.weekly) || unspec || { remainingFraction: 1, resetsAt: undefined };

    for (const [winKey, winData, durationMs, winLabel] of [
      ["5h", h5, 5 * 3600 * 1000, "5-Hour"],
      ["weekly", wk, 7 * 24 * 3600 * 1000, "Weekly"],
    ] as const) {
      for (const ck of ["anthropic", "openai"]) {
        outLimits.push(
          buildCanonicalLimit(
            provider,
            ck,
            winKey,
            winLabel,
            durationMs,
            "Claude & GPT (shared)",
            winData.remainingFraction,
            winData.resetsAt,
            {
              accountId,
              projectId,
              shared: true,
              sharedGroup: `third-party:${winKey}`,
            }
          )
        );
      }
    }

    if (pools.claudeGpt.daily.length > 0) {
      const dy = getAggregateAmountAndReset(pools.claudeGpt.daily)!;
      for (const ck of ["anthropic", "openai"]) {
        outLimits.push(
          buildCanonicalLimit(
            provider,
            ck,
            "daily",
            "Daily",
            24 * 3600 * 1000,
            "Claude & GPT (shared)",
            dy.remainingFraction,
            dy.resetsAt,
            {
              accountId,
              projectId,
              shared: true,
              sharedGroup: "third-party:daily",
            }
          )
        );
      }
    }
  }

  // 3. Gemini (Argon) Quota Pool (weekly reasoning quota)
  const argonHasAny = Object.values(pools.argon).some((arr) => arr.length > 0);
  if (argonHasAny) {
    const unspec = getAggregateAmountAndReset(pools.argon.unspecified);
    const wk = getAggregateAmountAndReset(pools.argon.weekly) || unspec || { remainingFraction: 1, resetsAt: undefined };

    outLimits.push(
      buildCanonicalLimit(
        provider,
        "google-argon",
        "weekly",
        "Weekly",
        7 * 24 * 3600 * 1000,
        "Gemini (Argon)",
        wk.remainingFraction,
        wk.resetsAt,
        { accountId, projectId }
      )
    );
  }

  outLimits.sort((a, b) => {
    const aFrac = a.amount?.remainingFraction ?? 1;
    const bFrac = b.amount?.remainingFraction ?? 1;
    if (aFrac !== bFrac) {
      return aFrac - bFrac;
    }
    const aKey = a.id.replace(`${provider}:`, "");
    const bKey = b.id.replace(`${provider}:`, "");
    const aOrder = CANONICAL_ORDER[aKey] ?? 99;
    const bOrder = CANONICAL_ORDER[bKey] ?? 99;
    return aOrder - bOrder;
  });

  return {
    ...report,
    limits: outLimits,
  };
}

function classifyWindowFallback(windowStr?: string, displayName?: string) {
  const w = (windowStr ?? "").toLowerCase();
  const d = (displayName ?? "").toLowerCase();
  if (w === "weekly" || d.includes("weekly")) {
    return { id: "weekly", label: "Weekly", durationMs: 7 * 24 * 60 * 60 * 1000 };
  }
  if (w === "5h" || w === "5hour" || d.includes("five hour") || d.includes("5-hour")) {
    return { id: "5h", label: "5 Hour", durationMs: 5 * 60 * 60 * 1000 };
  }
  if (w === "daily" || d.includes("daily")) {
    return { id: "daily", label: "Daily", durationMs: 24 * 60 * 60 * 1000 };
  }
  return undefined;
}

function parseIsoMs(raw?: string): number | undefined {
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function clampFrac(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return Math.max(0, Math.min(1, v));
}

function buildFallbackSummaryReport(
  data: SummaryResponse,
  params: Record<string, unknown>,
  endpoint: string,
  nowMs: number
): UsageReportLike | null {
  const groups = Array.isArray(data.groups) ? data.groups : [];
  const topBuckets = Array.isArray(data.buckets) ? data.buckets : [];
  const hasGrouped = groups.some((g) => Array.isArray(g.buckets) && g.buckets.length > 0);
  if (!hasGrouped && topBuckets.length === 0) return null;

  const credential = (params.credential ?? {}) as Record<string, unknown>;
  const provider = typeof params.provider === "string" ? params.provider : "google-antigravity";
  const limits: UsageLimitLike[] = [];

  const addBucket = (b: SummaryBucket, g?: SummaryGroup) => {
    if (b.disabled === true) return;
    const desc = classifyWindowFallback(b.window, b.displayName);
    const resetsAt = parseIsoMs(b.resetTime);
    const windowId = desc?.id ?? b.window ?? b.bucketId ?? "default";
    const window =
      desc || resetsAt !== undefined
        ? {
            id: windowId,
            label: desc?.label ?? b.window ?? "Usage",
            ...(desc?.durationMs ? { durationMs: desc.durationMs } : {}),
            ...(resetsAt !== undefined ? { resetsAt } : {}),
          }
        : undefined;

    const rem = clampFrac(b.remainingFraction);
    const amount =
      rem !== undefined
        ? {
            unit: "percent",
            used: Math.round((1 - rem) * 1000) / 10,
            limit: 100,
            remaining: Math.round(rem * 1000) / 10,
            usedFraction: 1 - rem,
            remainingFraction: rem,
          }
        : { unit: "unknown" };

    const status =
      rem === undefined ? "unknown" : rem <= 0 ? "exhausted" : rem <= 0.2 ? "warning" : "ok";

    const bid = (b.bucketId ?? "").toLowerCase();
    const gname = (g?.displayName ?? "").toLowerCase();

    let counterKeys: string[];
    if (bid.startsWith("gemini-argon-") || gname.includes("argon")) {
      counterKeys = ["google-argon"];
    } else if (bid.startsWith("gemini-") || gname.includes("gemini")) {
      counterKeys = ["google"];
    } else if (
      bid.startsWith("claude-") ||
      bid.startsWith("gpt-") ||
      bid.startsWith("3p-") ||
      gname.includes("claude") ||
      gname.includes("gpt") ||
      gname.includes("third party")
    ) {
      counterKeys = ["anthropic", "openai"];
    } else {
      counterKeys = ["default"];
    }

    const sharedGroup =
      counterKeys.length > 1
        ? `${b.bucketId ?? g?.displayName ?? "third-party"}:${windowId}`
        : undefined;

    for (const ck of counterKeys) {
      const label =
        sharedGroup !== undefined
          ? "Claude & GPT (shared)"
          : ck === "google-argon" || ck === "argon"
          ? "Gemini (Argon)"
          : ck === "google"
          ? "Gemini"
          : g?.displayName ?? b.displayName ?? "Usage";

      limits.push({
        id: `${provider}:${ck}:default:${b.bucketId ?? windowId}`,
        label,
        scope: {
          provider,
          accountId: credential.accountId,
          projectId: credential.projectId,
          windowId,
          ...(sharedGroup !== undefined ? { shared: true, sharedGroup } : {}),
        },
        window,
        amount,
        status,
      });
    }
  };

  if (hasGrouped) {
    for (const g of groups) {
      for (const b of g.buckets ?? []) addBucket(b, g);
    }
  } else {
    for (const b of topBuckets) addBucket(b);
  }

  limits.sort((a, b) => (a.amount.remainingFraction ?? 1) - (b.amount.remainingFraction ?? 1));

  const metadata: Record<string, unknown> = {
    endpoint,
    projectId: credential.projectId,
  };
  if (typeof credential.email === "string") metadata.email = credential.email;
  if (typeof credential.accountId === "string") metadata.accountId = credential.accountId;

  return {
    provider,
    fetchedAt: nowMs,
    limits,
    metadata,
    raw: data,
  };
}

async function fetchSummaryFallback(
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<UsageReportLike | null> {
  const credential = (params.credential ?? {}) as Record<string, unknown>;
  const accessToken = typeof credential.accessToken === "string" ? credential.accessToken : "";
  const projectId = typeof credential.projectId === "string" ? credential.projectId : "";
  const expiresAt = typeof credential.expiresAt === "number" ? credential.expiresAt : undefined;
  if (!accessToken || !projectId) return null;
  if (expiresAt !== undefined && expiresAt <= Date.now()) return null;

  const baseUrl = typeof params.baseUrl === "string" ? params.baseUrl.replace(/\/+$/, "") : "";
  const endpoints = baseUrl ? [baseUrl] : [ANTIGRAVITY_ENDPOINT_DAILY];
  const fetchImpl = (typeof ctx.fetch === "function" ? ctx.fetch : fetch) as typeof fetch;
  const ua = await buildHubUserAgent();

  for (const endpoint of endpoints) {
    try {
      const res = await fetchImpl(`${endpoint}/v1internal:retrieveUserQuotaSummary`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "User-Agent": ua,
          "Accept-Encoding": "gzip",
        },
        body: JSON.stringify({ project: projectId }),
        signal: params.signal as AbortSignal | undefined,
      });
      if (res.ok) {
        const json = (await res.json()) as SummaryResponse;
        const report = buildFallbackSummaryReport(json, params, endpoint, Date.now());
        if (report) return report;
      }
      if (res.status !== 408 && res.status !== 429 && res.status < 500) {
        break;
      }
    } catch (err) {
      if (endpoint === endpoints[endpoints.length - 1]) {
        throw err;
      }
    }
  }
  return null;
}

/**
 * Runtime UsageProvider registered on `google-antigravity`.
 * Intentionally omits `supports` and `parseRateLimitHeaders` so subagent worker
 * serialization guards do not reject it.
 */
export interface AntigravityUsageProvider {
  id: string;
  cacheVersion: number;
  fetchUsage(
    params: Record<string, unknown>,
    ctx: Record<string, unknown>
  ): Promise<UsageReportLike | null>;
}

export function createAntigravityUsageProvider(): AntigravityUsageProvider {
  return {
    id: "google-antigravity",
    cacheVersion: 3,
    async fetchUsage(
      params: Record<string, unknown>,
      ctx: Record<string, unknown> = {}
    ): Promise<UsageReportLike | null> {
      const effectiveCtx: Record<string, unknown> =
        typeof ctx?.fetch === "function" ? ctx : { ...ctx, fetch };
      const builtin = await getBuiltinAntigravityUsageProvider();
      if (builtin) {
        const report = (await builtin.fetchUsage(params, effectiveCtx)) as UsageReportLike | null;
        return report ? sanitizeAntigravityUsageReport(report) : null;
      }
      const fallback = await fetchSummaryFallback(params, effectiveCtx);
      return fallback ? sanitizeAntigravityUsageReport(fallback) : null;
    },
  };
}
