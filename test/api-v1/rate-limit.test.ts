import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiFailure } from "@/lib/api-v1/errors";
import { enforceClientAndIpRateLimits, enforceUserRateLimit } from "@/lib/auth/rate-limit";
import type { ApiClientRecord } from "@/lib/auth/types";

const rateLimitState = vi.hoisted(() => ({
  limit: vi.fn(),
  configurations: [] as Array<Record<string, unknown>>,
  algorithms: [] as unknown[][],
}));

vi.mock("@upstash/ratelimit", () => ({
  Ratelimit: class {
    constructor(configuration: Record<string, unknown>) {
      rateLimitState.configurations.push(configuration);
    }

    static tokenBucket(...args: unknown[]) {
      rateLimitState.algorithms.push(args);
      return { kind: "token-bucket" };
    }

    limit(identifier: string) {
      return rateLimitState.limit(identifier);
    }
  },
}));

vi.mock("@/lib/api-v1/redis", () => ({
  getRedisClient: vi.fn(() => ({ connection: "isolated-test" })),
}));

const client: ApiClientRecord = {
  id: "reader-client",
  name: "Synthetic reader",
  type: "first-party-public",
  scopes: ["read:catalog"],
  rateLimit: { requests: 40, windowSeconds: 30, burst: 8 },
  enabled: true,
};

function allowed() {
  return {
    success: true,
    reason: undefined,
    limit: 40,
    remaining: 39,
    reset: Date.now() + 30_000,
  };
}

beforeEach(() => {
  vi.stubEnv("VERCEL", "1");
  rateLimitState.limit.mockResolvedValue(allowed());
  rateLimitState.configurations.length = 0;
  rateLimitState.algorithms.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("API rate limits", () => {
  it("limits both client and hashed source IP using token buckets", async () => {
    const request = new Request("https://backend.test/api/v1/catalog", {
      headers: {
        "X-Vercel-Forwarded-For": "203.0.113.9",
        "X-Forwarded-For": "198.51.100.4, 192.0.2.1",
      },
    });

    await expect(enforceClientAndIpRateLimits(request, client)).resolves.toBeUndefined();

    expect(rateLimitState.limit).toHaveBeenNthCalledWith(1, client.id);
    expect(rateLimitState.limit).toHaveBeenNthCalledWith(
      2,
      createHash("sha256").update("203.0.113.9").digest("hex"),
    );
    expect(rateLimitState.configurations).toHaveLength(2);
    expect(rateLimitState.configurations.map(({ prefix }) => prefix)).toEqual([
      "notebooks:backend:api:v1:rate:client",
      "notebooks:backend:api:v1:rate:ip",
    ]);
    expect(rateLimitState.algorithms).toEqual([
      [40, "30s", 8],
      [300, "60s", 60],
    ]);
  });

  it("uses a shared fallback bucket when the provider IP header is invalid", async () => {
    const request = new Request("https://backend.test/api/v1/catalog", {
      headers: {
        "X-Vercel-Forwarded-For": "203.0.113.9, 192.0.2.1",
        "X-Forwarded-For": "198.51.100.4",
      },
    });

    await enforceClientAndIpRateLimits(request, client);

    expect(rateLimitState.limit).toHaveBeenNthCalledWith(
      2,
      createHash("sha256").update("unknown").digest("hex"),
    );
  });

  it("ignores caller-controlled forwarding headers outside the trusted Vercel ingress", async () => {
    vi.stubEnv("VERCEL", "");
    const request = new Request("https://backend.test/api/v1/catalog", {
      headers: {
        "X-Vercel-Forwarded-For": "203.0.113.9",
        "X-Forwarded-For": "198.51.100.4",
      },
    });

    await enforceClientAndIpRateLimits(request, client);

    expect(rateLimitState.limit).toHaveBeenNthCalledWith(
      2,
      createHash("sha256").update("unknown").digest("hex"),
    );
  });

  it("limits authenticated subjects separately", async () => {
    await expect(enforceUserRateLimit("user-123")).resolves.toBeUndefined();

    expect(rateLimitState.limit).toHaveBeenCalledWith("user-123");
    expect(rateLimitState.configurations[0]?.prefix)
      .toBe("notebooks:backend:api:v1:rate:user");
    expect(rateLimitState.algorithms[0]).toEqual([120, "60s", 30]);
  });

  it("fails closed when the limiter reports a timeout", async () => {
    rateLimitState.limit.mockResolvedValueOnce({
      success: true,
      reason: "timeout",
      limit: 0,
      remaining: 0,
      reset: 0,
    });

    await expect(enforceUserRateLimit("user-123")).rejects.toMatchObject({
      status: 503,
      code: "SERVICE_UNAVAILABLE",
    });
  });

  it("returns retry metadata for a rate-limit denial", async () => {
    rateLimitState.limit.mockResolvedValueOnce({
      success: false,
      limit: 40,
      remaining: 0,
      reset: Date.now() + 15_000,
    });

    let failure: unknown;
    try {
      await enforceUserRateLimit("user-123");
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ApiFailure);
    expect(failure).toMatchObject({ status: 429, code: "RATE_LIMITED" });
    expect(new Headers((failure as ApiFailure).headers).get("Retry-After")).toBe("15");
  });

  it("converts limiter transport failures into service-unavailable errors", async () => {
    rateLimitState.limit.mockRejectedValueOnce(new Error("synthetic transport failure"));

    await expect(enforceUserRateLimit("user-123")).rejects.toMatchObject({
      status: 503,
      code: "SERVICE_UNAVAILABLE",
    });
  });
});
