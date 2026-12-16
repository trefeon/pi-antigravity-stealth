# OMP Antigravity Architecture Deep Dive

> [!CAUTION]
> **Project Paused (Updated December 16, 2026):** This legacy Cloud Code Assist architecture remains paused due to active Google `403 TOS_VIOLATION` account suspensions and server-side payload `429 RESOURCE_EXHAUSTED` blocks against third-party harnesses. Do not use it with active Google accounts. Personal Google AI Ultra (`@gmail.com`) subscribers should use native `google-ai-plan` in approved pilot harnesses (through January 9, 2027; see [`GOOGLE_AI_PLAN_ROADMAP.md`](GOOGLE_AI_PLAN_ROADMAP.md)); other users should use `GEMINI_API_KEY`, `google-vertex`, or official Antigravity apps ([`../README.md`](../README.md)).

This document maps the historical implementation of `google-antigravity` within Oh My Pi (OMP), based on code audit of `@oh-my-pi/pi-catalog`, `@oh-my-pi/pi-ai`, and `@oh-my-pi/pi-coding-agent`.

---

## 1. Monorepo Distribution

Antigravity support is divided across three layers:

```
┌────────────────────────────────────────────────────────┐
│              @oh-my-pi/pi-coding-agent                 │
│  - Session orchestrator, CLI dispatcher, TUI           │
│  - Storage: ~/.omp/agent/agent.db (SQLite)             │
│  - Runtime Rules Bundle: dist/rules.json-*.zst         │
└──────────────────────────┬─────────────────────────────┘
                           │
┌──────────────────────────▼─────────────────────────────┐
│                    @oh-my-pi/pi-ai                     │
│  - Provider OAuth registry (registerOAuthProvider)     │
│  - Request stream dispatch (streamDispatch)            │
│  - Error guards (ProviderDisabledError, MissingApiKey) │
└──────────────────────────┬─────────────────────────────┘
                           │
┌──────────────────────────▼─────────────────────────────┐
│                  @oh-my-pi/pi-catalog                  │
│  - Model taxonomy, variant collapse families           │
│  - KDL rules: rules/auth/google-antigravity.kdl        │
│  - Provider wire descriptor: rules/providers/...       │
└────────────────────────────────────────────────────────┘
```

---

## 2. Authentication & Credential Storage

### OAuth Specification (`rules/auth/google-antigravity.kdl`)
* **Authorize URL**: `https://accounts.google.com/o/oauth2/v2/auth`
* **Token URL**: `https://oauth2.googleapis.com/token`
* **Callback**: Loopback HTTP server on `http://127.0.0.1:51121/oauth-callback`
* **Scopes**:
  - `https://www.googleapis.com/auth/cloud-platform`
  - `https://www.googleapis.com/auth/userinfo.email`
  - `https://www.googleapis.com/auth/userinfo.profile`
  - `https://www.googleapis.com/auth/cclog`
  - `https://www.googleapis.com/auth/experimentsandconfigs`
* **Client Credentials**: Base64-obfuscated public Google OAuth client ID/secret.
* **Exchange & Refresh Hooks**:
  - `google-antigravity-project`: Invokes Google Cloud Resource Manager API to discover the linked GCP project ID (`projectId`). Without a resolved `projectId`, Cloud Code Assist API requests reject with `400/403`.

### Persistence in `~/.omp/agent/agent.db`
Credentials live in SQLite table `auth_credentials`:
```sql
CREATE TABLE auth_credentials (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,          -- 'google-antigravity'
    credential_type TEXT NOT NULL,   -- 'oauth'
    identity_key TEXT,               -- 'email:user@domain.com'
    data TEXT NOT NULL,              -- JSON { access_token, refresh_token, expires_at, projectId }
    disabled_cause TEXT              -- NULL for active, 'deleted by user' when removed
);
```

---

## 3. Wire Protocol & Upstream Endpoints

### Base URLs
* **Production**: `https://daily-cloudcode-pa.googleapis.com`
* **Sandbox**: `https://daily-cloudcode-pa.sandbox.googleapis.com`
Configurable via OMP setting `providers.antigravityEndpoint` (`auto` | `production` | `sandbox`).

### Request Headers & Fingerprinting
* `User-Agent`: `antigravity/hub/<version> (aidev_client; os_type=<os>; arch=<arch>; cl=<cl>)` (e.g. `antigravity/hub/2.41.1` with `cl=6030960702128128`)
* `x-goog-api-client`: Identifies client transport.
* `Authorization`: `Bearer <access_token>`
* GCP project header targeting the discovered `projectId`.

### Claude on Google Envelope
Cloud Code Assist exposes Claude models (`claude-sonnet-5-5`, `claude-opus-4-6`, etc.) wrapped in Google's Protobuf/JSON schema:
* `supports-function-part-id`: `#true`
* `cca-legacy-parameters-schema`: `#true`
* `antigravity-claude-tool-mode`: `#true`
* `drop-unsigned-thinking`: `#true`

---

## 4. Model Catalog & Variant Collapse

Antigravity exposes specialized wire SKUs (e.g. `-low`, `-medium`, `-high`, `-tiered`). OMP collapses these into unified user-facing model identifiers using KDL collapse rules:

| User Model ID | Thinking Route | Target Wire IDs |
|---|---|---|
| `gemini-3.8-flash` | minimal / low / medium / high | `gemini-3.8-flash-low`, `medium`, `high`, `tiered` |
| `gemini-4-argon` | low / medium / high | `gemini-4-argon-low`, `medium`, `high` |
| `gemini-4-neon` | low / medium / high / xhigh | `gemini-4-neon-low`, `medium`, `high`, `xhigh` |
| `gemini-4-carbon` | low / medium / high | `gemini-4-carbon-low`, `medium`, `high` |
| `gemini-4-hydrogen` | low / medium / high / xhigh | `gemini-4-hydrogen-low`, `medium`, `high`, `xhigh` |
| `gemini-3.5-flash-lite` | minimal / low / medium / high | `gemini-3.5-flash-lite` |
| `claude-sonnet-5-5` | low / medium / high | `claude-sonnet-5-5-low`, `medium`, `high` |
| `claude-opus-4-6` | budget (minimal to high) | `claude-opus-4-6-thinking`, `claude-opus-4-6` |
| `gpt-oss-120b` | budget | `gpt-oss-120b-medium` |

---

## 5. Usage & Quota Tracking

Antigravity quotas are polled from Cloud Code Assist quota endpoints (`/v1internal:retrieveUserQuotaSummary`). The API returns a single group (`All Models`) containing up to 28 raw model variants (e.g. `gemini-4-carbon-medium`, `claude-opus-5-5-max`, `gemini-4-argon-low`).

The plugin's `sanitizeAntigravityUsageReport` aggregates these raw items into the 5 canonical user-expected quota pools and windows:
1. **Gemini (5-Hour)**: Rolling 5-hour concurrency cap across all Gemini Pro/Flash/Neon/Carbon/Hydrogen models.
2. **Gemini (Weekly)**: Rolling 7-day quota cap for all Gemini models.
3. **Claude & GPT (shared) (5-Hour)**: Rolling 5-hour cap governing third-party models (`claude-*`, `gpt-*`), shared across `anthropic` and `openai` counters (`scope.shared: true`, `scope.sharedGroup: "third-party:5h"`).
4. **Claude & GPT (shared) (Weekly)**: Rolling 7-day cap for third-party models (`scope.sharedGroup: "third-party:weekly"`).
5. **Gemini (Argon) (Weekly)**: Dedicated weekly quota for experimental reasoning (`gemini-4-argon-*`) isolated under `google-argon` so an exhausted Argon weekly bucket never poisons standard Gemini (`google`) ranking or healing.

Probed and visualized via `omp usage` and `/agy usage`.
