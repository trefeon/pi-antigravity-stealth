import { describe, expect, test } from "bun:test";
import {
  buildGoogleAiPlanAuthorizeUrl,
  classifyGoogleInteractionsError,
  computeCodeExchangeJti,
  createDpopKey,
  createDpopProof,
  exchangeGoogleAiPlanCode,
  GOOGLE_AI_PLAN_AUTHORIZE_URL,
  GOOGLE_AI_PLAN_CALLBACK_PATH,
  GOOGLE_AI_PLAN_MODELS,
  GOOGLE_AI_PLAN_QUOTA_SCOPE,
  GOOGLE_AI_PLAN_TOKEN_URL,
  hasRequiredQuotaScope,
  refreshGoogleAiPlanToken,
  validateGoogleIdToken,
  type GoogleAiPlanClient,
  type GoogleAiPlanCredential,
} from "../src/google-ai-plan.ts";

const TEST_CLIENT: GoogleAiPlanClient = {
  clientId: "test-client-id.apps.googleusercontent.com",
  clientSecret: "test-client-secret",
};

function makeFakeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.fake-sig`;
}

describe("Google AI Plan DPoP & OAuth foundation", () => {
  test("creates P-256 DPoP key and signs RFC 9449 proof with clean public JWK and 64-byte R||S signature", async () => {
    const key = await createDpopKey();
    expect(key.kty).toBe("EC");
    expect(key.crv).toBe("P-256");
    expect(typeof key.d).toBe("string");

    const proof = await createDpopProof(key, {
      jti: "test-jti-123",
      nonce: "server-nonce-abc",
      iat: 1_795_000_000,
    });

    const parts = proof.split(".");
    expect(parts.length).toBe(3);

    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    expect(header.typ).toBe("dpop+jwt");
    expect(header.alg).toBe("ES256");
    expect(Object.keys(header.jwk).sort()).toEqual(["crv", "kty", "x", "y"]);

    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    expect(payload).toEqual({
      jti: "test-jti-123",
      nonce: "server-nonce-abc",
      htm: "POST",
      htu: GOOGLE_AI_PLAN_TOKEN_URL,
      iat: 1_795_000_000,
    });

    const sigBytes = Buffer.from(parts[2]!, "base64url");
    expect(sigBytes.length).toBe(64);

    const pubKey = await crypto.subtle.importKey(
      "jwk",
      header.jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pubKey,
      sigBytes,
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    expect(verified).toBe(true);
  });

  test("computes SHA-256 base64url jti for authorization code exchange", async () => {
    const code = "4/0AeanS0exampleCode";
    const jti = await computeCodeExchangeJti(code);
    const expected = Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code)),
    ).toString("base64url");
    expect(jti).toBe(expected);
  });

  test("validates OIDC ID token claims strictly", () => {
    const nowSec = 1_795_000_000;
    const valid = makeFakeJwt({
      iss: "https://accounts.google.com",
      aud: TEST_CLIENT.clientId,
      nonce: "nonce-1",
      exp: nowSec + 3600,
      email: "dev@example.com",
      sub: "user-42",
    });

    const claims = validateGoogleIdToken(valid, "nonce-1", TEST_CLIENT.clientId, nowSec * 1000);
    expect(claims.email).toBe("dev@example.com");
    expect(claims.sub).toBe("user-42");

    expect(() =>
      validateGoogleIdToken(
        makeFakeJwt({ iss: "https://evil.example", aud: TEST_CLIENT.clientId, nonce: "nonce-1", exp: nowSec + 3600 }),
        "nonce-1",
        TEST_CLIENT.clientId,
        nowSec * 1000,
      ),
    ).toThrow();

    expect(() =>
      validateGoogleIdToken(
        makeFakeJwt({ iss: "accounts.google.com", aud: "other-client", nonce: "nonce-1", exp: nowSec + 3600 }),
        "nonce-1",
        TEST_CLIENT.clientId,
        nowSec * 1000,
      ),
    ).toThrow();

    expect(() =>
      validateGoogleIdToken(
        makeFakeJwt({ iss: "accounts.google.com", aud: TEST_CLIENT.clientId, nonce: "wrong-nonce", exp: nowSec + 3600 }),
        "nonce-1",
        TEST_CLIENT.clientId,
        nowSec * 1000,
      ),
    ).toThrow();

    expect(() =>
      validateGoogleIdToken(
        makeFakeJwt({ iss: "accounts.google.com", aud: TEST_CLIENT.clientId, nonce: "nonce-1", exp: nowSec - 120 }),
        "nonce-1",
        TEST_CLIENT.clientId,
        nowSec * 1000,
      ),
    ).toThrow();
  });

  test("checks peruserquota scope and builds valid authorize URL", () => {
    expect(hasRequiredQuotaScope(`openid email ${GOOGLE_AI_PLAN_QUOTA_SCOPE}`)).toBe(true);
    expect(hasRequiredQuotaScope("openid email profile")).toBe(false);
    expect(hasRequiredQuotaScope(undefined)).toBe(false);

    const url = new URL(
      buildGoogleAiPlanAuthorizeUrl({
        clientId: TEST_CLIENT.clientId,
        redirectUri: `http://127.0.0.1:54321${GOOGLE_AI_PLAN_CALLBACK_PATH}`,
        codeChallenge: "challenge-xyz",
        state: "state-xyz",
        nonce: "nonce-xyz",
      }),
    );
    expect(`${url.origin}${url.pathname}`).toBe(GOOGLE_AI_PLAN_AUTHORIZE_URL);
    expect(url.searchParams.get("client_id")).toBe(TEST_CLIENT.clientId);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toContain(GOOGLE_AI_PLAN_QUOTA_SCOPE);
    expect(url.searchParams.get("nonce")).toBe("nonce-xyz");
  });

  test("exchanges authorization code with SHA-256 code jti and validates scope", async () => {
    const dpopKey = await createDpopKey();
    const expectedJti = await computeCodeExchangeJti("auth-code-1");
    let seenDpopHeader = "";

    const mockFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenDpopHeader = headers.get("DPoP") ?? "";
      return new Response(
        JSON.stringify({
          access_token: "ya29.access",
          refresh_token: "1//refresh",
          expires_in: 3600,
          scope: `openid email profile ${GOOGLE_AI_PLAN_QUOTA_SCOPE}`,
          id_token: makeFakeJwt({
            iss: "https://accounts.google.com",
            aud: TEST_CLIENT.clientId,
            nonce: "nonce-ex",
            exp: Math.floor(Date.now() / 1000) + 3600,
            email: "user@example.com",
          }),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const cred = await exchangeGoogleAiPlanCode(TEST_CLIENT, {
      code: "auth-code-1",
      codeVerifier: "verifier-1",
      redirectUri: `http://127.0.0.1:50000${GOOGLE_AI_PLAN_CALLBACK_PATH}`,
      nonce: "nonce-ex",
      dpopKey,
      fetchImpl: mockFetch,
    });

    const proofPayload = JSON.parse(
      Buffer.from(seenDpopHeader.split(".")[1]!, "base64url").toString("utf8"),
    );
    expect(proofPayload.jti).toBe(expectedJti);
    expect(cred.access).toBe("ya29.access");
    expect(cred.refresh).toBe("1//refresh");
    expect(cred.email).toBe("user@example.com");
    expect(cred.accessOff).toBeUndefined();
  });

  test("refreshes token recovering from use_dpop_nonce and invalid_dpop_proof clock skew", async () => {
    const dpopKey = await createDpopKey();
    const cred: GoogleAiPlanCredential = {
      type: "oauth",
      access: "old-access",
      refresh: "1//refresh",
      expires: 0,
      dpopKey,
    };

    let callCount = 0;
    const seenProofs: Array<{ nonce?: string; iat?: number }> = [];
    const serverDate = "Mon, 30 Nov 2026 07:00:00 GMT";
    const expectedServerSec = Math.floor(Date.parse(serverDate) / 1000);

    const mockFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      callCount++;
      const headers = new Headers(init?.headers);
      const dpop = headers.get("DPoP") ?? "";
      const payload = JSON.parse(Buffer.from(dpop.split(".")[1]!, "base64url").toString("utf8"));
      seenProofs.push({ nonce: payload.nonce, iat: payload.iat });

      if (callCount === 1) {
        return new Response(JSON.stringify({ error: "use_dpop_nonce" }), {
          status: 400,
          headers: { "Content-Type": "application/json", "DPoP-Nonce": "fresh-nonce-1", Date: serverDate },
        });
      }
      if (callCount === 2) {
        return new Response(JSON.stringify({ error: "invalid_dpop_proof" }), {
          status: 400,
          headers: { "Content-Type": "application/json", Date: serverDate },
        });
      }
      return new Response(
        JSON.stringify({ access_token: "new-access", refresh_token: "1//rotated-refresh", expires_in: 3600 }),
        {
          status: 200,
          headers: { "Content-Type": "application/json", "DPoP-Nonce": "fresh-nonce-2" },
        },
      );
    };

    const refreshed = await refreshGoogleAiPlanToken(TEST_CLIENT, cred, { fetchImpl: mockFetch });
    expect(callCount).toBe(3);
    expect(seenProofs[1]!.nonce).toBe("fresh-nonce-1");
    expect(seenProofs[2]!.nonce).toBe("fresh-nonce-1");
    expect(seenProofs[2]!.iat).toBe(expectedServerSec);
    expect(refreshed.access).toBe("new-access");
    expect(refreshed.refresh).toBe("1//rotated-refresh");
    expect(refreshed.dpopNonce).toBe("fresh-nonce-2");
  });

  test("refresh throws terminal re-login error on invalid_grant and unauthorized_client", async () => {
    const dpopKey = await createDpopKey();
    const cred: GoogleAiPlanCredential = {
      type: "oauth",
      access: "old-access",
      refresh: "1//refresh",
      expires: 0,
      dpopKey,
    };

    for (const errCode of ["invalid_grant", "unauthorized_client"]) {
      let calls = 0;
      const mockFetch = async () => {
        calls++;
        return new Response(JSON.stringify({ error: errCode }), { status: 400 });
      };

      await expect(refreshGoogleAiPlanToken(TEST_CLIENT, cred, { fetchImpl: mockFetch })).rejects.toThrow(
        /no longer valid/i,
      );
      expect(calls).toBe(1);
    }
  });

  test("classifies Gemini Interactions API errors and exposes static model catalog", () => {
    expect(classifyGoogleInteractionsError(429, { error: { status: "RESOURCE_EXHAUSTED" } })).toBe(
      "quota_exhausted",
    );
    expect(
      classifyGoogleInteractionsError(403, { error: { status: "PERMISSION_DENIED", message: "OAUTH_CLIENT_DISABLED" } }),
    ).toBe("client_disabled");
    expect(
      classifyGoogleInteractionsError(403, { error: { status: "PERMISSION_DENIED", message: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" } }),
    ).toBe("access_off");
    expect(
      classifyGoogleInteractionsError(403, { error: { status: "PERMISSION_DENIED", message: "Model entitlement missing" } }),
    ).toBe("model_entitlement_denied");
    expect(
      classifyGoogleInteractionsError(403, { error: { status: "PERMISSION_DENIED", message: "Account NOT_ELIGIBLE for AI Ultra pilot" } }),
    ).toBe("model_entitlement_denied");
    expect(classifyGoogleInteractionsError(503, "Service Unavailable")).toBe("transient_unavailable");
    expect(classifyGoogleInteractionsError(504, "Gateway Timeout")).toBe("transient_unavailable");

    expect(GOOGLE_AI_PLAN_MODELS.map((m) => m.id)).toEqual([
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-3.5-flash-lite",
    ]);
  });
});
