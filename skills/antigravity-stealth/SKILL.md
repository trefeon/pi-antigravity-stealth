---
name: antigravity-stealth
description: PAUSED due to Google account suspension risk (403 TOS_VIOLATION). Use only to unlink/uninstall pi-antigravity-stealth, revert local OMP patches, remove stored credentials, or open the appeal form.
---

# Google Antigravity Stealth Operations (PAUSED)

## Project Paused - Do Not Authenticate or Enable

`pi-antigravity-stealth` is **paused** because Google actively restricts third-party agent harnesses from routing consumer, Pro, or Ultra Antigravity accounts against Cloud Code Assist, issuing `403 TOS_VIOLATION` suspensions (`can1357/oh-my-pi#18341`, `#19343`, `#19526`) and server-side payload `429 RESOURCE_EXHAUSTED` rejections (`#19319`, `#19609`). Repeat violations after appeal cause **permanent suspension** (`google-gemini/gemini-cli#20632`).

**Hard operational rules for agents:**
- **NEVER** run `/agy login`, `/agy restore`, `/agy sync`, `/agy patch`, or `/agy install-cli` on a user's Google account.
- **ALWAYS** advise uninstalling this plugin and switching to a sanctioned provider:
  1. **Native Google AI Plan (`google-ai-plan`, AI Ultra pilot through January 9, 2027):** Personal **Google AI Ultra** (`@gmail.com`) subscribers only (Pro, Free, Plus, Workspace, Education, and Business accounts excluded). Natively supported in **Amp, fx (Vercel), Hermes Agent, omp, OpenClaw, OpenCode, and Pi** using a separate pooled monthly bonus allowance with zero impact on Antigravity/Gemini/AI Studio quotas (7-day OAuth re-verification; Gemini-only: `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite`).
  2. **Google AI Studio (`google`):** `GEMINI_API_KEY` against `generativelanguage.googleapis.com`.
  3. **Google Cloud Vertex AI (`google-vertex` / `anthropic-vertex`):** `gcloud auth application-default login` for Gemini 4 and Claude models with custom prompts and tools permitted.
  4. **Official Antigravity surfaces:** Antigravity App/Hub (`v2.41.1`), standalone `agy` CLI (`v1.5.30` / manifest `v1.5.32`), and Antigravity IDE (`v2.10.0`) still support Free, Plus, Pro, Ultra, Team, and PAYG directly (Gemini 4 Neon/Carbon require paid Pro/Ultra/Team/PAYG).

## Safe Uninstall & Patch Revert Steps

1. **Linux / macOS uninstall:**
   - `bash ~/.pi-antigravity-stealth/scripts/install.sh --uninstall`
   - Or: `omp plugin uninstall pi-antigravity-stealth` and `pi remove ~/.pi-antigravity-stealth`
2. **Windows (PowerShell) uninstall:**
   - `& "$env:USERPROFILE\.pi-antigravity-stealth\scripts\install.ps1" -Uninstall`
   - Or: `omp plugin uninstall pi-antigravity-stealth`
3. **Revert local OMP bundle patches (if previously applied):**
   - `bun run scripts/patch-omp.ts --revert` or run `omp update` to restore clean upstream `@oh-my-pi/pi-coding-agent` files.

## Cleanup & Appeal Slash Commands (`/agy`, Existing Installs Only)

- `/agy accounts`: List saved Antigravity rows in `agent.db` with IDs and masked emails.
- `/agy remove <email|id> [--hard]`: Deactivate or permanently delete stored rows from `agent.db`.
- `/agy appeal`: Print and open Google's ToS suspension appeal form (`https://forms.gle/hGzM9MEUv2azZsrb9`).
- `/agy status`: Display installed version and current plugin state.
- `/agy doctor`: Print sanitized local diagnostics without authenticating.
