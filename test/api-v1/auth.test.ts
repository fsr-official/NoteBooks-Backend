import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiFailure } from "@/lib/api-v1/errors";
import { requireAdminBearer, requireUserBearer } from "@/lib/auth/authorization";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { withClientAuthentication } from "@/lib/auth/public-route";
import type { ApiClientRecord } from "@/lib/auth/types";

const authState = vi.hoisted(() => ({
  getRegisteredClient: vi.fn(),
  getActiveSigningKey: vi.fn(),
  reserveRequestNonce: vi.fn(),
  isSigningKeyRevoked: vi.fn(),
  enforceClientAndIpRateLimits: vi.fn(),
  enforceUserRateLimit: vi.fn(),
  recordAuthFailure: vi.fn(),
  recordApiTelemetry: vi.fn(),
  verifySupabaseJwt: vi.fn(),
  hasAdminMembership: vi.fn(),
  nonces: new Set<string>(),
}));

vi.mock("@/lib/auth/registry", () => ({
  getRegisteredClient: authState.getRegisteredClient,
  getActiveSigningKey: authState.getActiveSigningKey,
}));

vi.mock("@/lib/api-v1/redis", () => ({
  reserveRequestNonce: authState.reserveRequestNonce,
  isSigningKeyRevoked: authState.isSigningKeyRevoked,
}));

vi.mock("@/lib/auth/rate-limit", () => ({
  enforceClientAndIpRateLimits: authState.enforceClientAndIpRateLimits,
  enforceUserRateLimit: authState.enforceUserRateLimit,
}));

vi.mock("@/lib/auth/audit", () => ({
  recordAuthFailure: authState.recordAuthFailure,
  writeAuditEvent: vi.fn(),
}));

vi.mock("@/lib/auth/supabase-auth", () => ({
  verifySupabaseJwt: authState.verifySupabaseJwt,
}));

vi.mock("@/lib/auth/admin-users", () => ({
  hasAdminMembership: authState.hasAdminMembership,
}));

vi.mock("@/lib/api-v1/telemetry", () => ({
  recordApiTelemetry: authState.recordApiTelemetry,
}));

const USER_ID = "2eb1df06-4b79-4b66-a240-826f73fda8a9";
const { privateKey, publicKey: publicKeyObject } = generateKeyPairSync("ed25519");
const publicKey = publicKeyObject.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
const publicClient: ApiClientRecord = {
  id: "site-public",
  name: "Synthetic website",
  type: "first-party-public",
  scopes: ["read:catalog", "read:notes", "read:media"],
  rateLimit: { requests: 120, windowSeconds: 60, burst: 30 },
  enabled: true,
};
const serverClient: ApiClientRecord = {
  id: "server-client",
  name: "Synthetic server",
  type: "first-party-server",
  scopes: ["read:catalog", "user:data", "admin:*"],
  rateLimit: { requests: 120, windowSeconds: 60, burst: 30 },
  enabled: true,
};

function request(
  url: string,
  clientId = publicClient.id,
  headers: Record<string, string> = {},
): Request {
  return new Request(url, {
    headers: { "X-Client-ID": clientId, ...headers },
  });
}

function signedRequest(
  nonce: string,
  timestamp: number,
  method = "GET",
  body?: string,
): Request {
  const url = "https://backend.test/api/v1/catalog?limit=1";
  const bodyHash = createHash("sha256").update(body ?? "").digest("hex");
  const signedInput = [
    method,
    "/api/v1/catalog?limit=1",
    String(timestamp),
    nonce,
    bodyHash,
  ].join("\n");
  const signature = sign(null, Buffer.from(signedInput), privateKey).toString("base64url");
  const headers = {
    "X-Client-ID": serverClient.id,
    "X-Request-Key-ID": "server-key-1",
    "X-Request-Timestamp": String(timestamp),
    "X-Request-Nonce": nonce,
    "X-Request-Signature": signature,
  };
  return new Request(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

function success(): Promise<Response> {
  return Promise.resolve(Response.json({ ok: true }));
}

beforeEach(() => {
  authState.nonces.clear();
  authState.getRegisteredClient.mockImplementation(async (id: string) => {
    if (id === serverClient.id) return serverClient;
    if (id === publicClient.id) return publicClient;
    return null;
  });
  authState.getActiveSigningKey.mockResolvedValue({
    clientId: serverClient.id,
    keyId: "server-key-1",
    publicKey,
  });
  authState.reserveRequestNonce.mockImplementation(async (
    clientId: string,
    keyId: string,
    nonce: string,
  ) => {
    const key = `${clientId}:${keyId}:${nonce}`;
    if (authState.nonces.has(key)) return false;
    authState.nonces.add(key);
    return true;
  });
  authState.isSigningKeyRevoked.mockResolvedValue(false);
  authState.enforceClientAndIpRateLimits.mockResolvedValue(undefined);
  authState.enforceUserRateLimit.mockResolvedValue(undefined);
  authState.recordAuthFailure.mockResolvedValue(undefined);
  authState.recordApiTelemetry.mockResolvedValue(undefined);
  authState.verifySupabaseJwt.mockResolvedValue({ sub: USER_ID });
  authState.hasAdminMembership.mockResolvedValue(true);
  vi.stubEnv("CORS_ALLOWED_ORIGINS", "https://reader.test,app://notebooks");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("API client authentication", () => {
  it("requires a registered client ID and audits missing identity", async () => {
    const response = await withClientAuthentication(
      new Request("https://backend.test/api/v1/catalog"),
      ["read:catalog"],
      success,
    );

    expect(response.status).toBe(401);
    expect(authState.getRegisteredClient).not.toHaveBeenCalled();
    expect(authState.recordAuthFailure).toHaveBeenCalledOnce();
  });

  it("rejects a syntactically valid but unregistered client ID", async () => {
    const response = await withClientAuthentication(
      request("https://backend.test/api/v1/catalog", "unknown-client"),
      ["read:catalog"],
      success,
    );

    expect(response.status).toBe(401);
    expect(authState.getRegisteredClient).toHaveBeenCalledWith("unknown-client");
  });

  it("accepts a registered public client but does not treat its ID as a user credential", async () => {
    const response = await withClientAuthentication(
      request("https://backend.test/api/v1/catalog", publicClient.id, {
        Origin: "https://reader.test",
      }),
      ["read:catalog"],
      success,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://reader.test");
    await expect(requireUserBearer(request("https://backend.test/api/v1/me"), publicClient))
      .rejects.toMatchObject({ status: 403 });
  });

  it("rejects disabled clients and clients missing the route scope", async () => {
    authState.getRegisteredClient.mockResolvedValueOnce({ ...publicClient, enabled: false });
    const disabled = await withClientAuthentication(
      request("https://backend.test/api/v1/catalog"),
      ["read:catalog"],
      success,
    );
    expect(disabled.status).toBe(401);

    authState.getRegisteredClient.mockResolvedValueOnce({
      ...publicClient,
      scopes: ["read:notes"],
    });
    const missingScope = await withClientAuthentication(
      request("https://backend.test/api/v1/catalog"),
      ["read:catalog"],
      success,
    );
    expect(missingScope.status).toBe(403);
  });

  it("requires a valid signature for server clients and rejects expired timestamps", async () => {
    const noSignature = await withClientAuthentication(
      request("https://backend.test/api/v1/catalog", serverClient.id),
      ["read:catalog"],
      success,
    );
    expect(noSignature.status).toBe(401);

    const stale = signedRequest(
      randomBytes(16).toString("base64url"),
      Math.floor(Date.now() / 1_000) - 301,
    );
    const expired = await withClientAuthentication(stale, ["read:catalog"], success);
    expect(expired.status).toBe(401);
    expect(authState.reserveRequestNonce).not.toHaveBeenCalled();
  });

  it("verifies Ed25519 signatures and atomically rejects nonce replay", async () => {
    const now = Math.floor(Date.now() / 1_000);
    const nonce = randomBytes(16).toString("base64url");
    const first = await withClientAuthentication(
      signedRequest(nonce, now),
      ["read:catalog"],
      success,
    );
    const replay = await withClientAuthentication(
      signedRequest(nonce, now),
      ["read:catalog"],
      success,
    );

    expect(first.status).toBe(200);
    expect(replay.status).toBe(401);
    expect(authState.reserveRequestNonce).toHaveBeenCalledTimes(2);
    expect(authState.recordAuthFailure).toHaveBeenCalled();
  });

  it("verifies the signed body digest without consuming the request body", async () => {
    const body = "signed request payload";
    const signed = signedRequest(
      randomBytes(16).toString("base64url"),
      Math.floor(Date.now() / 1_000),
      "POST",
      body,
    );
    const response = await withClientAuthentication(signed, ["read:catalog"], async () =>
      Response.json({ body: await signed.text() }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ body });
  });

  it("rejects a tampered body and signatures bound to a different method or target", async () => {
    const timestamp = Math.floor(Date.now() / 1_000);
    const body = "original signed body";
    const signedBody = signedRequest(
      randomBytes(16).toString("base64url"),
      timestamp,
      "POST",
      body,
    );
    const tamperedBody = await withClientAuthentication(
      new Request(signedBody.url, {
        method: "POST",
        headers: signedBody.headers,
        body: "modified body",
      }),
      ["read:catalog"],
      success,
    );
    expect(tamperedBody.status).toBe(401);

    const signedGet = signedRequest(
      randomBytes(16).toString("base64url"),
      timestamp,
    );
    const changedMethod = await withClientAuthentication(
      new Request(signedGet.url, { method: "POST", headers: signedGet.headers }),
      ["read:catalog"],
      success,
    );
    expect(changedMethod.status).toBe(401);

    const changedTarget = await withClientAuthentication(
      new Request("https://backend.test/api/v1/catalog?limit=2", {
        headers: signedGet.headers,
      }),
      ["read:catalog"],
      success,
    );
    expect(changedTarget.status).toBe(401);

    const changedPath = await withClientAuthentication(
      new Request("https://backend.test/api/v1/other?limit=1", {
        headers: signedGet.headers,
      }),
      ["read:catalog"],
      success,
    );
    expect(changedPath.status).toBe(401);
  });

  it("rejects a revoked signing key and invalid signatures", async () => {
    authState.isSigningKeyRevoked.mockResolvedValueOnce(true);
    const now = Math.floor(Date.now() / 1_000);
    const revoked = await withClientAuthentication(
      signedRequest(randomBytes(16).toString("base64url"), now),
      ["read:catalog"],
      success,
    );
    expect(revoked.status).toBe(401);

    const invalid = signedRequest(randomBytes(16).toString("base64url"), now);
    const headers = new Headers(invalid.headers);
    headers.set("X-Request-Signature", "A".repeat(86));
    const badSignature = await withClientAuthentication(
      new Request(invalid, { headers }),
      ["read:catalog"],
      success,
    );
    expect(badSignature.status).toBe(401);
  });

  it("fails closed when the rate-limit service is unavailable and returns headers on 429", async () => {
    authState.enforceClientAndIpRateLimits.mockRejectedValueOnce(
      new ApiFailure(503, "SERVICE_UNAVAILABLE", "Rate limiting is unavailable."),
    );
    const unavailable = await withClientAuthentication(
      request("https://backend.test/api/v1/catalog"),
      ["read:catalog"],
      success,
    );
    expect(unavailable.status).toBe(503);

    authState.enforceClientAndIpRateLimits.mockRejectedValueOnce(
      new ApiFailure(429, "RATE_LIMITED", "Too many requests.", {
        "Retry-After": "15",
        "RateLimit-Limit": "120",
        "RateLimit-Remaining": "0",
        "RateLimit-Reset": "1770000000",
      }),
    );
    const limited = await withClientAuthentication(
      request("https://backend.test/api/v1/catalog"),
      ["read:catalog"],
      success,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("15");
    expect(limited.headers.get("RateLimit-Limit")).toBe("120");
  });

  it("returns a contract error when bounded telemetry persistence is unavailable", async () => {
    authState.recordApiTelemetry.mockRejectedValueOnce(
      new ApiFailure(503, "SERVICE_UNAVAILABLE", "Request telemetry is unavailable."),
    );

    const response = await withClientAuthentication(
      request("https://backend.test/api/v1/catalog"),
      ["read:catalog"],
      success,
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "SERVICE_UNAVAILABLE",
        message: "Request telemetry is unavailable.",
      },
    });
  });
});

describe("CORS and bearer authorization", () => {
  it("allows only configured origins, methods, and headers for preflight", async () => {
    const allowed = await handleCorsPreflight(new Request(
      "https://backend.test/api/v1/catalog",
      {
        method: "OPTIONS",
        headers: {
          Origin: "app://notebooks",
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "X-Client-ID, X-Request-Signature",
        },
      },
    ), ["GET"]);
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe("app://notebooks");

    const blocked = await handleCorsPreflight(new Request(
      "https://backend.test/api/v1/catalog",
      {
        method: "OPTIONS",
        headers: {
          Origin: "https://attacker.test",
          "Access-Control-Request-Method": "GET",
        },
      },
    ), ["GET"]);
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("derives user identity from a verified bearer token and enforces admin membership", async () => {
    const userClient: ApiClientRecord = { ...serverClient, scopes: ["user:data"] };
    const adminClient: ApiClientRecord = { ...serverClient, scopes: ["admin:*"] };
    const userRequest = request("https://backend.test/api/v1/me", userClient.id, {
      Authorization: "Bearer synthetic.jwt.token",
    });
    await expect(requireUserBearer(userRequest, userClient)).resolves.toEqual({ id: USER_ID });

    const adminRequest = request("https://backend.test/api/v1/admin", adminClient.id, {
      Authorization: "Bearer synthetic.jwt.token",
    });
    await expect(requireAdminBearer(adminRequest, adminClient)).resolves.toEqual({ id: USER_ID });

    authState.hasAdminMembership.mockResolvedValue(false);
    await expect(requireAdminBearer(adminRequest, adminClient))
      .rejects.toMatchObject({ status: 403 });
    expect(authState.recordAuthFailure).toHaveBeenCalled();
  });

  it("fails closed when Supabase admin membership cannot be checked", async () => {
    const adminClient: ApiClientRecord = { ...serverClient, scopes: ["admin:*"] };
    const adminRequest = request("https://backend.test/api/v1/admin", adminClient.id, {
      Authorization: "Bearer synthetic.jwt.token",
    });
    authState.hasAdminMembership.mockRejectedValueOnce(
      new ApiFailure(503, "SERVICE_UNAVAILABLE", "Administrator access is unavailable."),
    );

    await expect(requireAdminBearer(adminRequest, adminClient))
      .rejects.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });
  });
});
