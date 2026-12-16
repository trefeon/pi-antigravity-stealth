/**
 * src/google-ai-plan.ts
 *
 * Standalone, zero-credential, ToS-compliant foundation for Google's sanctioned
 * Google AI Plan (`generative-language.peruserquota`) OAuth + RFC 9449 DPoP +
 * Gemini Interactions API pathway.
 *
 * NOTE: This module is intentionally NOT wired into `src/index.ts`.
 * As of December 16, 2026, Google runs a 30-day third-party harness pilot
 * (through January 9, 2027) for personal Google AI Ultra (`@gmail.com`) accounts
 * with native support already built into Amp, fx (Vercel), Hermes Agent, omp,
 * OpenClaw, OpenCode, and Pi. Google approves each harness's `Desktop app` OAuth
 * client individually and forbids reusing another app's client ID.
 * See `docs/GOOGLE_AI_PLAN_ROADMAP.md`.
 */

export const GOOGLE_AI_PLAN_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_AI_PLAN_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_INTERACTIONS_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const GOOGLE_INTERACTIONS_PER_USER_QUOTA_PATH = "/interactions:createPerUserQuota";
export const GOOGLE_AI_PLAN_QUOTA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
export const GOOGLE_AI_PLAN_SCOPES: readonly string[] = [
  "openid",
  "email",
  "profile",
  GOOGLE_AI_PLAN_QUOTA_SCOPE,
];
export const GOOGLE_AI_PLAN_CALLBACK_PATH = "/oauth2callback";
export const GOOGLE_AI_PLAN_MAX_REQUEST_BYTES = 100 * 1024 * 1024;
export const GOOGLE_AI_PLAN_MAX_IMAGES_PER_REQUEST = 3600;

export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ThinkingLevelMap {
  off: null;
  minimal: ThinkingLevel | null;
  low: ThinkingLevel | null;
  medium: ThinkingLevel | null;
  high: ThinkingLevel | null;
  xhigh: ThinkingLevel | null;
  max: ThinkingLevel | null;
}

export interface GoogleAiPlanModelSpec {
  id: string;
  name: string;
  api: "google-interactions";
  provider: "google-ai-plan";
  baseUrl: string;
  reasoning: true;
  thinkingLevelMap: ThinkingLevelMap;
  input: readonly ("text" | "image")[];
  cost: { input: 0; output: 0; cacheRead: 0; cacheWrite: 0 };
  contextWindow: number;
  maxTokens: number;
  maxRequestBytes: number;
  maxImagesPerRequest: number;
}

const GEMINI_4_XHIGH: ThinkingLevelMap = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: null,
};

const GEMINI_4: ThinkingLevelMap = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: null,
  max: null,
};

const FLASH_LITE: ThinkingLevelMap = {
  off: null,
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: null,
  max: null,
};

const FIXED_MODEL_ENTRIES: readonly { id: string; name: string; thinkingLevelMap: ThinkingLevelMap }[] = [
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", thinkingLevelMap: GEMINI_4_XHIGH },
  { id: "gemini-4-neon", name: "Gemini 4 Neon", thinkingLevelMap: GEMINI_4_XHIGH },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", thinkingLevelMap: GEMINI_4 },
  { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite", thinkingLevelMap: FLASH_LITE },
];

/**
 * Fixed Gemini-only model roster served by `interactions:createPerUserQuota`.
 * Partner docs specify this static list because the plan has no model list endpoint.
 */
export const GOOGLE_AI_PLAN_MODELS: readonly GoogleAiPlanModelSpec[] = FIXED_MODEL_ENTRIES.map(
  ({ id, name, thinkingLevelMap }) => ({
    id,
    name,
    api: "google-interactions",
    provider: "google-ai-plan",
    baseUrl: GOOGLE_INTERACTIONS_BASE_URL,
    reasoning: true,
    thinkingLevelMap,
    input: ["text", "image"] as const,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 65536,
    maxRequestBytes: GOOGLE_AI_PLAN_MAX_REQUEST_BYTES,
    maxImagesPerRequest: GOOGLE_AI_PLAN_MAX_IMAGES_PER_REQUEST,
  }),
);

/** An app's own Google `Desktop app` OAuth client approved for Google AI Plan access. */
export interface GoogleAiPlanClient {
  clientId: string;
  clientSecret: string;
}

/** P-256 private JWK stored with the credential. */
export interface EcPrivateJwk {
  kty: string;
  crv: string;
  x: string;
  y: string;
  d: string;
}

/** DPoP-bound OAuth credential for `google-ai-plan`. */
export interface GoogleAiPlanCredential {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  dpopKey: EcPrivateJwk;
  dpopNonce?: string;
  accessOff?: boolean;
  email?: string;
  sub?: string;
}

export interface ValidatedGoogleIdToken {
  iss: string;
  aud: string;
  exp: number;
  nonce: string;
  email?: string;
  sub?: string;
}

export type GoogleAiPlanErrorKind =
  | "quota_exhausted"
  | "model_entitlement_denied"
  | "access_off"
  | "client_disabled"
  | "transient_unavailable"
  | "auth_invalid"
  | "unknown";

interface TokenEndpointBody {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const SIGN_IN_AGAIN_MESSAGE =
  "Your Google AI plan sign-in is no longer valid (expired, revoked, or client unauthorized). Run /login to sign in again.";

const encoder = new TextEncoder();

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Buffer.from(view).toString("base64url");
}

function randomToken(byteLength: number): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return base64url(buf);
}

/** Generate a fresh ECDSA P-256 key pair for RFC 9449 DPoP proof signing. */
export async function createDpopKey(): Promise<EcPrivateJwk> {
  const { privateKey } = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign"],
  );
  const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", privateKey);
  if (!kty || !crv || !x || !y || !d) {
    throw new Error("Failed to export P-256 DPoP JWK");
  }
  return { kty, crv, x, y, d };
}

/**
 * Sign an RFC 9449 `dpop+jwt` proof for Google's OAuth token endpoint.
 *
 * Public `jwk` intentionally includes only `{ kty, crv, x, y }` because Google
 * rejects `ext`, `key_ops`, and private `d` fields. WebCrypto ECDSA produces raw
 * 64-byte `R||S` signatures, matching RFC 9449 / JWS ES256.
 */
export async function createDpopProof(
  key: EcPrivateJwk,
  claims: { jti: string; nonce?: string; iat?: number; htu?: string; htm?: string },
): Promise<string> {
  const { kty, crv, x, y } = key;
  const header = {
    typ: "dpop+jwt",
    alg: "ES256",
    jwk: { kty, crv, x, y },
  };
  const {
    iat = Math.floor(Date.now() / 1000),
    htm = "POST",
    htu = GOOGLE_AI_PLAN_TOKEN_URL,
    ...rest
  } = claims;
  const payload = { ...rest, htm, htu, iat };
  const input = `${base64url(encoder.encode(JSON.stringify(header)))}.${base64url(
    encoder.encode(JSON.stringify(payload)),
  )}`;
  const signingKey = await crypto.subtle.importKey(
    "jwk",
    key,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingKey,
    encoder.encode(input),
  );
  return `${input}.${base64url(signature)}`;
}

/** Compute the required `jti` (`base64url(SHA-256(code))`) for authorization-code exchange. */
export async function computeCodeExchangeJti(code: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(code));
  return base64url(digest);
}

/**
 * Validate Google OIDC ID token claims per OpenID Connect Core 3.1.3.7
 * (token received directly over TLS from Google's token endpoint).
 */
export function validateGoogleIdToken(
  idToken: string | undefined,
  expectedNonce: string,
  expectedClientId: string,
  nowMs: number = Date.now(),
): ValidatedGoogleIdToken {
  if (!idToken) {
    throw new Error("Google sign-in returned no ID token");
  }
  const parts = idToken.split(".");
  if (parts.length < 2 || !parts[1]) {
    throw new Error("Google sign-in returned a malformed ID token");
  }
  let claims: {
    iss?: unknown;
    aud?: unknown;
    exp?: unknown;
    nonce?: unknown;
    email?: unknown;
    sub?: unknown;
  };
  try {
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw new Error("Google sign-in returned an unparseable ID token");
  }
  const issuerOk =
    claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com";
  const exp = typeof claims.exp === "number" ? claims.exp : 0;
  const notExpired = exp * 1000 > nowMs - 60_000;
  if (
    !issuerOk ||
    claims.aud !== expectedClientId ||
    claims.nonce !== expectedNonce ||
    !notExpired
  ) {
    throw new Error("Google sign-in returned an ID token that failed validation");
  }
  return {
    iss: claims.iss as string,
    aud: claims.aud as string,
    exp,
    nonce: claims.nonce as string,
    ...(typeof claims.email === "string" ? { email: claims.email } : {}),
    ...(typeof claims.sub === "string" ? { sub: claims.sub } : {}),
  };
}

/** Check whether the granted OAuth scope string includes `generative-language.peruserquota`. */
export function hasRequiredQuotaScope(scope: string | undefined): boolean {
  if (!scope) return false;
  return scope
    .split(/\s+/)
    .filter(Boolean)
    .includes(GOOGLE_AI_PLAN_QUOTA_SCOPE);
}

/** Build the Google OAuth2 authorization URL with PKCE S256 and OIDC nonce. */
export function buildGoogleAiPlanAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  nonce: string;
}): string {
  const search = new URLSearchParams({
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    response_type: "code",
    scope: GOOGLE_AI_PLAN_SCOPES.join(" "),
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
    state: params.state,
    nonce: params.nonce,
  });
  return `${GOOGLE_AI_PLAN_AUTHORIZE_URL}?${search.toString()}`;
}

async function postTokenEndpoint(
  client: GoogleAiPlanClient,
  params: Record<string, string>,
  dpopProof: string,
  signal?: AbortSignal,
  fetchImpl: FetchLike = fetch,
): Promise<{
  status: number;
  body: TokenEndpointBody;
  nonce: string | undefined;
  serverTime: number | undefined;
}> {
  const timeoutSignal = AbortSignal.timeout(30_000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetchImpl(GOOGLE_AI_PLAN_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      DPoP: dpopProof,
    },
    body: new URLSearchParams({
      ...params,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    }),
    signal: combinedSignal,
  });
  const text = await response.text();
  let body: TokenEndpointBody;
  try {
    body = JSON.parse(text) as TokenEndpointBody;
  } catch {
    body = { error: `HTTP ${response.status}`, error_description: text };
  }
  const dateHeader = response.headers.get("date");
  const parsedDate = dateHeader ? Date.parse(dateHeader) : Number.NaN;
  return {
    status: response.status,
    body,
    nonce: response.headers.get("dpop-nonce") ?? undefined,
    serverTime: Number.isNaN(parsedDate) ? undefined : Math.floor(parsedDate / 1000),
  };
}

function describeTokenError(prefix: string, status: number, body: TokenEndpointBody): Error {
  return new Error(`${prefix}: ${status} ${body.error ?? ""} ${body.error_description ?? ""}`.trim());
}

function computeAccessExpiry(expiresInSeconds: number | undefined): number {
  return Date.now() + (expiresInSeconds ?? 3599) * 1000;
}

/**
 * Exchange an authorization code for DPoP-bound tokens.
 *
 * When `allowMissingQuotaScope` is true, a grant missing `peruserquota` is
 * returned with `accessOff: true` instead of throwing, matching OMP's
 * `required-scope` auth-rule semantics.
 */
export async function exchangeGoogleAiPlanCode(
  client: GoogleAiPlanClient,
  params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    nonce: string;
    dpopKey: EcPrivateJwk;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    allowMissingQuotaScope?: boolean;
  },
): Promise<GoogleAiPlanCredential> {
  const jti = await computeCodeExchangeJti(params.code);
  const dpopProof = await createDpopProof(params.dpopKey, { jti });
  const { status, body } = await postTokenEndpoint(
    client,
    {
      grant_type: "authorization_code",
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
    },
    dpopProof,
    params.signal,
    params.fetchImpl,
  );
  if (status !== 200 || !body.access_token || !body.refresh_token) {
    throw describeTokenError("Google sign-in failed", status, body);
  }
  const hasScope = hasRequiredQuotaScope(body.scope);
  if (!hasScope && !params.allowMissingQuotaScope) {
    throw new Error(
      "Google did not grant access to the Google AI plan quota scope. Try signing in again.",
    );
  }
  const idClaims = validateGoogleIdToken(body.id_token, params.nonce, client.clientId);
  return {
    type: "oauth",
    access: body.access_token,
    refresh: body.refresh_token,
    expires: computeAccessExpiry(body.expires_in),
    dpopKey: params.dpopKey,
    ...(!hasScope ? { accessOff: true } : {}),
    ...(idClaims.email ? { email: idClaims.email } : {}),
    ...(idClaims.sub ? { sub: idClaims.sub } : {}),
  };
}

/**
 * Refresh a DPoP-bound Google AI Plan access token.
 *
 * Handles up to 2 automatic retries for:
 * - `use_dpop_nonce`: updates `nonce` from `DPoP-Nonce` response header.
 * - `invalid_dpop_proof`: adopts `serverTime` from HTTP `Date` header for >10s clock skew.
 *
 * Maps `invalid_grant` and `unauthorized_client` to a terminal re-login error.
 */
export async function refreshGoogleAiPlanToken(
  client: GoogleAiPlanClient,
  credential: GoogleAiPlanCredential,
  options: { signal?: AbortSignal; fetchImpl?: FetchLike } = {},
): Promise<GoogleAiPlanCredential> {
  const proofClaims: { nonce?: string; iat?: number } = {
    ...(typeof credential.dpopNonce === "string" ? { nonce: credential.dpopNonce } : {}),
  };

  const sendRefresh = async () => {
    const proof = await createDpopProof(credential.dpopKey, {
      jti: randomToken(24),
      ...proofClaims,
    });
    return postTokenEndpoint(
      client,
      {
        grant_type: "refresh_token",
        refresh_token: credential.refresh,
      },
      proof,
      options.signal,
      options.fetchImpl,
    );
  };

  let result = await sendRefresh();
  for (let retry = 0; retry < 2; retry++) {
    if (result.body.error === "use_dpop_nonce" && result.nonce && proofClaims.nonce !== result.nonce) {
      proofClaims.nonce = result.nonce;
    } else if (
      result.body.error === "invalid_dpop_proof" &&
      proofClaims.iat === undefined &&
      result.serverTime !== undefined
    ) {
      proofClaims.iat = result.serverTime;
    } else {
      break;
    }
    result = await sendRefresh();
  }

  const { status, body, nonce } = result;
  if (status !== 200 || !body.access_token) {
    if (body.error === "invalid_grant" || body.error === "unauthorized_client") {
      throw new Error(SIGN_IN_AGAIN_MESSAGE);
    }
    throw describeTokenError("Google token refresh failed", status, body);
  }

  const nextNonce = nonce ?? proofClaims.nonce;
  return {
    ...credential,
    access: body.access_token,
    ...(body.refresh_token ? { refresh: body.refresh_token } : {}),
    expires: computeAccessExpiry(body.expires_in),
    ...(nextNonce ? { dpopNonce: nextNonce } : {}),
  };
}

/**
 * Classify errors returned by `interactions:createPerUserQuota`.
 *
 * Callers must NOT retry or rotate to other accounts on `client_disabled` or `access_off`.
 */
export function classifyGoogleInteractionsError(
  status: number,
  body: { error?: { status?: string; message?: string; details?: unknown[] } } | string,
): GoogleAiPlanErrorKind {
  const rawText = typeof body === "string" ? body : JSON.stringify(body ?? {});
  const upperText = rawText.toUpperCase();
  const errorStatus =
    typeof body === "object" && body?.error?.status ? body.error.status.toUpperCase() : "";

  if (status === 503 || status === 504) {
    return "transient_unavailable";
  }
  if (status === 401 || errorStatus === "UNAUTHENTICATED") {
    return "auth_invalid";
  }
  if (status === 429 || errorStatus === "RESOURCE_EXHAUSTED") {
    return "quota_exhausted";
  }
  if (status === 403 || errorStatus === "PERMISSION_DENIED") {
    if (
      upperText.includes("OAUTH_CLIENT_DISABLED") ||
      upperText.includes("CLIENT_DISABLED") ||
      upperText.includes("CLIENT HAS BEEN DISABLED") ||
      upperText.includes("ACCESS_DISABLED")
    ) {
      return "client_disabled";
    }
    if (
      upperText.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") ||
      upperText.includes("INSUFFICIENT_SCOPES") ||
      upperText.includes("INSUFFICIENT SCOPE") ||
      upperText.includes("MISSING REQUIRED SCOPE")
    ) {
      return "access_off";
    }
    if (
      upperText.includes("ENTITLEMENT") ||
      upperText.includes("ALLOWANCE") ||
      upperText.includes("MODEL_NOT_ALLOWED") ||
      upperText.includes("PLAN_REQUIRED") ||
      upperText.includes("SUBSCRIPTION") ||
      upperText.includes("NOT_ELIGIBLE") ||
      upperText.includes("ELIGIBILITY")
    ) {
      return "model_entitlement_denied";
    }
  }
  return "unknown";
}
