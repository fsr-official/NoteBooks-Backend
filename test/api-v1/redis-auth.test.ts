import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addSigningKeyToRevocationDenylist,
  isSigningKeyRevoked,
  reserveRequestNonce,
} from "@/lib/api-v1/redis";

const redisState = vi.hoisted(() => ({
  set: vi.fn(),
  get: vi.fn(),
  constructors: [] as Array<{ url: string; token: string }>,
}));

vi.mock("@upstash/redis", () => ({
  Redis: class {
    constructor(configuration: { url: string; token: string }) {
      redisState.constructors.push(configuration);
    }

    set(...args: unknown[]) {
      return redisState.set(...args);
    }

    get(...args: unknown[]) {
      return redisState.get(...args);
    }
  },
}));

beforeEach(() => {
  vi.stubEnv("KV_REST_API_URL", "https://example.upstash.io");
  vi.stubEnv("KV_REST_API_TOKEN", "synthetic-test-token");
  redisState.set.mockResolvedValue("OK");
  redisState.get.mockResolvedValue(null);
  redisState.constructors.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("Redis-backed request authentication state", () => {
  it("atomically reserves each request nonce for the replay window", async () => {
    await expect(reserveRequestNonce("server-client", "key-1", "nonce_123456789012"))
      .resolves.toBe(true);

    expect(redisState.set).toHaveBeenCalledWith(
      "notebooks:backend:api:v1:auth:nonce:server-client:key-1:nonce_123456789012",
      "1",
      { nx: true, ex: 600 },
    );

    redisState.set.mockResolvedValueOnce(null);
    await expect(reserveRequestNonce("server-client", "key-1", "nonce_123456789012"))
      .resolves.toBe(false);
    await isSigningKeyRevoked("server-client", "key-1");

    expect(redisState.constructors).toEqual([{
      url: "https://example.upstash.io/",
      token: "synthetic-test-token",
    }]);
  });

  it("stores signing-key revocations with a bounded TTL and reads the denylist", async () => {
    await addSigningKeyToRevocationDenylist("server-client", "key-1");

    expect(redisState.set).toHaveBeenCalledWith(
      "notebooks:backend:api:v1:auth:revoked-key:server-client:key-1",
      "1",
      { ex: 60 * 60 * 24 * 90 },
    );

    redisState.get.mockResolvedValueOnce("1");
    await expect(isSigningKeyRevoked("server-client", "key-1")).resolves.toBe(true);
    redisState.get.mockResolvedValueOnce(null);
    await expect(isSigningKeyRevoked("server-client", "key-1")).resolves.toBe(false);
  });

  it("fails closed when replay or revocation state cannot be checked", async () => {
    redisState.set.mockRejectedValueOnce(new Error("synthetic transport failure"));
    await expect(reserveRequestNonce("server-client", "key-1", "nonce_123456789012"))
      .rejects.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });

    redisState.get.mockRejectedValueOnce(new Error("synthetic transport failure"));
    await expect(isSigningKeyRevoked("server-client", "key-1"))
      .rejects.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });
  });
});
