import { beforeEach, describe, expect, it, vi } from "vitest";

const redisState = vi.hoisted(() => ({
  values: new Map<string, string>(),
  evalCalls: [] as Array<{ script: string; keys: string[]; args: unknown[] }>,
}));

const syncState = vi.hoisted(() => ({
  syncImpl: vi.fn(),
}));

const rebuildState = vi.hoisted(() => ({
  rebuildImpl: vi.fn(),
}));

vi.mock("@/lib/api-v1/redis", () => ({
  getRedisClient: () => ({
    async get(key: string): Promise<string | null> {
      return redisState.values.get(key) ?? null;
    },
    async set(
      key: string,
      value: string,
      opts?: { nx?: boolean; ex?: number },
    ): Promise<string | null> {
      if (opts?.nx) {
        if (redisState.values.has(key)) return null;
        redisState.values.set(key, value);
        return "OK";
      }
      redisState.values.set(key, value);
      return "OK";
    },
    async eval(
      script: string,
      keys: string[],
      args: unknown[],
    ): Promise<unknown> {
      redisState.evalCalls.push({ script, keys, args });
      const [key] = keys;
      const [token] = args;
      if (redisState.values.get(key) === token) {
        redisState.values.delete(key);
        return 1;
      }
      return 0;
    },
    async del(key: string): Promise<number> {
      redisState.values.delete(key);
      return 1;
    },
  }),
}));

vi.mock("@upstash/qstash", () => ({
  Receiver: class {
    async verify({ signature }: { signature: string }): Promise<void> {
      if (signature !== "valid-signature") throw new Error("invalid QStash signature");
      return;
    }
  },
}));

vi.mock("@/lib/repository-sync", () => ({
  findEnabledRepositories: vi.fn(),
  syncRepositoryCommits: vi.fn(async (target: unknown) => syncState.syncImpl(target)),
}));

vi.mock("@/lib/manifest-rebuild", () => ({
  rebuildManifests: vi.fn(async () => rebuildState.rebuildImpl()),
}));

import { findEnabledRepositories, syncRepositoryCommits } from "@/lib/repository-sync";
import { rebuildManifests } from "@/lib/manifest-rebuild";
import { POST } from "@/app/api/workflows/repository-update/route";

const VALID_SIGNATURE = "valid-signature";

const job = {
  repository: "owner/repo",
  branch: "main",
  identity: { source: "admin" as const, requestId: "00000000-0000-0000-0000-000000000001" },
  requestedBy: "operator",
};

const enabledTarget = {
  id: "r1",
  owner: "owner",
  repo: "repo",
  branch: "main",
  class_or_stream: "notes",
  lfs: false,
  mdx_styled_rendering: false,
  last_synced_commit_sha: null,
  last_synced_at: null,
};

function signatureRequest(opts: {
  body: string;
  signature?: string | null;
  messageId?: string | null;
}): Request {
  return new Request("https://backend.test/api/workflows/repository-update", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(opts.body)),
      ...(opts.signature !== null ? { "upstash-signature": opts.signature ?? VALID_SIGNATURE } : {}),
      ...(opts.messageId !== null ? { "upstash-message-id": opts.messageId } : {}),
    },
    body: opts.body,
  });
}

function resetEnvironment(): void {
  redisState.values.clear();
  redisState.evalCalls.length = 0;
  vi.clearAllMocks();
  vi.mocked(findEnabledRepositories).mockReset();
  syncState.syncImpl.mockReset();
  syncState.syncImpl.mockResolvedValue({ synced: true, commitsSynced: 1 });
  rebuildState.rebuildImpl.mockReset();
  rebuildState.rebuildImpl.mockResolvedValue({
    ok: true,
    groups: { commerce: "rebuilt" },
    repositoriesIndex: "rebuilt",
    errors: [],
  });
  process.env.QSTASH_CURRENT_SIGNING_KEY = "current-sk";
  process.env.QSTASH_NEXT_SIGNING_KEY = "next-sk";
  process.env.REPOSITORY_UPDATE_WORKER_URL =
    "https://backend.test/api/workflows/repository-update";
  process.env.APP_BASE_URL = "https://backend.test";
}

beforeEach(() => {
  resetEnvironment();
});

describe("repository update worker", () => {
  it("rejects requests without a QStash signature", async () => {
    const response = await POST(signatureRequest({ body: JSON.stringify(job), signature: null }));
    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const json = await response.json();
    expect(json.error.code).toBe("UNAUTHENTICATED");
  });

  it("rejects an invalid QStash signature", async () => {
    const response = await POST(
      signatureRequest({ body: JSON.stringify(job), signature: "bad-signature" }),
    );
    expect(response.status).toBe(401);
    const json = await response.json();
    expect(json.error.code).toBe("UNAUTHENTICATED");
  });

  it("returns 503 when QStash signing keys are not configured", async () => {
    delete process.env.QSTASH_CURRENT_SIGNING_KEY;
    const response = await POST(signatureRequest({ body: JSON.stringify(job) }));
    expect(response.status).toBe(503);
    const json = await response.json();
    expect(json.error.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("returns 400 for malformed JSON", async () => {
    const response = await POST(signatureRequest({ body: "not json" }));
    expect(response.status).toBe(400);
    const json = await response.json();
    expect(json.error.code).toBe("BAD_REQUEST");
  });

  it("returns 422 for an invalid job body", async () => {
    const response = await POST(
      signatureRequest({ body: JSON.stringify({ ...job, repository: "not-a-repo" }) }),
    );
    expect(response.status).toBe(422);
    const json = await response.json();
    expect(json.error.code).toBe("VALIDATION_FAILED");
  });

  it("skips when no enabled repository matches and does not sync", async () => {
    vi.mocked(findEnabledRepositories).mockResolvedValue([]);
    const sync = vi.mocked(syncRepositoryCommits);
    const response = await POST(signatureRequest({ body: JSON.stringify(job) }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      skipped: true,
      reason: "repository-not-enabled",
    });
    expect(sync).not.toHaveBeenCalled();
  });

  it("returns 429 when all 5 sync slots are exhausted", async () => {
    vi.mocked(findEnabledRepositories).mockResolvedValue([enabledTarget]);
    for (let i = 0; i < 5; i += 1) {
      redisState.values.set(`notebooks:repo-sync:slot:${i}`, "held");
    }
    const sync = vi.mocked(syncRepositoryCommits);
    const response = await POST(signatureRequest({ body: JSON.stringify(job) }));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("30");
    const json = await response.json();
    expect(json.error.code).toBe("RATE_LIMITED");
    expect(sync).not.toHaveBeenCalled();
  });

  it("happy path: syncs one repository and writes the dedup marker", async () => {
    vi.mocked(findEnabledRepositories).mockResolvedValue([enabledTarget]);
    syncState.syncImpl.mockResolvedValue({ synced: true, commitsSynced: 3 });
    const sync = vi.mocked(syncRepositoryCommits);
    const response = await POST(
      signatureRequest({ body: JSON.stringify(job), messageId: "msg-test-1" }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, repositories: 1, synced: 3, failed: 0, manifest: "rebuilt" });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(redisState.values.get("notebooks:repo-sync:msg:msg-test-1")).toBe("1");
    expect(redisState.evalCalls.length).toBe(1);
    expect(
      Array.from(redisState.values.keys()).some((key) =>
        key.startsWith("notebooks:repo-sync:slot:"),
      ),
    ).toBe(false);
  });

  it("returns 502 when every sync target fails and does not write dedup", async () => {
    vi.mocked(findEnabledRepositories).mockResolvedValue([enabledTarget]);
    syncState.syncImpl.mockRejectedValue(new Error("boom"));
    const sync = vi.mocked(syncRepositoryCommits);
    const response = await POST(
      signatureRequest({ body: JSON.stringify(job), messageId: "msg-test-2" }),
    );
    expect(response.status).toBe(502);
    const json = await response.json();
    expect(json.error.code).toBe("SERVICE_UNAVAILABLE");
    expect(redisState.values.has("notebooks:repo-sync:msg:msg-test-2")).toBe(false);
  });

  it("releases the acquired slot on success via compare-and-delete", async () => {
    vi.mocked(findEnabledRepositories).mockResolvedValue([enabledTarget]);
    syncState.syncImpl.mockResolvedValue({ synced: true, commitsSynced: 0 });
    const response = await POST(signatureRequest({ body: JSON.stringify(job) }));
    expect(response.status).toBe(200);
    expect(
      Array.from(redisState.values.keys()).some((key) =>
        key.startsWith("notebooks:repo-sync:slot:"),
      ),
    ).toBe(false);
    expect(redisState.evalCalls.length).toBe(1);
  });

  it("returns 200 with failed: 1 when one of two targets fails and writes dedup", async () => {
    const target2 = { ...enabledTarget, id: "r2" };
    vi.mocked(findEnabledRepositories).mockResolvedValue([enabledTarget, target2]);
    syncState.syncImpl
      .mockResolvedValueOnce({ synced: true, commitsSynced: 1 })
      .mockRejectedValueOnce(new Error("boom"));
    const response = await POST(
      signatureRequest({ body: JSON.stringify(job), messageId: "msg-test-3" }),
    );
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json).toEqual({ ok: true, repositories: 2, synced: 1, failed: 1, manifest: "rebuilt" });
    expect(redisState.values.get("notebooks:repo-sync:msg:msg-test-3")).toBe("1");
  });

  it("returns deduplicated when a message id was already processed", async () => {
    redisState.values.set("notebooks:repo-sync:msg:msg-test-4", "1");
    vi.mocked(findEnabledRepositories).mockResolvedValue([enabledTarget]);
    const sync = vi.mocked(syncRepositoryCommits);
    const response = await POST(
      signatureRequest({ body: JSON.stringify(job), messageId: "msg-test-4" }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, deduplicated: true });
    expect(sync).not.toHaveBeenCalled();
  });

  it("rebuilds the public manifests after a sync and reports rebuilt", async () => {
    vi.mocked(findEnabledRepositories).mockResolvedValue([enabledTarget]);
    const sync = vi.mocked(syncRepositoryCommits);
    const rebuild = vi.mocked(rebuildManifests);
    const response = await POST(signatureRequest({ body: JSON.stringify(job) }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      repositories: 1,
      synced: 1,
      failed: 0,
      manifest: "rebuilt",
    });
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  it("skips the manifest rebuild when no new commits were synced", async () => {
    vi.mocked(findEnabledRepositories).mockResolvedValue([enabledTarget]);
    syncState.syncImpl.mockResolvedValue({ synced: false, commitsSynced: 0 });
    const rebuild = vi.mocked(rebuildManifests);
    const response = await POST(signatureRequest({ body: JSON.stringify(job) }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      repositories: 1,
      synced: 0,
      failed: 0,
      manifest: "skipped",
    });
    expect(rebuild).not.toHaveBeenCalled();
  });

  it("returns 502 when the manifest rebuild throws and does not write dedup", async () => {
    vi.mocked(findEnabledRepositories).mockResolvedValue([enabledTarget]);
    syncState.syncImpl.mockResolvedValue({ synced: true, commitsSynced: 2 });
    vi.mocked(rebuildManifests).mockRejectedValue(new Error("raw.githubusercontent not reachable"));
    const sync = vi.mocked(syncRepositoryCommits);
    const rebuild = vi.mocked(rebuildManifests);
    const response = await POST(
      signatureRequest({ body: JSON.stringify(job), messageId: "msg-test-5" }),
    );
    expect(response.status).toBe(502);
    const json = await response.json();
    expect(json.error.code).toBe("SERVICE_UNAVAILABLE");
    expect(sync).toHaveBeenCalledTimes(1);
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(redisState.values.get("notebooks:repo-sync:msg:msg-test-5")).toBeUndefined();
  });

  it("returns 502 when the manifest rebuild reports failure and does not write dedup", async () => {
    vi.mocked(findEnabledRepositories).mockResolvedValue([enabledTarget]);
    syncState.syncImpl.mockResolvedValue({ synced: true, commitsSynced: 2 });
    vi.mocked(rebuildManifests).mockResolvedValue({
      ok: false,
      groups: { science: "failed" },
      repositoriesIndex: "rebuilt",
      errors: ["manifest group science: No Git blob SHA for owner/repo@main/README.md"],
    });
    const response = await POST(
      signatureRequest({ body: JSON.stringify(job), messageId: "msg-test-6" }),
    );
    expect(response.status).toBe(502);
    const json = await response.json();
    expect(json.error.code).toBe("SERVICE_UNAVAILABLE");
    expect(redisState.values.get("notebooks:repo-sync:msg:msg-test-6")).toBeUndefined();
  });
});
