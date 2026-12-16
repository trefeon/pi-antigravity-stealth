# Upstream Disable Analysis (PR #18622 Autopsy)

> [!CAUTION]
> **Project Paused (November 2026):** Do not use `pi-antigravity-stealth` to bypass OMP's provider pause. Unpausing `google-antigravity` via `customOAuthProviders` only removes OMP's client-side guard; it does not prevent Google backend `403 TOS_VIOLATION` account bans or server-side payload `429` blocks ([`#18341`](https://github.com/can1357/oh-my-pi/issues/18341), [`#19319`](https://github.com/can1357/oh-my-pi/issues/19319), [`#19343`](https://github.com/can1357/oh-my-pi/issues/19343), [`#19526`](https://github.com/can1357/oh-my-pi/issues/19526)).

## 1. Context: Why Upstream Disabled Antigravity

In early November 2026, Google initiated an automated enforcement sweep on Cloud Code Assist (Antigravity) OAuth client usage:
* **Issue [#18341](https://github.com/can1357/oh-my-pi/issues/18341)**: Users reported receiving `403 PERMISSION_DENIED: This service has been disabled in this account for violation of Terms of Service. Error ID: ...`
* **Issue [#18499](https://github.com/can1357/oh-my-pi/issues/18499)**: Multiple users requested disabling Antigravity login out-of-the-box so new users wouldn't unintentionally burn their primary Google accounts.
* **PR [#18622](https://github.com/can1357/oh-my-pi/pull/18622)**: Authored by maintainer `H4vC`, reviewed by `roboomp`, merged into OMP `v18.18.4` (commit `8895c0fa328`). Upstream briefly tested a `login-warning` in `v18.18.7`, then re-applied hard `disabled` on `google-antigravity` in `packages/catalog/src/compat/rules/auth/google-antigravity.kdl` directing users to `GEMINI_API_KEY` or `google-vertex`. Meanwhile, OMP's newer `agy acp` provider (`antigravity-cli`) also received suspension reports in [`#19343`](https://github.com/can1357/oh-my-pi/issues/19343) and [`#19526`](https://github.com/can1357/oh-my-pi/issues/19526) and payload-dependent `429` rejections in [`#19319`](https://github.com/can1357/oh-my-pi/issues/19319).
---

## 2. Technical Mechanics of the Hard-Pause

### Step A: The KDL Grammar Addition
Upstream added a new `disabled "<reason>"` node in `packages/catalog/src/compat/rules/auth/google-antigravity.kdl`:

```kdl
auth "google-antigravity" {
	name "Google Antigravity (Gemini, Claude, GPT-OSS)"
	disabled "Google may restrict accounts that use Antigravity outside its own apps, so this provider is paused for now."
	login "oauth-code" { ... }
}
```

### Step B: Compilation into `rules.json`
`bun scripts/compile-compat.ts` compiles the KDL rules into a single JSON catalog schema:
```json
{
  "id": "google-antigravity",
  "name": "Google Antigravity (Gemini, Claude, GPT-OSS)",
  "disabled": "Google may restrict accounts that use Antigravity outside its own apps, so this provider is paused for now.",
  ...
}
```

### Step C: Zstandard Compression at Build Time
During package build, `@oh-my-pi/pi-coding-agent` serializes and compresses the entire ruleset using Zstandard into `dist/rules.json-p22aeenf.zst`.

At runtime in `cli.js`:
```javascript
var Sc;
var LQ = x(() => {
    Sc = JSON.parse(Bun.zstdDecompressSync(Rki.readFileSync(Eki.resolve(import.meta.dir, Aki))).toString("utf8"));
});
var y4n, jDi;
var nP = x(() => {
    LQ();
    y4n = Sc.auth.providers;
    jDi = Object.fromEntries(y4n.map(e => [e.id, e]));
});
```

### Step D: Execution-Path Blocking
The pause is enforced at three distinct interception points:

1. **Credential Pool Isolation**:
   ```javascript
   function iv(providerId) {
       return qme.has(providerId) ? void 0 : Fqt(providerId); // Fqt returns jDi[e]?.disabled
   }
   ```
   When `iv("google-antigravity")` returns a string, `AuthStorage` excludes all `google-antigravity` rows from `~/.omp/agent/agent.db`. The credentials remain in SQLite, but are never loaded into the active session pool.

2. **Model Discovery Suppression**:
   Without an active credential loaded in `AuthStorage`, `model-registry.ts`'s `#collectBuiltInModelManagerOptions` skips creating the model manager:
   ```typescript
   if (!isAuthenticated(key)) {
       continue; // google-antigravity is skipped
   }
   ```
   Result: `omp models` shows 0 models for Antigravity.

3. **Runtime Execution Block**:
   If a request attempts to bypass discovery via direct invocation or `config.yml` `modelRoles`, `assertProviderEnabled("google-antigravity")` checks `providerPauseReason` and throws:
   ```typescript
   throw new AIError.ProviderDisabledError(provider, reason);
   ```

---

## 3. Why Standard Configuration Overrides Failed

| User Method Attempted | Why It Fails |
|---|---|
| Remove from `disabledProviders` in `config.yml` | `disabledProviders` is an opt-out list. The `disabled` auth rule is evaluated in the core auth registry independent of user settings. |
| Add manual models to `models.yml` | A custom `models.yml` entry without a custom `baseUrl` delegates to the built-in provider, which triggers `assertProviderEnabled` and aborts. |
| Set `GOOGLE_APPLICATION_CREDENTIALS` or API keys | Antigravity uses Cloud Code Assist OAuth tokens with specific Google OAuth scopes and hooks, not standard Gemini API keys. |
| Re-running `omp login google-antigravity` | The login CLI checks `providerPauseReason` and outright refuses the flow. |

---

## 4. Historical Extension Mechanism (Paused - Do Not Use)

By registering an OAuth provider under `google-antigravity` via OMP's extension API, `customOAuthProviders.has("google-antigravity")` evaluates to `true`.

As designed by upstream:
```typescript
export function providerPauseReason(provider: string): string | undefined {
    return customOAuthProviders.has(provider) ? undefined : providerDisabledReason(provider);
}
```

Technically, this bypasses OMP's local guard:
1. Unlocks `providerPauseReason`, allowing OMP's session pool to load stored accounts from `agent.db`.
2. Re-enables model discovery for built-in Antigravity models.
3. Bypasses the local login block without patching binary bundles.

**Why this project remains paused (updated December 16, 2026):** None of those local mechanisms resolve Google's backend enforcement on Cloud Code Assist (`daily-cloudcode-pa`). Accounts authenticated through third-party stealth harnesses remain subject to payload-triggered `429 RESOURCE_EXHAUSTED` blocks and `403 TOS_VIOLATION` suspensions, with repeat offenses resulting in permanent bans. For sanctioned third-party harness usage, personal Google AI Ultra (`@gmail.com`) subscribers can use native `google-ai-plan` in approved pilot harnesses through January 9, 2027 (see [`GOOGLE_AI_PLAN_ROADMAP.md`](GOOGLE_AI_PLAN_ROADMAP.md)); other users should uninstall this plugin and switch to `GEMINI_API_KEY`, `google-vertex`, or official Antigravity apps ([`../README.md`](../README.md)).
