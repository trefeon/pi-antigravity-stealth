# pi-antigravity-stealth (PAUSED)

![Status: Paused](https://img.shields.io/badge/status-paused%20%28account%20ban%20risk%29-critical)
[![GitHub Release](https://img.shields.io/github/v/release/trefeon/pi-antigravity-stealth)](https://github.com/trefeon/pi-antigravity-stealth/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://opensource.org/licenses/MIT)
[![CI](https://github.com/trefeon/pi-antigravity-stealth/actions/workflows/ci.yml/badge.svg)](https://github.com/trefeon/pi-antigravity-stealth/actions/workflows/ci.yml)

This repository remains **paused and archived** (paused November 2026; status updated December 16, 2026) due to active Google Terms of Service enforcement and account suspensions against legacy Cloud Code Assist (`daily-cloudcode-pa`) spoofing in third-party harnesses. Personal Google AI Ultra subscribers should instead use the **native sanctioned `google-ai-plan` integration** shipped directly in approved pilot harnesses (including OMP and Pi).

---

> [!CAUTION]
> **PROJECT PAUSED: Do not install or use this plugin with any Google account you cannot afford to lose.**
>
> - **Active account bans (`403 TOS_VIOLATION`):** Google restricts third-party coding harnesses (Oh My Pi, Pi, OpenCode, Claude Code, Hermes, and similar tools) from authenticating or routing requests through consumer, Google AI Pro, or Google AI Ultra Antigravity OAuth sessions against Cloud Code Assist (`daily-cloudcode-pa.googleapis.com`), enforcing `403 PERMISSION_DENIED` (`TOS_VIOLATION`) suspensions ([`can1357/oh-my-pi#18341`](https://github.com/can1357/oh-my-pi/issues/18341), [`google-gemini/gemini-cli#20632`](https://github.com/google-gemini/gemini-cli/discussions/20632)).
> - **Permanent repeat-offense lockouts:** Google's reinstatement appeal form (`https://forms.gle/hGzM9MEUv2azZsrb9`) warns that a repeat violation after reinstatement results in **permanent suspension**, which can affect broader Google account and developer services.
> - **Upstream removals and pauses:** Pi Coding Agent (`earendil-works/pi`, commit `fe66edd943`) removed Antigravity and Gemini CLI OAuth support completely; NousResearch Hermes Agent (`PR #50492`) removed it in-tree for account safety; and upstream Oh My Pi (`can1357/oh-my-pi`, [`PR #18622`](https://github.com/can1357/oh-my-pi/pull/18622)) hard-paused `google-antigravity`.
> - **Why no workaround is safe:** Neither 1:1 Hub `User-Agent`/changelist alignment, runtime extraction of the official `agy` binary OAuth client, local `1:1` HTTP proxies, nor OMP's newer native `agy acp` provider (`antigravity-cli`, [`#19319`](https://github.com/can1357/oh-my-pi/issues/19319), [`#19343`](https://github.com/can1357/oh-my-pi/issues/19343), [`#19526`](https://github.com/can1357/oh-my-pi/issues/19526), [`#19609`](https://github.com/can1357/oh-my-pi/issues/19609)) prevents Google's server-side prompt/payload `429 RESOURCE_EXHAUSTED` blocks (triaged `wontfix` upstream) or eliminates `403 TOS_VIOLATION` suspension risk. Pooling multiple consumer accounts on a single machine or IP adds simultaneous multi-account lockout risk.

---

## Uninstall & Restore Safe OMP/Pi Defaults

If you previously installed `pi-antigravity-stealth`, unlink it and revert any local bundle patches before launching OMP or Pi.

### Linux / macOS

```bash
bash ~/.pi-antigravity-stealth/scripts/install.sh --uninstall
# Or if installed via git/plugin commands:
omp plugin uninstall pi-antigravity-stealth
pi remove ~/.pi-antigravity-stealth
```

### Windows (PowerShell)

```powershell
& "$env:USERPROFILE\.pi-antigravity-stealth\scripts\install.ps1" -Uninstall
# Or if linked manually:
omp plugin uninstall pi-antigravity-stealth
```

### Revert Local OMP Bundle Patches

If `/agy patch` or startup auto-patching modified your Bun global OMP install (`cli.js` / `rules.json-*.zst`):

```bash
bun run scripts/patch-omp.ts --revert
# Or update OMP to replace its dist bundle cleanly:
omp update
```

> [!NOTE]
> `--uninstall` and `-Uninstall` unlink the plugin without deleting `~/.omp/agent/agent.db`. If your account was already suspended and reinstated through `https://forms.gle/hGzM9MEUv2azZsrb9`, **do not** re-enable paused Antigravity providers or re-run `/agy login` in any third-party harness.

---

## Safe, Supported Alternatives for OMP & Pi (December 16, 2026)

1. **Sanctioned Google AI Plan (`google-ai-plan`) - Personal Google AI Ultra 30-Day Pilot (through January 9, 2027):**
   - Google launched a sanctioned 30-day third-party harness pilot via the Gemini Interactions API (`interactions:createPerUserQuota`, PKCE + RFC 9449 DPoP), **restricted exclusively to personal Google AI Ultra (`@gmail.com`) accounts** (Google AI Pro, Free, Plus, Google Workspace, Education, and Business accounts are excluded).
   - **Approved pilot harnesses:** **Amp, fx (Vercel), Hermes Agent, omp, OpenClaw, OpenCode, and Pi**. Use each harness's native built-in `google-ai-plan` login directly; do not install this legacy stealth plugin.
   - **Quota & auth model:** Separate pooled monthly bonus allowance with zero impact on Antigravity, Gemini, or AI Studio quotas; OAuth tokens are re-verified every 7 days. Serves Gemini-only models (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite`; no Claude or GPT-OSS).
   - See [docs/GOOGLE_AI_PLAN_ROADMAP.md](docs/GOOGLE_AI_PLAN_ROADMAP.md) for full pilot details and [src/google-ai-plan.ts](src/google-ai-plan.ts) for this repo's standalone, zero-credential DPoP/Interactions reference module.
2. **Google AI Studio / Gemini API (`google`):** Authenticate with an official Gemini API key (`GEMINI_API_KEY`) against `generativelanguage.googleapis.com`.
3. **Google Cloud Vertex AI (`google-vertex` & `anthropic-vertex`):** Authenticate with GCP Application Default Credentials (`gcloud auth application-default login`) to access Gemini (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite`) and Claude (`claude-opus-4-6`, `claude-sonnet-5-5`) models natively in OMP and Pi with custom system prompts and tool schemas permitted.
4. **Direct Provider APIs (`anthropic`, `openai`):** Use official Anthropic or OpenAI API keys via `omp login` or Pi `/login`.
5. **Official Google Antigravity Surfaces (Free / Plus / Pro / Ultra / Team / PAYG):** Antigravity App/Hub (`v2.41.1`, 2026-12-15), standalone `agy` CLI (`v1.5.30`, 2026-12-12; auto-updater manifest `v1.5.32`), and Antigravity IDE (`v2.10.0`, 2026-12-04) continue to support Free, Plus, Pro, Ultra, Team, and PAYG directly (Gemini 4 Neon and Carbon require paid Pro, Ultra, Team, or PAYG).

---

## Historical Architecture & Command Reference (Archived)

> [!WARNING]
> The slash commands and components below are retained strictly for reference, cleanup, and appeals on existing installations. Do not use `/agy login`, `/agy restore`, `/agy sync`, or `/agy patch` on active Google accounts.

### Cleanup & Diagnostic Slash Commands

| Command | Action |
|---|---|
| `/agy accounts` | Lists saved Antigravity rows in `agent.db` with IDs and masked emails |
| `/agy remove <email\|id> [--hard]` | Soft-disables or permanently deletes a stored account row from `agent.db` |
| `/agy appeal` | Prints and opens Google's ToS suspension appeal form (`https://forms.gle/hGzM9MEUv2azZsrb9`) |
| `/agy status` | Shows installed plugin version and local runtime state |
| `/agy doctor` | Prints sanitized host runtime, `omp-builtin`, `omp-patch`, and `agent.db` diagnostics |

### Directory Structure

```text
pi-antigravity-stealth/
├── package.json                        # Plugin manifest (paused notice)
├── index.ts                            # Root extension export
├── src/
│   ├── index.ts                        # Extension factory and /agy command handler
│   ├── omp-builtin.ts                  # Runtime resolver for OMP's built-in OAuth/usage/rules
│   ├── omp-patch.ts                    # OMP bundle patcher and --revert handler
│   ├── usage.ts                        # UsageProvider wrapper for Argon counter isolation
│   ├── updater.ts                      # GitHub Release updater
│   ├── auth.ts                         # OAuth PKCE, token refresh, and project discovery
│   ├── manifest.ts                     # Google Hub update manifest parser
│   ├── agy-client.ts                   # Official agy binary discovery and client extraction
│   ├── audit.ts                        # Wire signature diagnostic checks
│   ├── accounts.ts                     # agent.db credential inspection and quarantine
│   ├── google-ai-plan.ts               # Sanctioned Interactions API + DPoP foundation (not wired)
│   └── constants.ts                    # Endpoints, scopes, and baseline constants
├── docs/
│   ├── ARCHITECTURE.md                 # Historical OMP Antigravity integration map
│   ├── GOOGLE_AI_PLAN_ROADMAP.md       # Future activation spec for sanctioned Google AI Plan
│   ├── UPSTREAM_DISABLE_ANALYSIS.md    # PR #18622 autopsy and pause mechanics
│   ├── IMPLEMENTATION_STRATEGIES.md    # Postmortem on plugin, patch, proxy, ACP, and Interactions API
│   └── LEGIT_ANTIGRAVITY_SIGNATURE.md  # Historical wire protocol research
├── scripts/
│   ├── install.sh                      # Linux/macOS uninstaller (installs gated while paused)
│   ├── install.ps1                     # Windows PowerShell uninstaller (installs gated while paused)
│   ├── patch-omp.ts                    # Standalone Zstd rules patcher / --revert tool
│   └── check-upstream-drift.ts         # Upstream drift inspector
├── skills/
│   └── antigravity-stealth/
│       └── SKILL.md                    # Paused agent guidance and uninstall instructions
└── tests/
    ├── plugin.test.ts                  # Unit test suite
    └── google-ai-plan.test.ts          # DPoP, OIDC, and Interactions error-classification tests
```

## License

MIT (c) 2026 [trefeon](https://github.com/trefeon)
