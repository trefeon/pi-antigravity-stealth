/**
 * src/auth.ts
 *
 * OAuth authentication, token refresh, and GCP project discovery for Antigravity.
 * Delegates to OMP's shipped Google Antigravity client credentials unless custom
 * ANTIGRAVITY_CLIENT_ID / ANTIGRAVITY_CLIENT_SECRET env vars are explicitly configured.
 */

import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import * as crypto from "crypto";
import { execFile } from "child_process";
import {
  AGY_CALLBACK_PATH,
  AGY_CLI_OAUTH_CLIENT_ID_PREFIX,
  AGY_OOB_REDIRECT_URI,
  ANTIGRAVITY_ENDPOINT_DAILY,
  ANTIGRAVITY_SCOPES,
  CALLBACK_FALLBACK_PORTS,
  CALLBACK_PATH,
  CALLBACK_PORT,
  DEFAULT_CONSUMER_PROJECT_ID,
  FALLBACK_PROJECT_ID,
  OAUTH_AUTH_URL,
  OAUTH_TOKEN_URL,
  OAUTH_USERINFO_URL,
  REDIRECT_URI,
} from "./constants.ts";
import { buildHubUserAgent } from "./manifest.ts";
import { getBuiltinAntigravityClientCredentials } from "./omp-builtin.ts";
import {
  defaultAgyCachePath,
  ensureAgyCliUpToDate,
  invalidateAgyClientCache,
  readAgyClientCache,
  resolveAgyOAuthPair,
  writeAgyKeyringCredential,
} from "./agy-client.ts";
import { recordCredentialClient } from "./accounts.ts";

export interface AntigravityCredentials {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  expires_at?: number;
  projectId?: string;
  email?: string;
  accountId?: string;
  /** OAuth client that minted the refresh token (client-bound refresh). */
  oauthClientId?: string;
}

export interface BrowserLoginCallbacks {
  onProgress?: (message: string) => void;
  onAuth?: (info: { url: string; instructions?: string }) => void;
  onPrompt?: (prompt: { message: string; placeholder?: string; allowEmpty?: boolean }) => Promise<string>;
  onManualCodeInput?: () => Promise<string>;
  openBrowser?: boolean;
  signal?: AbortSignal;
  useOob?: boolean;
}

export function parseOAuthCallbackInput(rawInput: string, expectedState: string): { code: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Empty OAuth callback URL or authorization code.");
  }

  let params: URLSearchParams | null = null;
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    params = parsed.searchParams;
  } else if (trimmed.includes("code=") || trimmed.includes("error=") || trimmed.startsWith("?")) {
    params = new URLSearchParams(trimmed.startsWith("?") ? trimmed.slice(1) : trimmed);
  }

  if (params) {
    const error = params.get("error");
    if (error) {
      throw new Error(`OAuth error: ${error}`);
    }
    const returnedState = params.get("state");
    if (returnedState && returnedState !== expectedState) {
      throw new Error("OAuth state verification failed.");
    }
    const code = params.get("code");
    if (!code) {
      throw new Error("Missing authorization code in pasted callback URL.");
    }
    return { code };
  }

  return { code: trimmed };
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export interface BuildOAuthUrlOptions {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes?: readonly string[];
}

export function buildOAuthUrl(options: BuildOAuthUrlOptions): URL {
  const authUrl = new URL(OAUTH_AUTH_URL);
  authUrl.searchParams.set("client_id", options.clientId);
  authUrl.searchParams.set("redirect_uri", options.redirectUri);
  authUrl.searchParams.set("response_type", "code");
  const rawScopes = options.scopes ?? ANTIGRAVITY_SCOPES;
  const scopes = options.clientId.startsWith(AGY_CLI_OAUTH_CLIENT_ID_PREFIX)
    ? rawScopes.filter((s) => s !== "https://www.googleapis.com/auth/aicode" && s !== "openid")
    : rawScopes;
  authUrl.searchParams.set("scope", scopes.join(" "));
  authUrl.searchParams.set("code_challenge", options.codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", options.state);
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "select_account consent");
  return authUrl;
}

export function getEffectiveClientId(): string {
  return process.env.ANTIGRAVITY_CLIENT_ID?.trim() || "";
}

export function getEffectiveClientSecret(): string {
  return process.env.ANTIGRAVITY_CLIENT_SECRET?.trim() || "";
}

export function hasCustomOAuthClient(): boolean {
  return Boolean(process.env.ANTIGRAVITY_CLIENT_ID?.trim() && process.env.ANTIGRAVITY_CLIENT_SECRET?.trim());
}

export interface OAuthClientCredentials {
  clientId: string;
  clientSecret: string;
}

export type OAuthClientSource = "env" | "agy" | "builtin" | "none";

export interface ResolvedOAuthClient extends OAuthClientCredentials {
  source: OAuthClientSource;
}

/**
 * True when the resolved OAuth client is the official `agy` CLI pair extracted
 * from the local binary — the shape Google sees from first-party CLI logins.
 */
export function isUsingAgyClientOAuth(resolved?: ResolvedOAuthClient): boolean {
  const creds = resolved ?? resolveOAuthClientCredentials();
  return creds.source === "agy";
}

/**
 * The official CLI redirects to `http://localhost:<port>/auth/callback`
 * (`AGY_CALLBACK_PATH`); every other client keeps the historical
 * `http://127.0.0.1:<port>/oauth-callback` route.
 */
export function resolveRedirectUri(resolved?: ResolvedOAuthClient, port: number = CALLBACK_PORT): string {
  if (isUsingAgyClientOAuth(resolved)) {
    return `http://localhost:${port}${AGY_CALLBACK_PATH}`;
  }
  return `http://127.0.0.1:${port}${CALLBACK_PATH}`;
}

export function resolveOAuthClientCredentials(): ResolvedOAuthClient {
  const customId = getEffectiveClientId();
  const customSecret = getEffectiveClientSecret();
  if (customId && customSecret) {
    return { clientId: customId, clientSecret: customSecret, source: "env" };
  }
  // The agy CLI's own first-party pair is the stealthiest default: OAuth
  // telemetry then matches genuine `agy` logins instead of the shared legacy
  // client that Google's enforcement sweeps fingerprint. Extracted from the
  // locally installed binary and cached user-locally (never in the repo).
  const cached = readAgyClientCache(defaultAgyCachePath());
  if (cached) {
    return { clientId: cached.clientId, clientSecret: cached.clientSecret, source: "agy" };
  }
  const builtin = getBuiltinAntigravityClientCredentials();
  if (builtin) {
    return { ...builtin, source: "builtin" };
  }
  return { clientId: customId, clientSecret: customSecret, source: "none" };
}

/**
 * Extracts + pair-verifies the agy CLI OAuth client from the local binary and
 * caches it for the sync resolver. Called at plugin startup, before login, and
 * from /agy doctor; failures are silent (builtin pair remains the fallback).
 */
export async function ensureAgyOAuthClientCached(): Promise<boolean> {
  if (hasCustomOAuthClient()) return false;
  if (readAgyClientCache(defaultAgyCachePath())) return true;
  const resolved = await resolveAgyOAuthPair();
  return resolved !== null;
}

const ALLOWED_ENV_FILE_KEY = /^(ANTIGRAVITY_[A-Z0-9_]+|PI_(?:AI_)?ANTIGRAVITY_[A-Z0-9_]+)$/;

/**
 * Populates unset Antigravity env vars from `.env` and `~/.omp/antigravity.env`.
 * Explicit process environment variables always take precedence.
 */
export function loadAntigravityEnvFiles(pathsOverride?: string[]): number {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const files =
    pathsOverride ?? [
      path.resolve(process.cwd(), ".env"),
      ...(home ? [path.join(home, ".omp", "antigravity.env")] : []),
    ];

  let loaded = 0;
  for (const filePath of files) {
    if (!filePath || !fs.existsSync(filePath)) continue;
    try {
      const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
        const eqIdx = line.indexOf("=");
        if (eqIdx <= 0) continue;
        const key = line.slice(0, eqIdx).trim();
        if (!ALLOWED_ENV_FILE_KEY.test(key)) continue;
        let val = line.slice(eqIdx + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
          (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
        ) {
          val = val.slice(1, -1);
        } else {
          const commentIdx = val.indexOf(" #");
          if (commentIdx >= 0) {
            val = val.slice(0, commentIdx).trim();
          }
        }
        if (val && !process.env[key]) {
          process.env[key] = val;
          loaded++;
        }
      }
    } catch {}
  }
  return loaded;
}

let activeLoginServer: http.Server | null = null;
let activeLoginAbort: (() => void) | null = null;

export function closeActiveLoginServer(): void {
  if (activeLoginServer) {
    try {
      if (typeof (activeLoginServer as any).closeAllConnections === "function") {
        (activeLoginServer as any).closeAllConnections();
      }
      activeLoginServer.close();
    } catch {}
    activeLoginServer = null;
  }
  if (activeLoginAbort) {
    try {
      activeLoginAbort();
    } catch {}
    activeLoginAbort = null;
  }
}

export async function loginWithBrowser(
  callbacksOrProgress?: ((message: string) => void) | BrowserLoginCallbacks
): Promise<AntigravityCredentials> {
  const callbacks: BrowserLoginCallbacks =
    typeof callbacksOrProgress === "function"
      ? { onProgress: callbacksOrProgress }
      : callbacksOrProgress ?? {};

  // Cancel and clean up any in-flight login server in the current process
  if (activeLoginServer) {
    const prev = activeLoginServer;
    activeLoginServer = null;
    if (activeLoginAbort) {
      try {
        activeLoginAbort();
      } catch {}
      activeLoginAbort = null;
    }
    try {
      if (typeof (prev as any).closeAllConnections === "function") {
        (prev as any).closeAllConnections();
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 500);
        prev.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    } catch {}
  }

  try {
    // Auto-download or auto-update the official agy CLI from release manifest
    if (!hasCustomOAuthClient() && !process.env.ANTIGRAVITY_SKIP_CLI_INSTALL) {
      callbacks.onProgress?.("Checking official agy CLI installation and updates...");
      const upRes = await ensureAgyCliUpToDate({ onProgress: (m) => callbacks.onProgress?.(m) });
      if (upRes.status === "installed") {
        callbacks.onProgress?.(`Installed official agy CLI v${upRes.version}.`);
      }
    }
    await ensureAgyOAuthClientCached();
  } catch {}


  const { clientId, clientSecret } = resolveOAuthClientCredentials();
  if (!clientId || !clientSecret) {
    throw new Error(
      "Google Antigravity OAuth client credentials are unavailable. Set ANTIGRAVITY_CLIENT_ID and ANTIGRAVITY_CLIENT_SECRET or run inside OMP."
    );
  }

  const verifier = crypto
    .randomBytes(32)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
  const challenge = crypto
    .createHash("sha256")
    .update(verifier)
    .digest()
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
  const state = crypto.randomBytes(16).toString("hex");

  const { promise, resolve, reject } = Promise.withResolvers<AntigravityCredentials>();
  let settled = false;
  let server: http.Server | null = null;
  let timeoutId: NodeJS.Timeout | null = null;

  const cleanup = () => {
    callbacks.signal?.removeEventListener("abort", cleanupAbort);
    if (timeoutId) clearTimeout(timeoutId);
    if (server) {
      try {
        if (typeof (server as any).closeAllConnections === "function") {
          (server as any).closeAllConnections();
        }
        server.close();
      } catch {}
      if (activeLoginServer === server) {
        activeLoginServer = null;
      }
    }
    if (activeLoginAbort) activeLoginAbort = null;
  };

  const fail = (err: unknown) => {
    if (settled) return;
    settled = true;
    cleanup();
    reject(err instanceof Error ? err : new Error(String(err)));
  };

  const cleanupAbort = () => {
    fail(new Error("Antigravity login cancelled."));
  };

  if (callbacks.signal?.aborted) {
    throw new Error("Antigravity login cancelled.");
  }
  callbacks.signal?.addEventListener("abort", cleanupAbort, { once: true });

  let boundPort = CALLBACK_PORT;
  let redirectUri = resolveRedirectUri(undefined, boundPort);

  const completeWithCode = async (code: string) => {
    if (settled) return;
    settled = true;
    cleanup();

    try {
      callbacks.onProgress?.("Exchanging authorization code for tokens...");
      const userAgent = await buildHubUserAgent();

      const tokenParams = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
        code_verifier: verifier,
      });

      const tokenRes = await fetch(OAUTH_TOKEN_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": userAgent,
          Accept: "application/json",
        },
        body: tokenParams.toString(),
        signal: callbacks.signal,
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        reject(new Error(`Token exchange failed (${tokenRes.status}): ${errText}`));
        return;
      }

      const tokenData = (await tokenRes.json()) as Record<string, unknown>;
      const accessToken = typeof tokenData.access_token === "string" ? tokenData.access_token : "";
      const refreshToken = typeof tokenData.refresh_token === "string" ? tokenData.refresh_token : undefined;
      const expiresIn = typeof tokenData.expires_in === "number" ? tokenData.expires_in : 3600;

      let email: string | undefined;
      try {
        const userinfoRes = await fetch(OAUTH_USERINFO_URL, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "User-Agent": userAgent,
          },
          signal: callbacks.signal,
        });
        if (userinfoRes.ok) {
          const userinfo = (await userinfoRes.json()) as Record<string, unknown>;
          if (typeof userinfo.email === "string") {
            email = userinfo.email;
          }
        }
      } catch {}

      callbacks.onProgress?.("Discovering Cloud Code Assist project...");
      let projectId = DEFAULT_CONSUMER_PROJECT_ID;
      try {
        const projRes = await fetch(`${ANTIGRAVITY_ENDPOINT_DAILY}/v1internal:loadCodeAssist`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            "User-Agent": userAgent,
          },
          body: JSON.stringify({
            metadata: { ideType: "ANTIGRAVITY" },
          }),
          signal: callbacks.signal,
        });
        if (projRes.ok) {
          const projData = (await projRes.json()) as Record<string, unknown>;
          const rawProject = projData.cloudaicompanionProject;
          if (typeof rawProject === "string" && rawProject.length > 0) {
            projectId = rawProject;
          } else if (rawProject && typeof rawProject === "object" && "id" in rawProject) {
            const innerId = rawProject.id;
            if (typeof innerId === "string" && innerId.length > 0) {
              projectId = innerId;
            }
          }
        }
      } catch {}

      try {
        writeAgyKeyringCredential({
          accessToken,
          refreshToken,
          expiresIn,
          email,
        });
      } catch {}

      resolve({
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: expiresIn,
        expires_at: Date.now() + expiresIn * 1000 - 300000,
        projectId,
        email,
        oauthClientId: clientId,
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const requestHandler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      const reqUrl = new URL(req.url || "", `http://127.0.0.1:${boundPort}`);
      // The agy CLI registers `/auth/callback`; the legacy stealth flow used
      // `/oauth-callback`. Accept both so either redirect shape completes.
      if (reqUrl.pathname !== CALLBACK_PATH && reqUrl.pathname !== AGY_CALLBACK_PATH) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }

      const error = reqUrl.searchParams.get("error");
      const code = reqUrl.searchParams.get("code");
      const returnedState = reqUrl.searchParams.get("state");

      if (error) {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end(`<h3>Authentication Failed</h3><p>${escapeHtml(error)}</p>`);
        fail(new Error(`OAuth error: ${error}`));
        return;
      }

      if (!code || returnedState !== state) {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end("<h3>Invalid Callback</h3><p>State mismatch or missing authorization code.</p>");
        fail(new Error("OAuth state verification failed."));
        return;
      }

      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<h3>Success!</h3><p>Antigravity authentication successful. You can close this window.</p>");
      void completeWithCode(code);
    } catch (err) {
      fail(err);
    }
  };

  const startManualInput = (currentRedirectUri: string) => {
    const reader = callbacks.onManualCodeInput
      ? () => callbacks.onManualCodeInput!()
      : callbacks.onPrompt
      ? () =>
          callbacks.onPrompt!({
            message: "Paste the redirected localhost callback URL (or authorization code)",
            placeholder: `${currentRedirectUri}?code=...&state=...`,
          })
      : null;
    if (!reader) return;
    void reader()
      .then((raw) => {
        if (settled) return;
        const parsed = parseOAuthCallbackInput(raw, state);
        void completeWithCode(parsed.code);
      })
      .catch((err) => {
        if (!settled) {
          fail(err);
        }
      });
  };

  const portCandidates = [CALLBACK_PORT, ...CALLBACK_FALLBACK_PORTS.filter((p) => p !== CALLBACK_PORT)];

  for (const port of portCandidates) {
    const candidateServer = http.createServer(requestHandler);
    try {
      await new Promise<void>((res, rej) => {
        candidateServer.once("error", rej);
        candidateServer.listen(port, () => {
          candidateServer.removeListener("error", rej);
          res();
        });
      });
      server = candidateServer;
      boundPort = port;
      break;
    } catch (err: unknown) {
      try {
        candidateServer.close();
      } catch {}
      if (err && typeof err === "object" && "code" in err && err.code === "EADDRINUSE") {
        callbacks.onProgress?.(`Port ${port} is in use; trying fallback port...`);
        continue;
      }
      fail(err);
      return promise;
    }
  }

  const resolvedClient = resolveOAuthClientCredentials();
  redirectUri = callbacks.useOob
    ? AGY_OOB_REDIRECT_URI
    : resolveRedirectUri(resolvedClient, boundPort);

  const authUrl = buildOAuthUrl({
    clientId,
    redirectUri,
    state,
    codeChallenge: challenge,
    scopes: ANTIGRAVITY_SCOPES,
  });

  if (!server) {
    if (callbacks.onManualCodeInput || callbacks.onPrompt) {
      const urlStr = authUrl.toString();
      callbacks.onAuth?.({
        url: urlStr,
        instructions: `All callback ports (${portCandidates.join(", ")}) are busy; open the URL and paste the redirected callback URL.`,
      });
      callbacks.onProgress?.(`All callback ports busy; waiting for manual callback URL input...`);
      startManualInput(redirectUri);
      return promise;
    }
    throw new Error(
      `Failed to bind callback server on ports ${portCandidates.join(", ")}: All ports in use. Run '/agy login --paste' to sign in by pasting the callback URL.`
    );
  }

  activeLoginServer = server;
  activeLoginAbort = () => fail(new Error("Superseded by a new login attempt."));

  // Auto-cleanup timeout: after 5 minutes, if sign-in hasn't completed, close server
  timeoutId = setTimeout(() => {
    fail(new Error("Antigravity login timed out after 5 minutes."));
  }, 300_000);
  timeoutId.unref?.();

  server.on("error", (err) => {
    fail(new Error(`Callback server error on port ${boundPort}: ${err.message}`));
  });

  const urlStr = authUrl.toString();
  callbacks.onAuth?.({
    url: urlStr,
    instructions: callbacks.useOob
      ? "Sign in with Google. Copy the authorization code from https://antigravity.google/oauth-callback and paste it here."
      : boundPort === CALLBACK_PORT
      ? "Open the URL in your browser. Over SSH, forward port 51121 (ssh -L 51121:127.0.0.1:51121 <host>) or paste the callback URL."
      : `Open the URL in your browser (callback port ${boundPort}). Over SSH, forward port ${boundPort} (ssh -L ${boundPort}:127.0.0.1:${boundPort} <host>) or paste the callback URL.`,
  });
  callbacks.onProgress?.(`Opening browser for Antigravity sign-in: ${urlStr}`);
  if (callbacks.openBrowser ?? !callbacks.onAuth) {
    openBrowser(urlStr);
  }
  startManualInput(redirectUri);

  return promise;
}

export async function refreshAccessToken(
  refreshToken: string,
  existingProjectId?: string,
  options?: {
    email?: string;
    accountId?: string;
    signal?: AbortSignal;
    /** Client that minted this refresh token (binding hint); tried first. */
    clientId?: string;
  }
): Promise<AntigravityCredentials> {
  // Refresh tokens are bound to their issuing client (verified live: a token
  // minted by the shared client answers `unauthorized_client` under the agy
  // client and vice versa). Try the bound hint first, then the resolved
  // client, then the legacy builtin pair, then the agy pair — and remember
  // which one minted the credential.
  const secretByClient = new Map<string, string>();
  const registerClient = (clientId?: string, clientSecret?: string) => {
    if (clientId && clientSecret && !secretByClient.has(clientId)) {
      secretByClient.set(clientId, clientSecret);
    }
  };

  const resolved = resolveOAuthClientCredentials();
  registerClient(resolved.clientId, resolved.clientSecret);
  const builtin = getBuiltinAntigravityClientCredentials();
  registerClient(builtin?.clientId, builtin?.clientSecret);
  const cachedAgy = readAgyClientCache(defaultAgyCachePath());
  registerClient(cachedAgy?.clientId, cachedAgy?.clientSecret);

  if (secretByClient.size === 0) {
    throw new Error("Google Antigravity OAuth client credentials are unavailable for token refresh.");
  }

  // Bound hint first (when resolvable), then everything else in stealth order.
  const ordered: Array<{ clientId: string; clientSecret: string }> = [];
  if (options?.clientId && secretByClient.has(options.clientId)) {
    ordered.push({ clientId: options.clientId, clientSecret: secretByClient.get(options.clientId)! });
  }
  for (const [clientId, clientSecret] of secretByClient) {
    if (!ordered.some((c) => c.clientId === clientId)) {
      ordered.push({ clientId, clientSecret });
    }
  }
  const candidates = ordered;

  const userAgent = await buildHubUserAgent();
  let lastError = "";

  // Two passes: on pass 0, if every known pair is rejected with auth-shaped
  // errors (Google rotated the client in a fresh agy release), drop the cache,
  // re-extract from the local binary, and retry once with the fresh pair.
  for (let pass = 0; pass < 2; pass++) {
    for (const candidate of candidates) {
      const params = new URLSearchParams({
        client_id: candidate.clientId,
        client_secret: candidate.clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      });

      let res: Response;
      try {
        res = await fetch(OAUTH_TOKEN_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": userAgent,
            Accept: "application/json",
          },
          body: params.toString(),
          signal: options?.signal,
        });
      } catch (err) {
        throw err;
      }

      if (!res.ok) {
        const errText = await res.text();
        lastError = `(${candidate.clientId.slice(0, 16)}…) ${res.status}: ${errText.slice(0, 200)}`;
        // Client-bound mismatch surfaces as 400/401 invalid_client /
        // unauthorized_client / invalid_grant — try the next candidate.
        if (res.status === 400 || res.status === 401) continue;
        throw new Error(`Token refresh failed (${res.status}): ${errText}`);
      }

      const tokenData = (await res.json()) as Record<string, unknown>;
      const accessToken = typeof tokenData.access_token === "string" ? tokenData.access_token : "";
      const newRefreshToken = typeof tokenData.refresh_token === "string" ? tokenData.refresh_token : refreshToken;
      const expiresIn = typeof tokenData.expires_in === "number" ? tokenData.expires_in : 3600;

      // Persist the client binding so the next refresh starts with the right pair.
      try {
        recordCredentialClient(
          { email: options?.email, refreshToken: refreshToken },
          candidate.clientId
        );
      } catch {}

      return {
        access_token: accessToken,
        refresh_token: newRefreshToken,
        expires_in: expiresIn,
        expires_at: Date.now() + expiresIn * 1000 - 300000,
        projectId: existingProjectId || FALLBACK_PROJECT_ID,
        oauthClientId: candidate.clientId,
        ...(options?.email ? { email: options.email } : {}),
        ...(options?.accountId ? { accountId: options.accountId } : {}),
      };
    }

    if (pass === 0 && !options?.signal?.aborted) {
      invalidateAgyClientCache(defaultAgyCachePath());
      await ensureAgyOAuthClientCached().catch(() => false);
      const fresh = readAgyClientCache(defaultAgyCachePath());
      if (fresh && !candidates.some((c) => c.clientId === fresh.clientId)) {
        candidates.unshift({ clientId: fresh.clientId, clientSecret: fresh.clientSecret });
        continue;
      }
      break;
    }
  }

  throw new Error(`Token refresh failed for all known OAuth clients. Last error: ${lastError}`);
}

export function resolveBrowserLaunch(
  url: string,
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[] } {
  if (platform === "win32") {
    return { command: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url] };
  }
  if (platform === "darwin") {
    return { command: "open", args: [url] };
  }
  return { command: "xdg-open", args: [url] };
}

function openBrowser(url: string): void {
  const { command, args } = resolveBrowserLaunch(url);
  try {
    const child = execFile(command, args, { windowsHide: true }, () => {});
    child.unref?.();
  } catch {}
}
