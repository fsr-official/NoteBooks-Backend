import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  getClient: vi.fn(),
  enforceLimits: vi.fn(),
  verifySignature: vi.fn(),
  auditFailure: vi.fn(),
  getRepositoryBySubjectPath: vi.fn(),
  getRepositoryHead: vi.fn(),
}));

vi.mock("@/lib/auth/registry", () => ({
  getRegisteredClient: state.getClient,
}));

vi.mock("@/lib/auth/rate-limit", () => ({
  enforceClientAndIpRateLimits: state.enforceLimits,
  enforceUserRateLimit: vi.fn(),
}));

vi.mock("@/lib/auth/request-signature", () => ({
  verifyServerRequestSignature: state.verifySignature,
}));

vi.mock("@/lib/auth/audit", () => ({
  recordAuthFailure: state.auditFailure,
  writeAuditEvent: vi.fn(),
}));

vi.mock("@/lib/api-v1/telemetry", () => ({
  recordApiTelemetry: vi.fn(async () => undefined),
}));

vi.mock("@/lib/api-v2/publication-store", () => ({
  getRepositoryBySubjectPath: state.getRepositoryBySubjectPath,
  getRepositoryHead: state.getRepositoryHead,
}));

import { GET } from "@/app/api/v1/server/[...path]/route";
import { pointerCacheControl } from "@/lib/api-v2/pointer";

const COMMIT_SHA = "0123456789abcdef0123456789abcdef01234567";

const REPOSITORY = {
  id: "11111111-1111-4111-8111-111111111111",
  subjectPath: "science",
  repository: "fsr-science/NCERT-Science",
  defaultBranch: "main",
  manifestPath: "build/files.json",
  allowedWorkflowId: "publish-content.yml",
  active: true,
};

const HEAD = {
  commitSha: COMMIT_SHA,
  branch: "main",
  runId: "100",
  runAttempt: 1,
  source: "push",
  updatedAt: "2026-12-08T00:00:00.000Z",
};

/**
 * Build a request whose target is the raw string that was sent.
 *
 * The URL parser would resolve a dot segment and normalise the path before the route handler
 * ever saw it, so the raw target is installed directly on the request.
 */
function pointerRequest(
  target: string,
  clientId: string | null = "site-public",
  extraHeaders: Record<string, string> = {},
): Request {
  const headers: Record<string, string> = { ...extraHeaders };
  if (clientId !== null) headers["x-client-id"] = clientId;
  const request = new Request("https://backend.test/", { headers });
  Object.defineProperty(request, "url", { value: `https://backend.test${target}` });
  return request;
}

async function errorCode(response: Response): Promise<string> {
  const payload = await response.json() as { error: { code: string; requestId: string } };
  return payload.error.code;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.getClient.mockResolvedValue({
    id: "site-public",
    name: "Synthetic public client",
    type: "first-party-public",
    scopes: ["read:catalog", "read:notes"],
    rateLimit: { requests: 120, windowSeconds: 60, burst: 30 },
    enabled: true,
  });
  state.getRepositoryBySubjectPath.mockResolvedValue(REPOSITORY);
  state.getRepositoryHead.mockResolvedValue(HEAD);
});

describe("manifest pointer", () => {
  it("answers a registered subject with the published pointer", async () => {
    const response = await GET(pointerRequest("/api/v1/server/science"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      schemaVersion: 1,
      path: "science",
      repository: "fsr-science/NCERT-Science",
      revision: COMMIT_SHA,
      manifestUrl: `https://raw.githubusercontent.com/fsr-science/NCERT-Science/${COMMIT_SHA}/build/files.json`,
    });
  });

  it("never returns the manifest body or file bytes", async () => {
    const response = await GET(pointerRequest("/api/v1/server/science"));

    const payload = await response.json() as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual([
      "manifestUrl",
      "path",
      "repository",
      "revision",
      "schemaVersion",
    ]);
  });

  it("serves a registered first-party caller from the shared cache", async () => {
    const response = await GET(pointerRequest("/api/v1/server/science"));

    expect(response.headers.get("Cache-Control")).toBe("public, max-age=60, s-maxage=60, must-revalidate");
    expect(response.headers.get("ETag")).toMatch(/^"[a-f0-9]{64}"$/);
  });

  it("answers a matching entity tag with no body", async () => {
    const first = await GET(pointerRequest("/api/v1/server/science"));
    const etag = first.headers.get("ETag");

    const response = await GET(pointerRequest("/api/v1/server/science", "site-public", {
      "if-none-match": etag ?? "",
    }));

    expect(response.status).toBe(304);
    await expect(response.text()).resolves.toBe("");
  });

  it("normalises the requested subject path", async () => {
    const response = await GET(pointerRequest("/api/v1/server/Science"));

    expect(response.status).toBe(200);
    expect(state.getRepositoryBySubjectPath).toHaveBeenCalledWith("science");
  });

  it("answers an unknown subject with not found", async () => {
    state.getRepositoryBySubjectPath.mockResolvedValue(null);

    const response = await GET(pointerRequest("/api/v1/server/unknown"));

    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe("NOT_FOUND");
  });

  it("answers a subject that has not published a head as not ready", async () => {
    state.getRepositoryHead.mockResolvedValue(null);

    const response = await GET(pointerRequest("/api/v1/server/science"));

    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe("REPOSITORY_NOT_READY");
  });

  it("answers an inactive repository as not ready", async () => {
    state.getRepositoryBySubjectPath.mockResolvedValue({ ...REPOSITORY, active: false });

    const response = await GET(pointerRequest("/api/v1/server/science"));

    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe("REPOSITORY_NOT_READY");
  });

  it("refuses to publish a pointer built from an unsafe registry value", async () => {
    state.getRepositoryBySubjectPath.mockResolvedValue({ ...REPOSITORY, manifestPath: "../secrets.json" });

    const response = await GET(pointerRequest("/api/v1/server/science"));

    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe("SERVICE_UNAVAILABLE");
  });

  it("refuses to publish a pointer for an unsafe revision", async () => {
    state.getRepositoryHead.mockResolvedValue({ ...HEAD, commitSha: "not-a-commit" });

    const response = await GET(pointerRequest("/api/v1/server/science"));

    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe("SERVICE_UNAVAILABLE");
  });
});

describe("pointer path safety", () => {
  it.each([
    ["/api/v1/server/science%2Fother", "an encoded separator"],
    ["/api/v1/server/%2e%2e/private", "an encoded dot segment"],
    ["/api/v1/server/science/%2E%2E", "an encoded parent segment"],
    ["/api/v1/server/%zz", "an invalid encoding"],
  ])("rejects %s (%s)", async (target) => {
    const response = await GET(pointerRequest(target));

    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("BAD_REQUEST");
    expect(state.getRepositoryBySubjectPath).not.toHaveBeenCalled();
  });

  it("rejects a request that carries a query", async () => {
    const response = await GET(pointerRequest("/api/v1/server/science?revision=1"));

    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("BAD_REQUEST");
  });

  it("answers a path that names no subject with not found", async () => {
    const response = await GET(pointerRequest("/api/v1/server/science/extra"));

    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe("NOT_FOUND");
  });
});

describe("pointer authentication", () => {
  it("rejects a caller without a registered client identifier", async () => {
    const response = await GET(pointerRequest("/api/v1/server/science", null));

    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("UNAUTHENTICATED");
  });

  it("rejects a caller without the catalog scope", async () => {
    state.getClient.mockResolvedValue({
      id: "site-public",
      name: "Synthetic public client",
      type: "first-party-public",
      scopes: ["read:notes"],
      rateLimit: { requests: 120, windowSeconds: 60, burst: 30 },
      enabled: true,
    });

    const response = await GET(pointerRequest("/api/v1/server/science"));

    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("FORBIDDEN");
  });

  it("rejects a disabled client", async () => {
    state.getClient.mockResolvedValue({
      id: "site-public",
      name: "Synthetic public client",
      type: "first-party-public",
      scopes: ["read:catalog"],
      rateLimit: { requests: 120, windowSeconds: 60, burst: 30 },
      enabled: false,
    });

    const response = await GET(pointerRequest("/api/v1/server/science"));

    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("UNAUTHENTICATED");
  });
});

describe("pointer cache split", () => {
  it("serves a first-party caller from the shared cache", () => {
    expect(pointerCacheControl("first-party")).toBe("public, max-age=60, s-maxage=60, must-revalidate");
  });

  it("keeps an API-key caller private", () => {
    expect(pointerCacheControl("api-key")).toBe("private, no-cache, must-revalidate");
  });
});
