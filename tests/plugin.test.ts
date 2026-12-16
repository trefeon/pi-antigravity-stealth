import { describe, expect, it } from "bun:test";
import antigravityPlugin, {
  AGY_SUBCOMMANDS,
  extractCredentials,
  formatStructuredApiKey,
  getAgyArgumentCompletions,
} from "../src/index.ts";
import { buildHubUserAgent, getLiveHubVersion } from "../src/manifest.ts";
import {
  buildOAuthUrl,
  closeActiveLoginServer,
  escapeHtml,
  getEffectiveClientId,
  getEffectiveClientSecret,
  loadAntigravityEnvFiles,
  loginWithBrowser,
  parseOAuthCallbackInput,
  resolveBrowserLaunch,
} from "../src/auth.ts";
import { findOmpAgentDistDir } from "../src/omp-builtin.ts";
import {
  applyOmpPatch,
  checkCliCompatibility,
  ensureOmpPatched,
  inspectOmpPatchStatus,
  revertOmpPatch,
} from "../src/omp-patch.ts";
import { applyUpstreamSync } from "../scripts/check-upstream-drift.ts";
import { ANTIGRAVITY_SCOPES, CALLBACK_FALLBACK_PORTS, FALLBACK_PROJECT_ID } from "../src/constants.ts";
import { type AntigravityUsageProvider, type UsageLimitLike, sanitizeAntigravityUsageReport } from "../src/usage.ts";
import {
  auditAndQuarantineAccounts,
  buildAntigravityProbeEnvelope,
  buildControlRequestHeaders,
  buildInferenceRequestHeaders,
  listStoredAccounts,
  markAccountDisabled,
  maskEmail,
  probeAccountInference,
  purgeBannedAccounts,
  removeStoredAccount,
  saveAccountToAgentDb,
} from "../src/accounts.ts";
import { auditHubSignature } from "../src/audit.ts";
import {
  extractAgyOAuthCandidates,
  installAgyCli,
  pairAgyOAuthClient,
  pluginOwnedAgyBinaryPath,
  readAgyClientCache,
  resolveAgyOAuthPair,
  writeAgyClientCache,
} from "../src/agy-client.ts";
import { isUsingAgyClientOAuth, resolveOAuthClientCredentials, resolveRedirectUri } from "../src/auth.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as nodeCrypto from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  checkForUpdate,
  compareVersions,
  detectInstall,
  fetchLatestGitHubRelease,
  INSTALL_MARKER_FILE,
  maybeAutoUpdate,
  parseReleaseTagFromLocation,
  resetUpdateMemory,
} from "../src/updater.ts";

function safeRm(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows file locking / indexer fallback
  }
}

describe("pi-antigravity-stealth Plugin", () => {
  it("resolves the current live or fallback Hub version and changelist", async () => {
    const { version, changelist } = await getLiveHubVersion();
    expect(version).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
    expect(changelist).toMatch(/^[0-9]+$/);
  });

  it("builds the canonical Hub User-Agent matching official Google format", async () => {
    const ua = await buildHubUserAgent();
    expect(ua).toMatch(
      /^antigravity\/hub\/[0-9]+\.[0-9]+\.[0-9]+ \(aidev_client; os_type=(windows|darwin|linux); arch=(amd64|arm64)(; cl=[0-9]+)?\)$/
    );
  });

  it("masks email addresses for logging and status displays", () => {
    expect(maskEmail("user@domain.com")).toBe("u**r@domain.com");
    expect(maskEmail("trefeon@gmail.com")).toBe("t*****n@gmail.com");
    expect(maskEmail("ab@domain.com")).toBe("*@domain.com");
  });

  it("discovers existing stored Antigravity accounts from local agent.db", () => {
    const accounts = listStoredAccounts();
    expect(Array.isArray(accounts)).toBe(true);
    if (accounts.length > 0) {
      expect(accounts[0]?.id).toBeDefined();
    }
  });

  it("handles removeStoredAccount gracefully when target is not found", () => {
    const res = removeStoredAccount("non-existent-account-xyz-12345");
    expect(res.success).toBe(false);
    expect(res.affected).toBe(0);
  });

  it("uses custom OAuth client credentials when provided in env and falls back safely", () => {
    const originalId = process.env.ANTIGRAVITY_CLIENT_ID;
    const originalSecret = process.env.ANTIGRAVITY_CLIENT_SECRET;
    try {
      process.env.ANTIGRAVITY_CLIENT_ID = "custom-test-client-id.apps.googleusercontent.com";
      process.env.ANTIGRAVITY_CLIENT_SECRET = "custom-test-secret";
      expect(getEffectiveClientId()).toBe("custom-test-client-id.apps.googleusercontent.com");
      expect(resolveOAuthClientCredentials()).toEqual({
        clientId: "custom-test-client-id.apps.googleusercontent.com",
        clientSecret: "custom-test-secret",
        source: "env",
      });
    } finally {
      if (originalId !== undefined) {
        process.env.ANTIGRAVITY_CLIENT_ID = originalId;
      } else {
        delete process.env.ANTIGRAVITY_CLIENT_ID;
      }
      if (originalSecret !== undefined) {
        process.env.ANTIGRAVITY_CLIENT_SECRET = originalSecret;
      } else {
        delete process.env.ANTIGRAVITY_CLIENT_SECRET;
      }
    }
    expect(getEffectiveClientId()).toBe("");
    expect(getEffectiveClientSecret()).toBe("");
  });

  it("formats structured apiKey JSON preserving accountId and OMP built-in fields", () => {
    const encoded = formatStructuredApiKey({
      access: "tok-123",
      refresh: "ref-456",
      expires: 9999999999999,
      projectId: "aicode-consumers",
      email: "user@example.com",
      accountId: "acct-789",
      apiEndpoint: "https://daily-cloudcode-pa.googleapis.com",
    });

    const parsed = JSON.parse(encoded) as Record<string, unknown>;
    expect(parsed.token).toBe("tok-123");
    expect(parsed.refreshToken).toBe("ref-456");
    expect(parsed.expiresAt).toBe(9999999999999);
    expect(parsed.projectId).toBe("aicode-consumers");
    expect(parsed.email).toBe("user@example.com");
    expect(parsed.accountId).toBe("acct-789");
    expect(parsed.apiEndpoint).toBe("https://daily-cloudcode-pa.googleapis.com");

    expect(extractCredentials({ access: "tok-only" }).projectId).toBe(FALLBACK_PROJECT_ID);
  });

  it("isolates Gemini 4 Argon buckets from the google counter so healthy Gemini quota stays usable", () => {
    const sanitized = sanitizeAntigravityUsageReport({
      provider: "google-antigravity",
      fetchedAt: Date.now(),
      limits: [
        {
          id: "google-antigravity:google:default:gemini-argon-wtu-weekly",
          label: "Gemini (Argon)",
          amount: { remainingFraction: 0, usedFraction: 1 },
          status: "exhausted",
        },
        {
          id: "google-antigravity:anthropic:default:3p-weekly",
          label: "Claude & GPT (shared)",
          amount: { remainingFraction: 0, usedFraction: 1 },
          status: "exhausted",
        },
        {
          id: "google-antigravity:google:default:gemini-weekly",
          label: "Gemini",
          amount: { remainingFraction: 0.99, usedFraction: 0.01 },
          status: "ok",
        },
        {
          id: "google-antigravity:google:default:gemini-5h",
          label: "Gemini",
          amount: { remainingFraction: 1, usedFraction: 0 },
          status: "ok",
        },
      ],
      raw: {
        groups: [
          { displayName: "Gemini Models", buckets: [{ bucketId: "gemini-weekly" }, { bucketId: "gemini-5h" }] },
          { displayName: "Gemini 4 Argon", buckets: [{ bucketId: "gemini-argon-wtu-weekly" }] },
        ],
      },
    });

    const googleLimits = sanitized.limits.filter((l) => l.id.startsWith("google-antigravity:google:"));
    const argonLimits = sanitized.limits.filter(
      (l) => l.id.startsWith("google-antigravity:google-argon:") || l.id.startsWith("google-antigravity:argon:")
    );

    expect(googleLimits.length).toBe(2);
    expect(googleLimits.every((l) => (l.amount.remainingFraction ?? 0) > 0.9)).toBe(true);
    expect(argonLimits.length).toBe(1);
    expect(argonLimits[0]?.id).toBe("google-antigravity:google-argon:default:gemini-argon-wtu-weekly");
  });

  it("aggregates raw 28-model All Models quota into canonical 5-Hour, Weekly, Gemini, Claude & GPT, and Argon pools", () => {
    const raw28ModelBuckets = [
      { bucketId: "gemini-4-carbon-medium", displayName: "Gemini 4 Carbon (Medium)", remainingFraction: 1 },
      { bucketId: "gemini-4-carbon-high", displayName: "Gemini 4 Carbon (High)", remainingFraction: 1 },
      { bucketId: "gemini-4-carbon-low", displayName: "Gemini 4 Carbon (Low)", remainingFraction: 1 },
      { bucketId: "gemini-4-hydrogen-high", displayName: "Gemini 4 Hydrogen (High)", remainingFraction: 1 },
      { bucketId: "gemini-4-hydrogen-medium", displayName: "Gemini 4 Hydrogen (Medium)", remainingFraction: 1 },
      { bucketId: "gemini-4-hydrogen-low", displayName: "Gemini 4 Hydrogen (Low)", remainingFraction: 1 },
      { bucketId: "gemini-4-argon-medium", displayName: "Gemini 4 Argon (Medium)", remainingFraction: 1 },
      { bucketId: "gemini-4-argon-high", displayName: "Gemini 4 Argon (High)", remainingFraction: 1 },
      { bucketId: "gemini-4-argon-low", displayName: "Gemini 4 Argon (Low)", remainingFraction: 1 },
      { bucketId: "gemini-3.8-flash-medium", displayName: "Gemini 3.8 Flash (Medium)", remainingFraction: 1 },
      { bucketId: "gemini-3.8-flash-high", displayName: "Gemini 3.8 Flash (High)", remainingFraction: 1 },
      { bucketId: "gemini-3.8-flash-low", displayName: "Gemini 3.8 Flash (Low)", remainingFraction: 1 },
      { bucketId: "gemini-3.7-flash-medium", displayName: "Gemini 3.7 Flash (Medium)", remainingFraction: 1 },
      { bucketId: "gemini-3.7-flash-high", displayName: "Gemini 3.7 Flash (High)", remainingFraction: 1 },
      { bucketId: "gemini-3.7-flash-low", displayName: "Gemini 3.7 Flash (Low)", remainingFraction: 1 },
      { bucketId: "gemini-3.6-flash-medium", displayName: "Gemini 3.6 Flash (Medium)", remainingFraction: 1 },
      { bucketId: "gemini-3.6-flash-high", displayName: "Gemini 3.6 Flash (High)", remainingFraction: 1 },
      { bucketId: "gemini-3.6-flash-low", displayName: "Gemini 3.6 Flash (Low)", remainingFraction: 1 },
      { bucketId: "gemini-3.1-pro-low", displayName: "Gemini 3.1 Pro (Low)", remainingFraction: 1 },
      { bucketId: "gemini-3.1-pro-high", displayName: "Gemini 3.1 Pro (High)", remainingFraction: 1 },
      { bucketId: "claude-opus-5-5-max", displayName: "Claude Opus 5.5 (Max)", remainingFraction: 1 },
      { bucketId: "claude-opus-5-5-high", displayName: "Claude Opus 5.5 (High)", remainingFraction: 1 },
      { bucketId: "claude-opus-5-5-medium", displayName: "Claude Opus 5.5 (Medium)", remainingFraction: 1 },
      { bucketId: "claude-opus-5-5-low", displayName: "Claude Opus 5.5 (Low)", remainingFraction: 1 },
      { bucketId: "claude-sonnet-5-5-max", displayName: "Claude Sonnet 5.5 (Max)", remainingFraction: 1 },
      { bucketId: "claude-sonnet-5-5-high", displayName: "Claude Sonnet 5.5 (High)", remainingFraction: 1 },
      { bucketId: "claude-sonnet-5-5-medium", displayName: "Claude Sonnet 5.5 (Medium)", remainingFraction: 1 },
      { bucketId: "claude-sonnet-5-5-low", displayName: "Claude Sonnet 5.5 (Low)", remainingFraction: 1 },
    ];

    // Raw report as produced by built-in OMP fetchUsage
    const rawLimits: UsageLimitLike[] = raw28ModelBuckets.map((b) => ({
      id: `google-antigravity:google:default:${b.bucketId}`,
      label: b.bucketId.includes("claude") ? "All Models" : "Gemini",
      window: { id: b.displayName, label: b.displayName },
      amount: { unit: "percent", remainingFraction: b.remainingFraction },
      scope: { provider: "google-antigravity", projectId: "test-proj", accountId: "acc-123" },
      status: "ok",
    }));

    const sanitized = sanitizeAntigravityUsageReport({
      provider: "google-antigravity",
      fetchedAt: Date.now(),
      limits: rawLimits,
      metadata: { projectId: "test-proj", accountId: "acc-123" },
      raw: { groups: [{ displayName: "All Models", buckets: raw28ModelBuckets }] },
    });

    // Exactly 7 limits (Gemini 5h & weekly, Argon weekly, Claude 5h & weekly for anthropic and openai)
    expect(sanitized.limits.length).toBe(7);

    // 1. Gemini (5-Hour & Weekly)
    const gemini5h = sanitized.limits.find((l) => l.id === "google-antigravity:google:default:5h");
    const geminiWeekly = sanitized.limits.find((l) => l.id === "google-antigravity:google:default:weekly");
    expect(gemini5h).toBeDefined();
    expect(gemini5h?.label).toBe("Gemini");
    expect(gemini5h?.window?.label).toBe("5-Hour");
    expect(gemini5h?.amount.remainingFraction).toBe(1);

    expect(geminiWeekly).toBeDefined();
    expect(geminiWeekly?.label).toBe("Gemini");
    expect(geminiWeekly?.window?.label).toBe("Weekly");
    expect(geminiWeekly?.amount.remainingFraction).toBe(1);

    // 2. Gemini (Argon) (Weekly)
    const argonWeekly = sanitized.limits.find((l) => l.id === "google-antigravity:google-argon:default:weekly");
    expect(argonWeekly).toBeDefined();
    expect(argonWeekly?.label).toBe("Gemini (Argon)");
    expect(argonWeekly?.window?.label).toBe("Weekly");
    expect(argonWeekly?.amount.remainingFraction).toBe(1);

    // 3. Claude & GPT (shared) (5-Hour & Weekly)
    const claudeAnthropic5h = sanitized.limits.find((l) => l.id === "google-antigravity:anthropic:default:5h");
    const claudeOpenai5h = sanitized.limits.find((l) => l.id === "google-antigravity:openai:default:5h");
    expect(claudeAnthropic5h).toBeDefined();
    expect(claudeOpenai5h).toBeDefined();
    expect(claudeAnthropic5h?.label).toBe("Claude & GPT (shared)");
    expect(claudeAnthropic5h?.window?.label).toBe("5-Hour");
    expect(claudeAnthropic5h?.scope?.shared).toBe(true);
    expect(claudeAnthropic5h?.scope?.sharedGroup).toBe("third-party:5h");
    expect(claudeOpenai5h?.scope?.sharedGroup).toBe("third-party:5h");

    const claudeAnthropicWk = sanitized.limits.find((l) => l.id === "google-antigravity:anthropic:default:weekly");
    const claudeOpenaiWk = sanitized.limits.find((l) => l.id === "google-antigravity:openai:default:weekly");
    expect(claudeAnthropicWk).toBeDefined();
    expect(claudeOpenaiWk).toBeDefined();
    expect(claudeAnthropicWk?.label).toBe("Claude & GPT (shared)");
    expect(claudeAnthropicWk?.window?.label).toBe("Weekly");
    expect(claudeAnthropicWk?.scope?.sharedGroup).toBe("third-party:weekly");
    expect(claudeOpenaiWk?.scope?.sharedGroup).toBe("third-party:weekly");

    // Verify OMP dashboard (Yii) groups these into EXACTLY 5 distinct cards
    const yiiGroups = new Map<string, unknown>();
    for (const lim of sanitized.limits) {
      const windowId = lim.window?.id ?? (lim.scope?.windowId as string) ?? "default";
      const groupKey =
        (lim.scope?.sharedGroup as string) ?? `${lim.label}|${windowId}|${lim.id}`;
      yiiGroups.set(groupKey, lim);
    }
    expect(yiiGroups.size).toBe(5);
    expect([...yiiGroups.keys()]).toContain("third-party:5h");
    expect([...yiiGroups.keys()]).toContain("third-party:weekly");
  });

  it("correctly aggregates active usage, reset times, and bottlenecks into canonical quota pools", () => {
    const futureReset5h = Date.now() + 2 * 3600 * 1000; // in 2 hours
    const futureResetWk = Date.now() + 4 * 24 * 3600 * 1000; // in 4 days

    const limits = [
      {
        id: "google-antigravity:google:default:gemini-3.8-flash-high",
        label: "Gemini",
        window: { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)", resetsAt: futureReset5h },
        amount: { unit: "percent", remainingFraction: 0.65 },
        status: "ok",
      },
      {
        id: "google-antigravity:google:default:gemini-4-carbon-medium",
        label: "Gemini",
        window: { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)", resetsAt: futureResetWk },
        amount: { unit: "percent", remainingFraction: 0.85 },
        status: "ok",
      },
      {
        id: "google-antigravity:google:default:gemini-4-argon-high",
        label: "Gemini 4 Argon (High)",
        window: { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)", resetsAt: futureResetWk },
        amount: { unit: "percent", remainingFraction: 0 },
        status: "exhausted",
      },
      {
        id: "google-antigravity:default:default:claude-opus-5-5-max",
        label: "All Models",
        window: { id: "claude-opus-5-5-max", label: "Claude Opus 5.5 (Max)", resetsAt: futureReset5h },
        amount: { unit: "percent", remainingFraction: 0.4 },
        status: "ok",
      },
    ];

    const sanitized = sanitizeAntigravityUsageReport({
      provider: "google-antigravity",
      fetchedAt: Date.now(),
      limits,
      metadata: { projectId: "test-proj" },
    });

    const gemini5h = sanitized.limits.find((l) => l.id === "google-antigravity:google:default:5h");
    const geminiWk = sanitized.limits.find((l) => l.id === "google-antigravity:google:default:weekly");
    const argonWk = sanitized.limits.find((l) => l.id === "google-antigravity:google-argon:default:weekly");
    const claude5h = sanitized.limits.find((l) => l.id === "google-antigravity:anthropic:default:5h");

    expect(gemini5h?.amount.remainingFraction).toBe(0.65);
    expect(gemini5h?.window?.resetsAt).toBe(futureReset5h);

    expect(geminiWk?.amount.remainingFraction).toBe(0.85);
    expect(geminiWk?.window?.resetsAt).toBe(futureResetWk);

    expect(argonWk?.amount.remainingFraction).toBe(0);
    expect(argonWk?.status).toBe("exhausted");

    expect(claude5h?.amount.remainingFraction).toBe(0.4);
    expect(claude5h?.window?.resetsAt).toBe(futureReset5h);
  });

  it("registers google-antigravity with usage override and oauth without overriding built-in baseUrl", async () => {
    let registeredId = "";
    let registeredOptions: Record<string, unknown> | undefined;
    let registeredCmd = "";

    const mockPi = {
      registerProvider(id: string, options: Record<string, unknown>) {
        registeredId = id;
        registeredOptions = options;
      },
      registerCommand(name: string) {
        registeredCmd = name;
      },
      logger: {
        info() {},
        warn() {},
        error() {},
      },
    };

    await antigravityPlugin(mockPi);

    expect(registeredId).toBe("google-antigravity");
    expect(registeredOptions).toBeDefined();
    if (!registeredOptions) throw new Error("Expected options to be registered");
    expect(registeredOptions.baseUrl).toBeUndefined();
    expect(registeredOptions.usage).toBeDefined();
    const usageProvider = registeredOptions.usage as AntigravityUsageProvider;
    expect(usageProvider.id).toBe("google-antigravity");
    expect(usageProvider.cacheVersion).toBe(3);
    expect("supports" in usageProvider ? usageProvider.supports : undefined).toBeUndefined();
    expect(registeredOptions.oauth).toBeDefined();
    expect(registeredCmd).toBe("agy");
  });

  it("exposes /agy slash-command autocomplete snippets and dynamic account ID completions", async () => {
    let commandSpec:
      | {
          description?: string;
          getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string; hint?: string }> | null;
          handler: (args: string, ctx?: unknown) => Promise<void> | void;
        }
      | undefined;

    await antigravityPlugin({
      registerProvider() {},
      registerCommand(_name: string, options: unknown) {
        commandSpec = options as typeof commandSpec;
      },
    });

    expect(commandSpec).toBeDefined();
    expect(typeof commandSpec?.getArgumentCompletions).toBe("function");

    const top = commandSpec?.getArgumentCompletions?.("") ?? [];
    expect(top.map((c) => c.label)).toEqual(AGY_SUBCOMMANDS.map((s) => s.name));
    for (const item of top) {
      expect(item.description).toBeTruthy();
      expect(item.hint).toBeTruthy();
    }

    const filtered = getAgyArgumentCompletions("ti") ?? [];
    expect(filtered).toEqual([
      {
        value: "tier ",
        label: "tier",
        description: "Probe account tier and Hydrogen entitlement",
        hint: "er [email|id]",
      },
    ]);

    const sampleAccounts = [
      {
        id: 7,
        email: "alice@example.com",
        isExpired: false,
        hasRefreshToken: true,
        disabledCause: null,
        dbPath: "/tmp/agent.db",
      },
    ];
    const tierTargets = getAgyArgumentCompletions("tier ", () => sampleAccounts) ?? [];
    expect(tierTargets).toHaveLength(1);
    expect(tierTargets[0]?.value).toBe("tier 7");
    expect(tierTargets[0]?.label).toBe("#7");
    expect(tierTargets[0]?.description).toContain("a***e@example.com");

    const hardFlags = getAgyArgumentCompletions("remove 7 --h", () => sampleAccounts) ?? [];
    expect(hardFlags).toEqual([
      {
        value: "remove 7 --hard",
        label: "--hard",
        description: "Permanently delete row from agent.db",
        hint: "ard",
      },
    ]);

    const messages: string[] = [];
    await commandSpec?.handler("doctor", {
      hasUI: true,
      ui: {
        notify(msg: string) {
          messages.push(msg);
        },
      },
    });
    expect(messages[0]).toContain("pi-antigravity-stealth Doctor");
    expect(messages[0]).toContain("OMP Patch Status:");
    expect(messages[0]).toContain("Host Runtime:");
  });

  it("parses pasted OAuth callback URLs, query strings, and bare codes safely", () => {
    expect(
      parseOAuthCallbackInput("http://127.0.0.1:51121/oauth-callback?code=abc123&state=st1", "st1")
    ).toEqual({ code: "abc123" });
    expect(parseOAuthCallbackInput("?code=xyz&state=st1", "st1")).toEqual({ code: "xyz" });
    expect(parseOAuthCallbackInput("4/0A-bare-code", "st1")).toEqual({ code: "4/0A-bare-code" });
    expect(() =>
      parseOAuthCallbackInput("http://127.0.0.1:51121/oauth-callback?code=abc&state=wrong", "st1")
    ).toThrow("OAuth state verification failed");
  });

  it("builds valid OAuth URL matching official agy CLI scopes and filters restricted scopes for 884354919052", () => {
    expect(ANTIGRAVITY_SCOPES).toContain("https://www.googleapis.com/auth/aicode");
    expect(ANTIGRAVITY_SCOPES).toContain("openid");

    // Client 884354919052- filters out aicode/openid to prevent Google 403 restricted_client
    const agyCliUrl = buildOAuthUrl({
      clientId: "884354919052-fakeagyclient0000000000000000000.apps.googleusercontent.com",
      redirectUri: "http://localhost:51121/auth/callback",
      state: "test-state",
      codeChallenge: "test-challenge",
    });
    expect(agyCliUrl.searchParams.get("client_id")).toBe(
      "884354919052-fakeagyclient0000000000000000000.apps.googleusercontent.com"
    );
    const agyScopes = (agyCliUrl.searchParams.get("scope") || "").split(" ");
    expect(agyScopes).not.toContain("https://www.googleapis.com/auth/aicode");
    expect(agyScopes).not.toContain("openid");

    // Legacy shared client 1071006060591- preserves all scopes including aicode and openid
    const officialUrl = buildOAuthUrl({
      clientId: "1071006060591-fakesharedclient000000000000000.apps.googleusercontent.com",
      redirectUri: "https://antigravity.google/oauth-callback",
      state: "test-state",
      codeChallenge: "test-challenge",
    });
    const officialScopes = (officialUrl.searchParams.get("scope") || "").split(" ");
    expect(officialScopes).toContain("https://www.googleapis.com/auth/aicode");
    expect(officialScopes).toContain("openid");
  });

  it("resolves redirect URI with custom port fallback", () => {
    expect(
      resolveRedirectUri({ clientId: "id", clientSecret: "sec", source: "builtin" }, 51122)
    ).toBe("http://127.0.0.1:51122/oauth-callback");
    expect(
      resolveRedirectUri({ clientId: "id", clientSecret: "sec", source: "agy" }, 51122)
    ).toBe("http://localhost:51122/auth/callback");
  });

  it("handles port fallback and in-process server replacement during loginWithBrowser", async () => {
    const prevId = process.env.ANTIGRAVITY_CLIENT_ID;
    const prevSecret = process.env.ANTIGRAVITY_CLIENT_SECRET;
    process.env.ANTIGRAVITY_CLIENT_ID = "884354919052-dummy.apps.googleusercontent.com";
    process.env.ANTIGRAVITY_CLIENT_SECRET = "dummy-secret";

    const controller1 = new AbortController();
    let onAuth1Resolved!: (url: string) => void;
    const authUrl1Promise = new Promise<string>((r) => {
      onAuth1Resolved = r;
    });

    try {
      // First login attempt
      const promise1 = loginWithBrowser({
        openBrowser: false,
        signal: controller1.signal,
        onAuth: (info) => {
          onAuth1Resolved(info.url);
        },
      });

      const authUrl1 = await authUrl1Promise;
      expect(authUrl1).toBeTruthy();
      expect(authUrl1).toContain("client_id=884354919052-dummy");

      // Second login attempt in same process should clean up first without EADDRINUSE
      const controller2 = new AbortController();
      let onAuth2Resolved!: (url: string) => void;
      const authUrl2Promise = new Promise<string>((r) => {
        onAuth2Resolved = r;
      });

      const promise2 = loginWithBrowser({
        openBrowser: false,
        signal: controller2.signal,
        onAuth: (info) => {
          onAuth2Resolved(info.url);
        },
      });

      const authUrl2 = await authUrl2Promise;
      expect(authUrl2).toBeTruthy();

      // promise1 should be superseded
      await expect(promise1).rejects.toThrow("Superseded");

      controller2.abort();
      await expect(promise2).rejects.toThrow("cancelled");
    } finally {
      closeActiveLoginServer();
      if (prevId !== undefined) process.env.ANTIGRAVITY_CLIENT_ID = prevId;
      else delete process.env.ANTIGRAVITY_CLIENT_ID;
      if (prevSecret !== undefined) process.env.ANTIGRAVITY_CLIENT_SECRET = prevSecret;
      else delete process.env.ANTIGRAVITY_CLIENT_SECRET;
    }
  });

  it("registers cleanly on Pi hosts where pi.logger is absent", async () => {
    let registeredId = "";
    await antigravityPlugin({
      registerProvider(id: string) {
        registeredId = id;
      },
      registerCommand() {},
    });
    expect(registeredId).toBe("google-antigravity");
  });

  it("parses GitHub releases/latest redirect tags without calling api.github.com", async () => {
    expect(parseReleaseTagFromLocation("/trefeon/pi-antigravity-stealth/releases/tag/v1.2.3")).toEqual({
      tag: "v1.2.3",
      version: "1.2.3",
    });
    expect(
      parseReleaseTagFromLocation("https://github.com/trefeon/pi-antigravity-stealth/releases/tag/v2.0.0-rc.1?foo=1")
    ).toEqual({
      tag: "v2.0.0-rc.1",
      version: "2.0.0-rc.1",
    });
    expect(parseReleaseTagFromLocation("/trefeon/pi-antigravity-stealth/releases/tag/")).toBeNull();

    const mockFetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://github.com/trefeon/pi-antigravity-stealth/releases/tag/v1.4.0" },
      })) as unknown as typeof fetch;

    const rel = await fetchLatestGitHubRelease(mockFetch);
    expect(rel).toEqual({ tag: "v1.4.0", version: "1.4.0" });
    expect(compareVersions("1.10.0", "1.2.0")).toBeGreaterThan(0);
    expect(compareVersions("1.2.0", "1.2.0-beta.1")).toBeGreaterThan(0);
  });

  it("detects install kinds safely and protects git checkouts from overwrite", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-detect-"));
    try {
      const gitRoot = path.join(tmp, "git-repo");
      fs.mkdirSync(path.join(gitRoot, ".git"), { recursive: true });
      fs.writeFileSync(path.join(gitRoot, "package.json"), JSON.stringify({ name: "pi-antigravity-stealth", version: "1.1.0" }));
      expect(detectInstall(gitRoot).kind).toBe("git");

      const scriptRoot = path.join(tmp, "script-install");
      fs.mkdirSync(scriptRoot, { recursive: true });
      fs.writeFileSync(path.join(scriptRoot, "package.json"), JSON.stringify({ name: "pi-antigravity-stealth", version: "1.1.0" }));
      fs.writeFileSync(path.join(scriptRoot, INSTALL_MARKER_FILE), JSON.stringify({ source: "github-release" }));
      expect(detectInstall(scriptRoot).kind).toBe("script");

      const ompGitRoot = path.join(tmp, ".omp", "plugins", "node_modules", "pi-antigravity-stealth");
      fs.mkdirSync(ompGitRoot, { recursive: true });
      fs.writeFileSync(path.join(ompGitRoot, "package.json"), JSON.stringify({ name: "pi-antigravity-stealth", version: "1.1.0" }));
      fs.writeFileSync(
        path.join(tmp, ".omp", "plugins", "package.json"),
        JSON.stringify({ dependencies: { "pi-antigravity-stealth": "github:trefeon/pi-antigravity-stealth" } })
      );
      expect(detectInstall(ompGitRoot).kind).toBe("omp-git");
    } finally {
      safeRm(tmp);
    }
  });

  it("caches GitHub release checks and self-updates script installs in place", async () => {
    resetUpdateMemory();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-update-test-"));
    try {
      const installDir = path.join(tmp, "installed");
      const statePath = path.join(tmp, "state.json");
      fs.mkdirSync(path.join(installDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(installDir, "package.json"), JSON.stringify({ name: "pi-antigravity-stealth", version: "1.1.0" }));
      fs.writeFileSync(path.join(installDir, "index.ts"), 'export { default } from "./src/index.ts";\n');
      fs.writeFileSync(path.join(installDir, "src", "index.ts"), "// v1.1.0\n");
      fs.writeFileSync(path.join(installDir, "src", "obsolete.ts"), "// old file\n");
      fs.writeFileSync(path.join(installDir, INSTALL_MARKER_FILE), JSON.stringify({ source: "github-release", version: "1.1.0" }));

      // Build a real archive of v1.2.0 using host tooling
      const payloadRoot = path.join(tmp, "payload", "pi-antigravity-stealth-v1.2.0");
      fs.mkdirSync(path.join(payloadRoot, "src"), { recursive: true });
      fs.writeFileSync(path.join(payloadRoot, "package.json"), JSON.stringify({ name: "pi-antigravity-stealth", version: "1.2.0" }));
      fs.writeFileSync(path.join(payloadRoot, "index.ts"), 'export { default } from "./src/index.ts";\n');
      fs.writeFileSync(path.join(payloadRoot, "src", "index.ts"), "// v1.2.0 updated\n");

      const isWin = process.platform === "win32";
      const archiveFile = path.join(tmp, isWin ? "release.zip" : "release.tar.gz");
      if (isWin) {
        const psRes = spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Compress-Archive -Path $env:SRC_DIR -DestinationPath $env:OUT_ZIP -Force",
          ],
          {
            env: { ...process.env, SRC_DIR: payloadRoot, OUT_ZIP: archiveFile },
            encoding: "utf8",
          }
        );
        expect(psRes.status).toBe(0);
      } else {
        const tarRes = spawnSync("tar", ["-C", path.join(tmp, "payload"), "-czf", archiveFile, "pi-antigravity-stealth-v1.2.0"], {
          encoding: "utf8",
        });
        expect(tarRes.status).toBe(0);
      }
      const archiveBytes = fs.readFileSync(archiveFile);

      let fetchCount = 0;
      const mockFetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        fetchCount++;
        if (url.endsWith("/releases/latest")) {
          return new Response(null, {
            status: 302,
            headers: { location: "/trefeon/pi-antigravity-stealth/releases/tag/v1.2.0" },
          });
        }
        if (url.includes("/releases/download/v1.2.0/")) {
          return new Response(archiveBytes, { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      }) as unknown as typeof fetch;

      const nowMs = 1_700_000_000_000;
      const check1 = await checkForUpdate({ root: installDir, statePath, now: () => nowMs, fetchImpl: mockFetch });
      expect(check1).toEqual({ current: "1.1.0", latest: "1.2.0", tag: "v1.2.0", error: null });
      expect(fetchCount).toBe(1);

      // Second check within 6h TTL answers from cache without network hit
      const check2 = await checkForUpdate({ root: installDir, statePath, now: () => nowMs + 60_000, fetchImpl: mockFetch });
      expect(check2.latest).toBe("1.2.0");
      expect(fetchCount).toBe(1);

      const res = await maybeAutoUpdate({
        root: installDir,
        statePath,
        now: () => nowMs + 60_000,
        fetchImpl: mockFetch,
      });
      expect(res.status).toBe("updated");
      expect(res.current).toBe("1.1.0");
      expect(res.latest).toBe("1.2.0");

      const updatedPkg = JSON.parse(fs.readFileSync(path.join(installDir, "package.json"), "utf8")) as { version: string };
      expect(updatedPkg.version).toBe("1.2.0");
      expect(fs.readFileSync(path.join(installDir, "src", "index.ts"), "utf8")).toContain("v1.2.0 updated");
      expect(fs.existsSync(path.join(installDir, "src", "obsolete.ts"))).toBe(false);

      // Subsequent run sees installed version matches latest
      const res2 = await maybeAutoUpdate({
        root: installDir,
        statePath,
        now: () => nowMs + 120_000,
        fetchImpl: mockFetch,
      });
      expect(res2.status).toBe("current");
    } finally {
      safeRm(tmp);
    }
  });

  it("builds shell-less browser launch commands preserving query ampersands on Windows", () => {
    const url = "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=xyz";
    expect(resolveBrowserLaunch(url, "win32")).toEqual({
      command: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", url],
    });
    expect(resolveBrowserLaunch(url, "darwin")).toEqual({ command: "open", args: [url] });
    expect(resolveBrowserLaunch(url, "linux")).toEqual({ command: "xdg-open", args: [url] });
  });

  it("verifies @oh-my-pi package ownership in findOmpAgentDistDir and ignores @earendil-works/pi-coding-agent", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-omp-dir-"));
    try {
      const piScope = path.join(tmp, "@earendil-works");
      fs.mkdirSync(path.join(piScope, "pi-coding-agent", "dist"), { recursive: true });
      fs.writeFileSync(
        path.join(piScope, "pi-coding-agent", "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent" })
      );
      expect(findOmpAgentDistDir([piScope])).toBeNull();

      const ompScope = path.join(tmp, "@oh-my-pi");
      fs.mkdirSync(path.join(ompScope, "pi-coding-agent", "dist"), { recursive: true });
      fs.writeFileSync(
        path.join(ompScope, "pi-coding-agent", "package.json"),
        JSON.stringify({ name: "@oh-my-pi/pi-coding-agent" })
      );
      expect(findOmpAgentDistDir([piScope, ompScope])).toBe(path.join(ompScope, "pi-coding-agent", "dist"));
    } finally {
      safeRm(tmp);
    }
  });

  it("loads unset Antigravity env vars from env files without overwriting explicit env or reading unrelated keys", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-env-"));
    const origId = process.env.ANTIGRAVITY_CLIENT_ID;
    const origSecret = process.env.ANTIGRAVITY_CLIENT_SECRET;
    const origVer = process.env.PI_AI_ANTIGRAVITY_VERSION;
    const origOther = process.env.UNRELATED_KEY;
    try {
      delete process.env.ANTIGRAVITY_CLIENT_ID;
      process.env.ANTIGRAVITY_CLIENT_SECRET = "already-set-secret";
      delete process.env.PI_AI_ANTIGRAVITY_VERSION;
      delete process.env.UNRELATED_KEY;

      const envPath = path.join(tmp, "antigravity.env");
      fs.writeFileSync(
        envPath,
        [
          "# comment",
          'export ANTIGRAVITY_CLIENT_ID="file-client-id.apps.googleusercontent.com"',
          "ANTIGRAVITY_CLIENT_SECRET=file-secret-ignored",
          "PI_AI_ANTIGRAVITY_VERSION=2.31.0 # inline comment",
          "UNRELATED_KEY=should-not-load",
        ].join("\n")
      );

      const count = loadAntigravityEnvFiles([envPath]);
      expect(count).toBe(2);
      expect(Reflect.get(process.env, "ANTIGRAVITY_CLIENT_ID")).toBe("file-client-id.apps.googleusercontent.com");
      expect(Reflect.get(process.env, "ANTIGRAVITY_CLIENT_SECRET")).toBe("already-set-secret");
      expect(Reflect.get(process.env, "PI_AI_ANTIGRAVITY_VERSION")).toBe("2.31.0");
      expect(Reflect.get(process.env, "UNRELATED_KEY")).toBeUndefined();
    } finally {
      if (origId !== undefined) process.env.ANTIGRAVITY_CLIENT_ID = origId;
      else delete process.env.ANTIGRAVITY_CLIENT_ID;
      if (origSecret !== undefined) process.env.ANTIGRAVITY_CLIENT_SECRET = origSecret;
      else delete process.env.ANTIGRAVITY_CLIENT_SECRET;
      if (origVer !== undefined) process.env.PI_AI_ANTIGRAVITY_VERSION = origVer;
      else delete process.env.PI_AI_ANTIGRAVITY_VERSION;
      if (origOther !== undefined) process.env.UNRELATED_KEY = origOther;
      else delete process.env.UNRELATED_KEY;
      safeRm(tmp);
    }
  });

  it("auto-patches OMP bundles, survives simulated upgrades, and honors revert", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-patch-"));
    try {
      const pkgDir = path.join(tmp, "pi-coding-agent");
      const distDir = path.join(pkgDir, "dist");
      const statePath = path.join(tmp, "patch-state.json");
      fs.mkdirSync(distDir, { recursive: true });

      const writeFakeOmp = (version: string, zstName: string) => {
        fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@oh-my-pi/pi-coding-agent", version }));
        const rules = {
          auth: {
            providers: [
              {
                id: "google-antigravity",
                loginWarning: "warn",
                login: {
                  scopes: [
                    "https://www.googleapis.com/auth/cloud-platform",
                    "https://www.googleapis.com/auth/userinfo.email",
                    "https://www.googleapis.com/auth/aicode",
                  ],
                },
              },
            ],
          },
          behavior: {
            quotaTiers: [
              {
                provider: "google-antigravity",
                tiers: [{ label: "google", models: ["gemini-3-pro"] }],
                fallbacks: [{ label: "google", substring: "gemini-" }],
              },
            ],
          },
        };
        fs.writeFileSync(path.join(distDir, zstName), Bun.zstdCompressSync(Buffer.from(JSON.stringify(rules))));
        const fakeCli = [
          "function f1(g,b){let id=b.bucketId?.toLowerCase()??\"\",gn=g?.displayName?.toLowerCase()??\"\";if(id.startsWith(\"gemini-\")||gn.includes(\"gemini\"))return[\"google\"];return[\"other\"];}",
          "function resolveOAuth(p,a){let passes=[{allowBlocked:!1,enforcePlanRequirement:r,enforceAccounts:e}];if(e)passes.push({allowBlocked:!1,enforcePlanRequirement:r,enforceAccounts:!1});if(passes.push({allowBlocked:!0,enforcePlanRequirement:r,enforceAccounts:e}),r)passes.push({allowBlocked:!0,enforcePlanRequirement:!1,enforceAccounts:e});if(e)passes.push({allowBlocked:!0,enforcePlanRequirement:!1,enforceAccounts:!1});return passes;}",
          "function m1(rep,lim){if(rep.provider!==\"anthropic\"&&rep.provider!==\"openai-codex\")return;return\"t\";}",
        ].join("\n");
        fs.writeFileSync(path.join(distDir, "cli.js"), fakeCli, "utf8");
      };

      writeFakeOmp("18.18.8", "rules.json-111.zst");
      const first = ensureOmpPatched({ distDir, statePath, now: () => 1000 });
      expect(first.status).toBe("patched");
      expect(first.changed).toBe(true);
      const patchedRules = JSON.parse(Bun.zstdDecompressSync(fs.readFileSync(path.join(distDir, "rules.json-111.zst"))).toString("utf8"));
      const hydroFamily = patchedRules.taxonomy?.collapse?.variantFamilies?.find(
        (f: { id: string }) => f.id === "gemini-4-hydrogen"
      );
      expect(hydroFamily).toBeDefined();
      expect(hydroFamily.members).toContain("gemini-4-hydrogen-medium");
      expect(hydroFamily.members).toContain("gemini-4-hydrogen-xhigh");
      const agTiers = patchedRules.behavior?.quotaTiers?.find(
        (q: { provider: string }) => q.provider === "google-antigravity"
      );
      const googleTier = agTiers?.tiers?.find((t: { label: string }) => t.label === "google");
      expect(googleTier?.models).toContain("gemini-4-hydrogen");
      expect(patchedRules.auth?.providers?.[0]?.login?.scopes).toEqual([
        "https://www.googleapis.com/auth/cloud-platform",
        "https://www.googleapis.com/auth/userinfo.email",
      ]);
      expect(checkCliCompatibility(fs.readFileSync(path.join(distDir, "cli.js"), "utf8"))).toEqual({
        summary: "patched",
        resolveOAuth: "patched",
        meter: "patched",
        compatible: true,
      });

      // Second check hits stat receipt
      const cached = ensureOmpPatched({ distDir, statePath, now: () => 2000 });
      expect(cached.status).toBe("already-patched");
      expect(cached.changed).toBe(false);

      // Simulate OMP upgrade replacing files
      fs.unlinkSync(path.join(distDir, "rules.json-111.zst"));
      writeFakeOmp("18.18.9", "rules.json-222.zst");
      const upgraded = ensureOmpPatched({ distDir, statePath, now: () => 3000 });
      expect(upgraded.status).toBe("patched");
      expect(upgraded.ompVersion).toBe("18.18.9");
      const verified = inspectOmpPatchStatus({ distDir, statePath, verifyFiles: true });
      expect(verified.status).toBe("already-patched");

      // Revert restores original unpatched files and suppresses auto-patch until forced
      const rev = revertOmpPatch({ distDir, statePath, now: () => 4000 });
      expect(rev.status).toBe("reverted");
      const afterRevert = ensureOmpPatched({ distDir, statePath, now: () => 5000 });
      expect(afterRevert.status).toBe("reverted");
      const reapplied = applyOmpPatch({ distDir, statePath, force: true, now: () => 6000 });
      expect(reapplied.status).toBe("patched");
    } finally {
      safeRm(tmp);
    }
  });

  it("syncs upstream Hub, CLI, and OMP versions cleanly via applyUpstreamSync", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-sync-"));
    try {
      fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "scripts"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });

      fs.writeFileSync(
        path.join(tmp, "package.json"),
        JSON.stringify(
          {
            name: "pi-antigravity-stealth",
            version: "1.2.2",
            devDependencies: { "@oh-my-pi/pi-ai": "^18.18.8", "@oh-my-pi/pi-coding-agent": "^18.18.8" },
          },
          null,
          2
        )
      );
      fs.writeFileSync(
        path.join(tmp, "src", "constants.ts"),
        'export const FALLBACK_VERSION = "2.31.0";\nexport const FALLBACK_CL = "6379060755038208";\nexport const CLI_BASELINE_VERSION = "1.5.5";\n'
      );
      fs.writeFileSync(
        path.join(tmp, "scripts", "antigravity-unpause-extension.ts"),
        'process.env.PI_AI_ANTIGRAVITY_VERSION ??= "2.31.0";\nprocess.env.PI_AI_ANTIGRAVITY_CL ??= "6379060755038208";\n'
      );
      fs.writeFileSync(
        path.join(tmp, "README.md"),
        "manifest (`2.31.0`, CL `6379060755038208`)\nUser-Agent: antigravity/hub/2.31.0 (aidev_client; os_type=windows; arch=amd64; cl=6379060755038208)\n"
      );

      const outcome = applyUpstreamSync(tmp, {
        hubVersion: "2.32.0",
        hubCL: "7777777777777777",
        cliVersion: "1.5.6",
        ompVersion: "18.18.9",
        bumpPatch: true,
      });

      expect(outcome.needsRelease).toBe(true);
      expect(outcome.newVersion).toBe("1.2.3");
      expect(outcome.changedFiles).toContain("src/constants.ts");
      expect(outcome.changedFiles).toContain("package.json");
      expect(fs.readFileSync(path.join(tmp, "src", "constants.ts"), "utf8")).toContain('FALLBACK_VERSION = "2.32.0"');
      expect(fs.readFileSync(path.join(tmp, "README.md"), "utf8")).toContain("antigravity/hub/2.32.0");
    } finally {
      safeRm(tmp);
    }
  });

  it("escapes OAuth error output before reflecting it into callback HTML", () => {
    expect(escapeHtml('<script>alert("x")</script>')).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"
    );
    expect(escapeHtml("a&b'c")).toBe("a&amp;b&#39;c");
  });

  it("removes accounts only on exact id or exact email match", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-remove-"));
    const prevUserProfile = process.env.USERPROFILE;
    const prevHome = process.env.HOME;
    try {
      fs.mkdirSync(path.join(tmpHome, ".omp", "agent"), { recursive: true });
      process.env.USERPROFILE = tmpHome;
      process.env.HOME = tmpHome;

      expect(saveAccountToAgentDb({ access_token: "t1", refresh_token: "r1", email: "alice@x.com", projectId: "p" })).toBe(true);
      expect(saveAccountToAgentDb({ access_token: "t2", refresh_token: "r2", email: "malice@x.com", projectId: "p" })).toBe(true);
      expect(listStoredAccounts()).toHaveLength(2);

      // Substring of both emails must not delete either account
      const partial = removeStoredAccount("ice@x.com", true);
      expect(partial.success).toBe(false);
      expect(partial.affected).toBe(0);
      expect(listStoredAccounts()).toHaveLength(2);

      // Exact email (case-insensitive) deletes exactly one account
      const exact = removeStoredAccount("Alice@X.com", true);
      expect(exact.success).toBe(true);
      expect(exact.affected).toBe(1);
      const remaining = listStoredAccounts().map((a) => a.email);
      expect(remaining).toEqual(["malice@x.com"]);
    } finally {
      if (prevUserProfile !== undefined) process.env.USERPROFILE = prevUserProfile;
      else delete process.env.USERPROFILE;
      if (prevHome !== undefined) process.env.HOME = prevHome;
      else delete process.env.HOME;
      safeRm(tmpHome);
    }
  });

  it("detects 403 Terms of Service violation in probeAccountInference and auto-quarantines", async () => {
    const healthyAcc = {
      id: 101,
      email: "healthy@x.com",
      token: "tok-healthy",
      isExpired: false,
      hasRefreshToken: true,
      disabledCause: null,
      dbPath: "memory",
    };

    const bannedAcc = {
      id: 102,
      email: "banned@x.com",
      token: "tok-banned",
      isExpired: false,
      hasRefreshToken: true,
      disabledCause: null,
      dbPath: "memory",
    };

    // Mock fetch
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>)?.["Authorization"] || "";
      if (auth.includes("tok-healthy")) {
        return new Response('data: {"response":{"candidates":[]}}', { status: 200 });
      }
      if (auth.includes("tok-banned")) {
        return new Response(
          JSON.stringify({
            error: {
              code: 403,
              message:
                "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.",
              status: "PERMISSION_DENIED",
            },
          }),
          { status: 403 }
        );
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const resHealthy = await probeAccountInference(healthyAcc, mockFetch);
    expect(resHealthy.status).toBe("healthy");

    const resBanned = await probeAccountInference(bannedAcc, mockFetch);
    expect(resBanned.status).toBe("banned");
    expect(resBanned.message).toContain("Terms of Service");
  });

  it("audits accounts and automatically quarantines banned accounts in agent.db", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-audit-"));
    const prevUserProfile = process.env.USERPROFILE;
    const prevHome = process.env.HOME;
    try {
      fs.mkdirSync(path.join(tmpHome, ".omp", "agent"), { recursive: true });
      process.env.USERPROFILE = tmpHome;
      process.env.HOME = tmpHome;

      saveAccountToAgentDb({ access_token: "tok-h", email: "h@x.com", projectId: "p" });
      saveAccountToAgentDb({ access_token: "tok-b", email: "b@x.com", projectId: "p" });

      const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        const auth = (init?.headers as Record<string, string>)?.["Authorization"] || "";
        if (auth.includes("tok-h")) {
          return new Response("data: ok", { status: 200 });
        }
        return new Response(
          JSON.stringify({
            error: {
              code: 403,
              message: "This service has been disabled in this account for violation of Terms of Service.",
              status: "PERMISSION_DENIED",
            },
          }),
          { status: 403 }
        );
      }) as unknown as typeof fetch;

      const report = await auditAndQuarantineAccounts(true, mockFetch);
      expect(report.total).toBe(2);
      expect(report.active).toBe(2);
      expect(report.healthy).toBe(1);
      expect(report.quarantined).toBe(1);

      const accountsAfter = listStoredAccounts();
      expect(accountsAfter).toHaveLength(1);
      expect(accountsAfter[0]?.email).toBe("h@x.com");
      expect(accountsAfter.find((a) => a.email === "b@x.com")).toBeUndefined();

      // Test purgeBannedAccounts
      saveAccountToAgentDb({ access_token: "tok-tos", email: "tos@x.com", projectId: "p" });
      markAccountDisabled("tos@x.com", "403: Terms of Service violation");
      expect(listStoredAccounts()).toHaveLength(2);
      const purgeRes = purgeBannedAccounts();
      expect(purgeRes.purged).toBe(1);
      expect(listStoredAccounts()).toHaveLength(1);
      expect(listStoredAccounts()[0]?.email).toBe("h@x.com");
    } finally {
      if (prevUserProfile !== undefined) process.env.USERPROFILE = prevUserProfile;
      else delete process.env.USERPROFILE;
      if (prevHome !== undefined) process.env.HOME = prevHome;
      else delete process.env.HOME;
      safeRm(tmpHome);
    }
  });

  it("builds a 1:1 agy-shaped inference envelope and headers", async () => {
    const envelope = buildAntigravityProbeEnvelope("proj", "gemini-3.8-flash-high");
    expect(Object.keys(envelope).sort()).toEqual(
      ["model", "project", "request", "requestId", "userAgent"].sort()
    );
    expect(envelope.userAgent).toBe("antigravity");
    expect(envelope.requestId).toMatch(/^agent\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36}\/\d+$/);
    expect(envelope.request.labels.cascade_id).toBe(envelope.request.labels.root_cascade_id);
    expect(envelope.request.labels.used_non_gemini_model).toBe("false");
    expect(envelope.request.sessionId).toMatch(/^-?\d+$/);

    const h1 = await buildInferenceRequestHeaders("tok");
    const lower = Object.fromEntries(Object.entries(h1).map(([k, v]) => [k.toLowerCase(), v]));
    expect(lower["accept"]).toBe("text/event-stream");
    expect(lower["accept-encoding"]).toBe("gzip");
    expect(lower["content-type"]).toBe("application/json");
    expect(lower["user-agent"]).toMatch(/^antigravity\/hub\/\d+\.\d+\.\d+ \(aidev_client; /);
    expect(lower["x-cloudaicompanion-trace-id"]).toMatch(/^[0-9a-f-]{36}$/);
    // Forbidden third-party fingerprints must never appear on inference.
    expect(lower["x-goog-api-client"]).toBeUndefined();
    expect(lower["client-metadata"]).toBeUndefined();

    const h2 = await buildInferenceRequestHeaders("tok");
    expect(h2["x-cloudaicompanion-trace-id"]).not.toBe(h1["x-cloudaicompanion-trace-id"]);

    const c = await buildControlRequestHeaders("tok");
    expect(c["Accept-Encoding"]).toBe("gzip");
    expect(c["x-goog-api-client"]).toBeUndefined();
  });

  it("passes the 1:1 wire-signature audit and resolves OAuth client provenance", async () => {
    const prevId = process.env.ANTIGRAVITY_CLIENT_ID;
    const prevSecret = process.env.ANTIGRAVITY_CLIENT_SECRET;
    delete process.env.ANTIGRAVITY_CLIENT_ID;
    delete process.env.ANTIGRAVITY_CLIENT_SECRET;
    try {
      // Custom env wins over every other source.
      process.env.ANTIGRAVITY_CLIENT_ID = "custom-id.apps.googleusercontent.com";
      process.env.ANTIGRAVITY_CLIENT_SECRET = "custom-secret";
      const envCreds = resolveOAuthClientCredentials();
      expect(envCreds.source).toBe("env");
      expect(isUsingAgyClientOAuth(envCreds)).toBe(false);
      expect(resolveRedirectUri(envCreds)).toContain("/oauth-callback");
      delete process.env.ANTIGRAVITY_CLIENT_ID;
      delete process.env.ANTIGRAVITY_CLIENT_SECRET;

      // Without env or cache, resolution falls back to the OMP builtin pair.
      const fallbackCreds = resolveOAuthClientCredentials();
      expect(["builtin", "agy", "none"]).toContain(fallbackCreds.source);
    } finally {
      if (prevId !== undefined) process.env.ANTIGRAVITY_CLIENT_ID = prevId;
      else delete process.env.ANTIGRAVITY_CLIENT_ID;
      if (prevSecret !== undefined) process.env.ANTIGRAVITY_CLIENT_SECRET = prevSecret;
      else delete process.env.ANTIGRAVITY_CLIENT_SECRET;
    }

    const report = await auditHubSignature((async () => {
      const body = "version: 9.9.9\nversion: 9.9.9-12345\n";
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch);
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId["ua-format"]?.status).toBe("ok");
    // Mock manifest advertises 9.9.9, so parity warns rather than failing.
    expect(byId["ua-parity"]?.status).toBe("warn");
    expect(byId["inference-headers"]?.status).toBe("ok");
    expect(byId["control-headers"]?.status).toBe("ok");
    expect(byId["envelope"]?.status).toBe("ok");
    expect(byId["trace-id"]?.status).toBe("ok");
    expect(report.failed).toBe(0);
  });

  it("extracts and pair-verifies the agy OAuth client from a local binary", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-agy-"));
    try {
      // Synthetic binary blob carrying two client IDs and two secrets
      // (assembled at runtime; credentials never live in this repository).
      const idA = `${"884354919052".slice(0, 12)}-${"agyfirstparty".repeat(2).slice(0, 24)}.apps.googleusercontent.com`;
      const idB = `${"107100606059".slice(0, 12)}1-${"sharedlegacycli".slice(0, 24)}.apps.googleusercontent.com`;
      const secA = `GOCSPX-${"agy-secret-value-1234567890ab"}`;
      const secB = `GOCSPX-${"shared-secret-value-9876543210"}`;
      const blob = [
        `clientA=${idA}`,
        `clientB=${idB}`,
        `secretA=${secA}`,
        `secretB=${secB}`,
        "padding ".repeat(400_000),
      ].join("\n");
      const binaryPath = path.join(tmp, "agy-fake.exe");
      fs.writeFileSync(binaryPath, blob);

      const candidates = extractAgyOAuthCandidates(binaryPath);
      // 2 ids x 2 secret runs x expanded prefix lengths; the run containing
      // the true secret must appear at its exact 28-char position.
      expect(candidates.length).toBeGreaterThan(4);
      expect(candidates.some((c) => c.clientId === idA && c.clientSecret === secA)).toBe(true);
      expect(candidates.some((c) => c.clientId === idB && c.clientSecret === secB)).toBe(true);

      // Pairing probe: secret A belongs to id A, secret B to id B.
      const probeFetch = (async (_url: unknown, init?: RequestInit) => {
        const body = String(init?.body ?? "");
        const paired =
          (body.includes(idA) && body.includes(secA)) || (body.includes(idB) && body.includes(secB));
        return new Response(
          paired ? '{"error":"invalid_grant"}' : '{"error":"invalid_client"}',
          { status: paired ? 400 : 401 }
        );
      }) as unknown as typeof fetch;

      const pair = await pairAgyOAuthClient(candidates, probeFetch);
      expect(pair).not.toBeNull();
      expect(pair).toEqual({ clientId: idA, clientSecret: secA });

      // Cache round-trip.
      const cachePath = path.join(tmp, "agy-oauth.json");
      expect(readAgyClientCache(cachePath)).toBeNull();
      expect(writeAgyClientCache(cachePath, pair!, { source: "agy-binary", binaryPath })).toBe(true);
      const cached = readAgyClientCache(cachePath);
      expect(cached?.clientId).toBe(idA);
      expect(cached?.clientSecret).toBe(secA);
      expect(cached?.source).toBe("agy-binary");
    } finally {
      safeRm(tmp);
    }
  });

  it("auto-follows the agy binary: unchanged identity hits the cache, a changed binary re-extracts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-follow-"));
    try {
      const makeBlob = (suffix: string) => {
        const idA = `${"884354919052".slice(0, 12)}-${"agyfirstparty".repeat(2).slice(0, 24)}.apps.googleusercontent.com`;
        const sec = `GOCSPX-${"agy-secret-value-" + suffix}`.slice(0, 7 + 28);
        return { idA, sec, blob: `client=${idA}\nsecret=${sec}\n${"padding ".repeat(400_000)}` };
      };
      const v1 = makeBlob("111111111111");
      const binaryPath = path.join(tmp, "agy-fake.bin");
      fs.writeFileSync(binaryPath, v1.blob);

      const cachePath = path.join(tmp, "agy-oauth.json");
      const r1 = await resolveAgyOAuthPair({ cachePath, binaryPath, trustFirstCandidate: true });
      expect(r1?.fromCache).toBe(false);
      const identity1 = { size: fs.statSync(binaryPath).size, mtimeMs: fs.statSync(binaryPath).mtimeMs };

      // Unchanged binary: served from cache without re-extraction.
      const r2 = await resolveAgyOAuthPair({ cachePath, binaryPath, trustFirstCandidate: true });
      expect(r2?.fromCache).toBe(true);
      expect(r2?.pair.clientSecret).toBe(r1?.pair.clientSecret);

      // agy self-updated: new bytes → new mtime → cache must be refreshed.
      const v2 = makeBlob("222222222222");
      fs.writeFileSync(binaryPath, v2.blob);
      const past = new Date(identity1.mtimeMs - 60_000);
      fs.utimesSync(binaryPath, past, past);

      const r3 = await resolveAgyOAuthPair({ cachePath, binaryPath, trustFirstCandidate: true });
      expect(r3?.fromCache).toBe(false);
      expect(r3?.pair.clientSecret).toBe(v2.sec);
      expect(r3?.pair.clientSecret).not.toBe(v1.sec);

      // Binary removed but cache present: last known pair still served.
      fs.rmSync(binaryPath);
      const r4 = await resolveAgyOAuthPair({ cachePath, binaryPath, trustFirstCandidate: true });
      expect(r4?.fromCache).toBe(true);
      expect(r4?.pair.clientSecret).toBe(v2.sec);
    } finally {
      safeRm(tmp);
    }
  });

  it("installs the official agy CLI from a release manifest with sha512 verification", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ag-install-"));
    try {
      const home = path.join(tmp, "home");
      process.env.USERPROFILE = home;
      process.env.HOME = home;

      const blob = Buffer.from("B".repeat(2_000_000));
      const sha512 = nodeCrypto.createHash("sha512").update(blob).digest("hex");
      const manifest = { version: "9.9.9", url: "https://storage.googleapis.com/fake/cli_windows_x64.exe", sha512 };
      const progress: string[] = [];
      const fakeFetch = (async (url: string | URL) => {
        if (String(url).endsWith("windows_amd64.json")) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        return new Response(blob, { status: 200 });
      }) as unknown as typeof fetch;

      // Bare .exe artifact (Windows shape) — download + verify + place.
      const r1 = await installAgyCli({ platform: "win32", customFetch: fakeFetch, onProgress: (m) => progress.push(m) });
      expect(r1.status).toBe("installed");
      expect(r1.version).toBe("9.9.9");
      const dest = pluginOwnedAgyBinaryPath("win32");
      expect(fs.existsSync(dest)).toBe(true);
      expect(fs.statSync(dest).size).toBe(blob.length);

      // Second call without force → already-current.
      const r2 = await installAgyCli({ platform: "win32", customFetch: fakeFetch });
      expect(r2.status).toBe("already-current");

      // Corrupt artifact → sha mismatch, nothing installed over the good file.
      const badManifest = { ...manifest, sha512: "0".repeat(128) };
      const badFetch = (async (url: string | URL) => {
        if (String(url).endsWith("windows_amd64.json")) {
          return new Response(JSON.stringify(badManifest), { status: 200 });
        }
        return new Response(blob, { status: 200 });
      }) as unknown as typeof fetch;
      const r3 = await installAgyCli({ platform: "win32", customFetch: badFetch, force: true });
      expect(r3.status).toBe("failed");
      expect(r3.error).toContain("SHA-512 mismatch");
      expect(fs.readFileSync(dest).length).toBe(blob.length); // good copy untouched

      // tar.gz artifact (Linux shape): build a real tar fixture with system tar.
      const innerName = process.platform === "win32" ? "antigravity.exe" : "antigravity";
      const innerPath = path.join(tmp, "pkg", innerName);
      fs.mkdirSync(path.dirname(innerPath), { recursive: true });
      fs.writeFileSync(innerPath, "C".repeat(2_000_000));
      const tarPath = path.join(tmp, "cli.tar.gz");
      const tar = spawnSync("tar", ["-czf", tarPath, "-C", path.dirname(innerPath), innerName]);
      if (tar.status === 0) {
        const tarBytes = fs.readFileSync(tarPath);
        const tarSha = nodeCrypto.createHash("sha512").update(tarBytes).digest("hex");
        const linuxManifest = { version: "9.9.9", url: "https://storage.googleapis.com/fake/cli_linux_x64.tar.gz", sha512: tarSha };
        const tarFetch = (async (url: string | URL) => {
          if (String(url).endsWith("linux_amd64.json")) {
            return new Response(JSON.stringify(linuxManifest), { status: 200 });
          }
          return new Response(tarBytes, { status: 200 });
        }) as unknown as typeof fetch;
        const r4 = await installAgyCli({ platform: "linux", customFetch: tarFetch });
        expect(r4.status).toBe("installed");
        const linuxDest = pluginOwnedAgyBinaryPath("linux");
        expect(fs.existsSync(linuxDest)).toBe(true);
        expect(fs.statSync(linuxDest).size).toBe(2_000_000);
      }
    } finally {
      safeRm(tmp);
      const prevHome = process.env.HOME;
      delete process.env.USERPROFILE;
      if (prevHome !== undefined) process.env.HOME = prevHome;
      else delete process.env.HOME;
    }
  });
});
