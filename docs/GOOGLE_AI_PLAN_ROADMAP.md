# Google AI Plan (`interactions:createPerUserQuota`) - Pilot Status & Technical Reference

> [!IMPORTANT]
> **Status as of December 16, 2026:** Legacy Cloud Code Assist Antigravity (`google-antigravity` / `daily-cloudcode-pa`) and `agy acp` (`antigravity-cli`) remain **paused/retired** due to active `403 TOS_VIOLATION` bans and payload `429` rejections. Google has launched its **sanctioned 30-day third-party harness pilot (running through January 9, 2027)** via `google-ai-plan` (`interactions:createPerUserQuota` + RFC 9449 DPoP), **restricted exclusively to personal Google AI Ultra (`@gmail.com`) subscribers**, with native support already approved in **Amp, fx (Vercel), Hermes Agent, omp, OpenClaw, OpenCode, and Pi**.

---

## 1. Current Ecosystem Status (December 16, 2026)

1. **Sanctioned Third-Party Harness Pilot (Active through January 9, 2027):**
   - **Eligibility (Ultra-only):** Restricted strictly to personal **Google AI Ultra** (`@gmail.com`) accounts. **Google AI Pro, Free, Plus, Google Workspace, Education, and Business accounts are excluded** from the third-party harness pilot.
   - **Approved third-party harnesses:** **Amp, fx (Vercel), Hermes Agent, omp, OpenClaw, OpenCode, and Pi**. Because these harnesses hold their own Google-approved OAuth clients natively, personal AI Ultra users should use the built-in `google-ai-plan` provider in those tools instead of `pi-antigravity-stealth`.
   - **Quota & re-verification:** Uses a **separate pooled monthly bonus allowance** with **zero impact** on Antigravity, Gemini, or AI Studio quotas. OAuth tokens are re-verified every **7 days**.
2. **Official Google Antigravity Surfaces (Non-Ultra Tiers Still Supported Directly):**
   - Google Antigravity itself still supports **Free, Plus, Pro, Ultra, Team, and PAYG** directly inside official releases: **Antigravity App/Hub `v2.41.1`** (2026-12-15), **`agy` CLI `v1.5.30`** (2026-12-12 changelog; live auto-updater manifest `v1.5.32`), and **Antigravity IDE `v2.10.0`** (2026-12-04). Gemini 4 Neon and Gemini 4 Carbon require a paid plan (Pro, Ultra, Team, or PAYG).
3. **Legacy Cloud Code Assist & `agy acp` Remain Retired / High Risk:**
   - Cloud Code Assist stealth spoofing (`daily-cloudcode-pa.googleapis.com`) continues to carry high `403 TOS_VIOLATION` suspension risk (with permanent bans on repeat violations).
   - On November 27, 2026, Oh My Pi (`can1357/oh-my-pi`) closed `antigravity-cli` tracking issues [`#19343`](https://github.com/can1357/oh-my-pi/issues/19343), [`#19526`](https://github.com/can1357/oh-my-pi/issues/19526), and [`#21048`](https://github.com/can1357/oh-my-pi/issues/21048) as *not planned* after [`#20351`](https://github.com/can1357/oh-my-pi/issues/20351) isolated `agy acp` `429 RESOURCE_EXHAUSTED` rejections to OMP's system prompt.
4. **Why This Repository Keeps `src/google-ai-plan.ts` Unwired & Zero-Credential:**
   - Google approves each harness's `Desktop app` OAuth client ID individually. Reusing or impersonating another app's client ID (e.g., Pi's, OMP's, OpenCode's, or `agy`'s) violates ToS and triggers `403` client-disabled blocks. `pi-antigravity-stealth` does not ship any OAuth client ID.

---

## 2. Architecture of the Sanctioned Pathway

Unlike Cloud Code Assist (`daily-cloudcode-pa.googleapis.com`), the sanctioned pathway routes directly through the **Gemini Interactions API**:

| Property | Value / Contract |
|---|---|
| **Base URL** | `https://generativelanguage.googleapis.com/v1beta` |
| **Endpoint** | `POST /interactions:createPerUserQuota` |
| **Session Mode** | Stateless (`store: false`), resending full step history and replaying signed thought steps |
| **Request Auth** | Standard `Authorization: Bearer <access_token>` (no DPoP header on inference calls) |
| **Eligible Tier (Pilot)** | **Personal Google AI Ultra (`@gmail.com`) only** through January 9, 2027 (Google AI Pro, Workspace, Education, and Business accounts excluded) |
| **Approved Pilot Harnesses** | **Amp, fx (Vercel), Hermes Agent, omp, OpenClaw, OpenCode, Pi** |
| **Quota & Re-verification** | Separate pooled monthly bonus allowance (zero impact on Antigravity, Gemini, or AI Studio quotas); OAuth tokens re-verified every 7 days |
| **Model Roster** | Fixed Gemini-only list (no model-list endpoint; **no Claude or GPT-OSS models**):<br>- `gemini-4-hydrogen` (`low`..`xhigh`)<br>- `gemini-4-neon` (`low`..`xhigh`)<br>- `gemini-4-carbon` (`low`..`high`)<br>- `gemini-3.5-flash-lite` (`minimal`..`high`) |
| **Limits** | `contextWindow: 1048576`, `maxTokens: 65536`, `maxRequestBytes: 100 MiB`, `maxImagesPerRequest: 3600` |
| **Billing** | Covered by user's Google AI plan (`cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }`) |

---

## 3. OAuth + PKCE + DPoP (RFC 9449) Protocol Contract

Google binds the refresh token to an ECDSA **P-256** key pair generated locally on the user's machine. Every call to `https://oauth2.googleapis.com/token` must include a `DPoP` header signed with that key.

### Authorization Request
- **Endpoint:** `https://accounts.google.com/o/oauth2/v2/auth`
- **Redirect URI:** Loopback only (`http://127.0.0.1:<ephemeral-port>/oauth2callback`; `0.0.0.0` is rejected; remote-host fallback pastes the final redirect URL and verifies `state`).
- **Scopes:** `openid email profile https://www.googleapis.com/auth/generative-language.peruserquota`
- **PKCE & OIDC:** `code_challenge_method=S256` + random `state` + random `nonce`.

### Critical DPoP & Token Exchange Pitfalls
1. **Clean Public JWK Header:** The `dpop+jwt` header (`typ: "dpop+jwt"`, `alg: "ES256"`) must include `jwk` with **only** `{ kty, crv, x, y }`. WebCrypto `exportKey("jwk")` also emits `ext` and `key_ops`, which Google rejects—strip them.
2. **Raw `R||S` Signature:** JWS `ES256` requires raw 64-byte `R||S` signatures (which WebCrypto `crypto.subtle.sign` produces natively); DER-encoded ASN.1 signatures are rejected.
3. **Code-Exchange `jti`:** On `grant_type=authorization_code`, Google requires `jti` to equal `base64url(SHA-256(code))`. Using a random `jti` fails the exchange and burns the single-use authorization code.
4. **Separate Refresh Nonce:** The `DPoP-Nonce` returned during code exchange is not reused for token refresh. On refresh, expect an initial `use_dpop_nonce` error returning a fresh `DPoP-Nonce` header, and retry once with that `nonce`.
5. **Clock Skew Recovery:** If the local clock is >10s ahead of Google's, `oauth2.googleapis.com` returns `invalid_dpop_proof`. Parse the HTTP `Date` response header and retry once with `iat = Math.floor(Date.parse(date) / 1000)`.
6. **ID Token Validation:** Validate `iss` (`https://accounts.google.com` or `accounts.google.com`), `aud === clientId`, `nonce === expectedNonce`, and `exp * 1000 > now - 60_000`.
7. **Grant Expiry & Access Toggles:** Grants expire after 7 days (`invalid_grant`) or if the client is revoked (`unauthorized_client`). If the user toggles off the app's permission or omits `generative-language.peruserquota`, mark the stored credential `accessOff` (`required-scope` / `manage-url`) without deleting it.

---

## 4. What Is Already Adopted in This Repository

To make future adoption immediate and low-risk without exposing any credentials or enabling unapproved clients:

- [`../src/google-ai-plan.ts`](../src/google-ai-plan.ts) — Zero-dependency TypeScript foundation implementing:
  - Fixed `GOOGLE_AI_PLAN_MODELS` catalog and `GOOGLE_INTERACTIONS_*` / `GOOGLE_AI_PLAN_*` constants.
  - `createDpopKey`, `createDpopProof` (clean `{ kty, crv, x, y }` JWK, raw `R||S` ES256), and `computeCodeExchangeJti`.
  - `validateGoogleIdToken`, `hasRequiredQuotaScope`, and `buildGoogleAiPlanAuthorizeUrl`.
  - `exchangeGoogleAiPlanCode` and `refreshGoogleAiPlanToken` (with `use_dpop_nonce` + `Date` clock-skew retry loop and terminal `invalid_grant` / `unauthorized_client` handling).
  - `classifyGoogleInteractionsError` (distinguishing `quota_exhausted`, `model_entitlement_denied`, `access_off`, `client_disabled`, `transient_unavailable`, and `auth_invalid`).
- [`../tests/google-ai-plan.test.ts`](../tests/google-ai-plan.test.ts) — Unit tests verifying DPoP JWT format & cryptographic verification, SHA-256 `jti`, OIDC validation, `use_dpop_nonce` + `Date` skew recovery, terminal grant errors, and Interactions API error classification.

---

## 5. Adoption & Post-Pilot Checklist (After January 9, 2027)

Because **Amp, fx (Vercel), Hermes Agent, omp, OpenClaw, OpenCode, and Pi** are already officially approved in the December 2026 pilot:

1. **Use Native Harness Support First (Never Impersonate OAuth Clients):**
   - **Never** reuse, extract, or spoof another app's OAuth client ID (e.g., Pi's, OMP's, OpenCode's, or `agy`'s).
   - If you subscribe to personal **Google AI Ultra** (`@gmail.com`) and use **OMP, Pi, OpenCode, Hermes Agent, OpenClaw, Amp, or fx**, use that harness's built-in `google-ai-plan` provider directly and keep `pi-antigravity-stealth` uninstalled.
   - If you are building a **custom Google-approved harness** (or if Google opens self-serve `Desktop app` registration / expands eligibility to Google AI Pro after the January 9, 2027 pilot), supply your own approved `GoogleAiPlanClient` to `src/google-ai-plan.ts`.
2. **Wire the Transport & Auth Provider:**
   - Point inference requests to `POST https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota` with `store: false`, `Authorization: Bearer <credential.access>`, and signed thought-step replay.
   - Refresh tokens 5 minutes before `credential.expires` using `refreshGoogleAiPlanToken`.
   - Persist `{ access, refresh, expires, dpopKey, dpopNonce, accessOff }` in the harness's credential store.
3. **Wire `required-scope`, `manage-url`, and `login-notice`:**
   - Require `https://www.googleapis.com/auth/generative-language.peruserquota`.
   - On missing scope (`access_off`), keep the stored credential and direct the user to Google Account permissions (`manage-url`) instead of deleting the row.
4. **Test Live Against a Disposable/Non-Critical Account First:**
   - Confirm `429` daily cap reset-time parsing, `403` entitlement denial, and multi-turn tool calls + thought signatures work end-to-end before enabling on primary accounts.

---

## 6. Error-Handling & Account-Safety Contract

| Error Condition | Required Behavior |
|---|---|
| `client_disabled` (`403` OAuth client switched off) | **End turn immediately.** Never refresh token, never retry, never rotate to another account. |
| `access_off` (`403` missing `peruserquota` scope) | Keep credential stored, mark `accessOff = true`, prompt user to re-enable access at `manage-url`. Do not rotate accounts. |
| `model_entitlement_denied` (`403` plan lacks model) | Surface entitlement error (e.g., account is Pro/Free while endpoint requires Ultra). Do not retry. |
| `quota_exhausted` (`429` daily cap) | Surface reset timestamp; safe to rotate only if user explicitly configured multiple eligible accounts. |
| `transient_unavailable` (`503` / `504`) | Back off up to 2 retries in transport; surface `RetriesExhausted` on failure. |
| `auth_invalid` (`401` / `invalid_grant` / `unauthorized_client`) | Attempt one DPoP refresh on `401`; if refresh fails with `invalid_grant` or `unauthorized_client`, clear/expire session and prompt `/login`. |
