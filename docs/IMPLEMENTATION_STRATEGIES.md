# Implementation Strategies & Tradeoffs (Postmortem - Project Paused)

> [!CAUTION]
> **Project Paused (Updated December 16, 2026):** Strategies 1-5 below (all legacy Cloud Code Assist / `agy acp` paths) remain exposed to Google backend `403 TOS_VIOLATION` account suspensions and server-side payload `429 RESOURCE_EXHAUSTED` blocks. Do not deploy or run them on Google accounts you cannot afford to lose. For sanctioned third-party harness access, see Strategy 6 (Google's December 2026 30-day Ultra-only `google-ai-plan` pilot through January 9, 2027) or use `GEMINI_API_KEY` / `google-vertex` ([`../README.md`](../README.md)).

To evaluate integrating Google Antigravity into OMP or Pi, five architectural paths have been tested across the ecosystem:

---

## Comparison Matrix

| Dimension | Strategy 1: Plugin (`pi-antigravity-stealth`) | Strategy 2: Binary/Zstd Patcher | Strategy 3: Upstream Fork | Strategy 4: Standalone Local Proxy | Strategy 5: Native `agy acp` Bridge |
|---|---|---|---|---|---|
| **Maintenance** | Low (No edits to `node_modules`) | Low (Post-update script) | High (Syncing upstream commits) | Medium (Independent daemon) | High (Stateful ACP + MCP shim) |
| **Update Survival** | Survives `omp update` | Must re-run after `omp update` | Requires custom build/install | Survives all updates | Upstream OMP built-in (`antigravity-cli`) |
| **Ban / 429 Risk** | **HIGH** (`403 TOS_VIOLATION` + payload `429`) | **HIGH** (Default OMP client + payload `429`) | **HIGH** (Payload `429` + backend ToS check) | **HIGH** (Non-`agy` transport + payload `429`) | **UNRESOLVED / HIGH** (Payload `429` `wontfix` + `#19343` suspensions) |
| **Current Status** | **Paused / Do Not Use** | **Paused / Revert with `--revert`** | Not viable | Not safe | **Retired upstream** (`#19343`, `#20351`, `#21048`) |

---

## November 2026 Enforcement Postmortem

Investigations across `can1357/oh-my-pi`, `earendil-works/pi`, and `NousResearch/hermes-agent` establish why none of these workarounds eliminate account risk:

1. **Client-agnostic payload classification (`can1357/oh-my-pi#19319`, `#19609`, `#20351`):** Even when the official `agy` binary sends requests over its own HTTP/TLS stack with its own OAuth token via `agy acp`, Google's backend returns `429 RESOURCE_EXHAUSTED` whenever OMP's system instructions (isolated to line 1 of `system-prompt.md` in `#20351`) or bridged MCP tool schemas appear in the request, while single-sentence prompts on the same account succeed. Upstream triaged payload evasion as `wontfix`.
2. **Continued `403 TOS_VIOLATION` suspension reports (`#18341`, `#19343`, `#19526`, `#21048`):** Suspensions have been reported across both direct Cloud Code Assist HTTP clients and ACP subprocess integrations, as well as multi-account pooling on a single IP/machine. Repeat violations after appeal result in permanent account bans (`google-gemini/gemini-cli#20632`).
3. **Upstream consensus & Antigravity retirement:** Pi Coding Agent (`earendil-works/pi`, commit `fe66edd943`) deleted Antigravity support completely; Hermes Agent (`NousResearch/hermes-agent#50492`) deleted in-tree Google OAuth providers; and on November 27, 2026 OMP closed `antigravity-cli` tracking issues (`#19343`, `#19526`, `#21048`) announcing it is **retiring the Antigravity integrations** in favor of a supported replacement.

---

## Historical Breakdown of Strategies

### Strategy 1: Native Extension Escape Hatch (Paused)

OMP's `@oh-my-pi/pi-ai/src/registry/oauth/index.ts` exposes `customOAuthProviders`:
```typescript
export function providerPauseReason(provider: string): string | undefined {
    return customOAuthProviders.has(provider) ? undefined : providerDisabledReason(provider);
}
```

Registering `google-antigravity` via an extension bypasses OMP's local `disabled` rule, loads rows from `agent.db`, and allows Hub `User-Agent` / `agy` OAuth client alignment.
* **Limitation:** Does not protect accounts from server-side ToS enforcement, `403 TOS_VIOLATION` bans, or payload-based `429` blocks.

---

### Strategy 2: Automated Global Zstandard Patcher (Paused)

The runtime bundle in `@oh-my-pi/pi-coding-agent/dist/rules.json-*.zst` was patched in-place using Bun's Zstandard APIs (`scripts/patch-omp.ts`).
* **Limitation:** Re-enables local `google-antigravity` routing with identical server-side enforcement risk and resets on every `omp update`. Revert with `bun run scripts/patch-omp.ts --revert` or `omp update`.

---

### Strategy 3: Upstream Fork of `can1357/oh-my-pi`

Maintaining a custom fork to strip `disabled` rules and customize headers or refresh pacing.
* **Limitation:** Still emits third-party harness prompts and tool definitions to `daily-cloudcode-pa.googleapis.com` and hits the exact same `429` / `403` backend enforcement.

---

### Strategy 4: Local Stand-in Gateway Bridge

Running a local proxy daemon on `127.0.0.1` exposing `/v1/chat/completions` or `/v1/messages` backed by stored Antigravity OAuth credentials.
* **Limitation:** Verified in `can1357/oh-my-pi#19570` (`cli-api-proxy`) to hit the same server-side prompt `429` rejections alongside third-party OAuth ToS exposure.

---

### Strategy 5: Native `agy acp` Subprocess Provider

Spawning Google's official `agy acp` binary and bridging host tools via MCP (`antigravity-cli` in OMP `v18.20.x+`, or community ACP plugins in Hermes).
* **Limitation:** Google supports ACP for editor integrations where `agy` runs its own prompt and tools, not as a hollowed-out model pipe for external harnesses. Users report immediate `429 RESOURCE_EXHAUSTED` blocks on default OMP prompts (`#19388`, `#19609`, `#20351`) and unresolved `403 TOS_VIOLATION` suspension risk (`#19343`, `#19526`, `#21048`). Retired upstream on November 27, 2026.

---

### Strategy 6: Sanctioned Google AI Plan (`google-ai-plan` via Interactions API + DPoP)

Using Google's sanctioned per-user quota endpoint (`POST https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota`) with loopback OAuth + PKCE + RFC 9449 P-256 DPoP-bound refresh tokens and scope `https://www.googleapis.com/auth/generative-language.peruserquota`.
* **Status (December 16, 2026):** Active as a **30-day pilot through January 9, 2027**, restricted exclusively to personal **Google AI Ultra** (`@gmail.com`) accounts (Google AI Pro, Free, Plus, Workspace, Education, and Business accounts are excluded). Approved pilot harnesses already include **Amp, fx (Vercel), Hermes Agent, omp, OpenClaw, OpenCode, and Pi** natively.
* **Quota & Models:** Uses a separate pooled monthly bonus allowance with zero impact on Antigravity, Gemini, or AI Studio quotas, with 7-day OAuth token re-verification. Gemini-only roster (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite`; no Claude or GPT-OSS). Each harness must hold its **own Google-approved** `Desktop app` OAuth client ID. A zero-credential reference module is staged in [`../src/google-ai-plan.ts`](../src/google-ai-plan.ts); see [`GOOGLE_AI_PLAN_ROADMAP.md`](GOOGLE_AI_PLAN_ROADMAP.md).
