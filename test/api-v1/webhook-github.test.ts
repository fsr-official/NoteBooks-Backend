import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const qstashState = vi.hoisted(() => ({
  enqueueCalls: [] as Array<{ payload: unknown }>,
  messageIdCounter: 0,
}));

const syncState = vi.hoisted(() => ({
  findEnabledRepositories: vi.fn(),
}));

vi.mock("@upstash/qstash", () => ({
  Client: class {
    queue() {
      return {
        enqueueJSON: (opts: { body: unknown; url: string; retries: number; deduplicationId: string }) => {
          qstashState.enqueueCalls.push({ payload: opts });
          qstashState.messageIdCounter += 1;
          return Promise.resolve({ messageId: `msg-${qstashState.messageIdCounter}` });
        },
      };
    }
  },
}));

vi.mock("@/lib/repository-sync", () => ({
  findEnabledRepositories: syncState.findEnabledRepositories,
}));

import { findEnabledRepositories } from "@/lib/repository-sync";
import { POST } from "@/app/api/webhooks/github/route";

const VALID_SECRET = "test-webhook-secret";

function makeSignature(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function webhookRequest(opts: {
  body: string;
  signature?: string | null;
  event?: string | null;
  secret?: string | null;
}): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(opts.body)),
  };
  if (opts.event !== null && opts.event !== undefined) headers["x-github-event"] = opts.event;
  if (opts.signature !== null && opts.signature !== undefined) headers["x-hub-signature-256"] = opts.signature;
  else if (opts.secret != null) headers["x-hub-signature-256"] = makeSignature(opts.body, opts.secret);
  return new Request("https://backend.test/api/webhooks/github", { method: "POST", headers, body: opts.body });
}

function resetEnvironment(): void {
  vi.clearAllMocks();
  syncState.findEnabledRepositories.mockReset();
  qstashState.enqueueCalls.length = 0;
  qstashState.messageIdCounter = 0;
  vi.spyOn(Date, "now").mockReturnValue(1700000000000);
  process.env.GITHUB_WEBHOOK_SECRET = VALID_SECRET;
  process.env.QSTASH_TOKEN = "test-qstash-token";
  process.env.QSTASH_CURRENT_SIGNING_KEY = "current-sk";
  process.env.QSTASH_NEXT_SIGNING_KEY = "next-sk";
  process.env.REPOSITORY_UPDATE_WORKER_URL = "https://backend.test/api/workflows/repository-update";
  process.env.APP_BASE_URL = "https://backend.test";
}

beforeEach(() => {
  resetEnvironment();
});

describe("github webhook enqueuer", () => {
  it("rejects requests without a GitHub signature", async () => {
    const response = await POST(webhookRequest({ body: "{}", signature: null, event: "push", secret: null }));
    expect(response.status).toBe(401);
    const json = await response.json();
    expect(json.error.code).toBe("UNAUTHENTICATED");
  });

  it("rejects an invalid GitHub signature", async () => {
    const response = await POST(webhookRequest({ body: "{}", signature: "sha256=bad", event: "push" }));
    expect(response.status).toBe(401);
    const json = await response.json();
    expect(json.error.code).toBe("UNAUTHENTICATED");
  });

  it("returns 503 when GitHub webhook secret is not configured", async () => {
    delete process.env.GITHUB_WEBHOOK_SECRET;
    const body = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "owner/repo" } });
    const response = await POST(webhookRequest({ body, signature: null, event: "push", secret: null }));
    expect(response.status).toBe(503);
    const json = await response.json();
    expect(json.error.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("returns 503 when QStash token is not configured", async () => {
    delete process.env.QSTASH_TOKEN;
    const body = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "owner/repo" } });
    const signature = makeSignature(body, VALID_SECRET);
    const response = await POST(webhookRequest({ body, signature, event: "push" }));
    expect(response.status).toBe(503);
    const json = await response.json();
    expect(json.error.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("returns 503 when worker URL is not configured", async () => {
    delete process.env.REPOSITORY_UPDATE_WORKER_URL;
    delete process.env.APP_BASE_URL;
    const body = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "owner/repo" } });
    const signature = makeSignature(body, VALID_SECRET);
    const response = await POST(webhookRequest({ body, signature, event: "push" }));
    expect(response.status).toBe(503);
    const json = await response.json();
    expect(json.error.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("returns 400 for malformed JSON", async () => {
    const body = "not json";
    const signature = makeSignature(body, VALID_SECRET);
    const response = await POST(webhookRequest({ body, signature, event: "push" }));
    expect(response.status).toBe(400);
    const json = await response.json();
    expect(json.error.code).toBe("BAD_REQUEST");
  });

  it("returns 422 for a non-push payload missing repository", async () => {
    const body = JSON.stringify({ ref: "refs/heads/main" });
    const signature = makeSignature(body, VALID_SECRET);
    const response = await POST(webhookRequest({ body, signature, event: "push" }));
    expect(response.status).toBe(422);
    const json = await response.json();
    expect(json.error.code).toBe("VALIDATION_FAILED");
  });

  it("returns 422 for a push to a tag (not a branch)", async () => {
    const body = JSON.stringify({ ref: "refs/tags/v1.0", repository: { full_name: "owner/repo" } });
    const signature = makeSignature(body, VALID_SECRET);
    const response = await POST(webhookRequest({ body, signature, event: "push" }));
    expect(response.status).toBe(422);
    const json = await response.json();
    expect(json.error.code).toBe("VALIDATION_FAILED");
  });

  it("returns 200 for non-push events (e.g. ping)", async () => {
    const body = JSON.stringify({ zen: "Keep it logically awesome." });
    const signature = makeSignature(body, VALID_SECRET);
    const response = await POST(webhookRequest({ body, signature, event: "ping" }));
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.skipped).toBe(true);
    expect(json.reason).toBe("event-not-handled:ping");
  });

  it("returns 200 with no event header", async () => {
    const body = JSON.stringify({});
    const signature = makeSignature(body, VALID_SECRET);
    const response = await POST(webhookRequest({ body, signature, event: null }));
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.skipped).toBe(true);
    expect(json.reason).toBe("event-not-handled:none");
  });

  it("skips when no enabled repository matches and does not enqueue", async () => {
    const body = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "owner/repo" } });
    const signature = makeSignature(body, VALID_SECRET);
    vi.mocked(findEnabledRepositories).mockResolvedValue([]);
    const response = await POST(webhookRequest({ body, signature, event: "push" }));
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.skipped).toBe(true);
    expect(json.reason).toBe("repository-not-enabled");
    expect(qstashState.enqueueCalls).toHaveLength(0);
  });

  it("enqueues one QStash job per enabled target on a push", async () => {
    const body = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "owner/repo" } });
    const signature = makeSignature(body, VALID_SECRET);
    const targets = [
      { id: "r1", owner: "owner", repo: "repo", branch: "main", class_or_stream: "notes", lfs: false, mdx_styled_rendering: false, last_synced_commit_sha: null, last_synced_at: null },
      { id: "r2", owner: "owner", repo: "repo", branch: "main", class_or_stream: "commerce", lfs: false, mdx_styled_rendering: false, last_synced_commit_sha: null, last_synced_at: null },
    ];
    vi.mocked(findEnabledRepositories).mockResolvedValue(targets);
    const response = await POST(webhookRequest({ body, signature, event: "push" }));
    expect(response.status).toBe(202);
    const json = await response.json();
    expect(json.ok).toBe(true);
    expect(json.queued).toBe(2);
    expect(json.total).toBe(2);
    expect(qstashState.enqueueCalls).toHaveLength(2);
    for (const call of qstashState.enqueueCalls) {
      const payload = call.payload as { url: string; body: unknown; retries: number; deduplicationId: string };
      expect(payload.url).toBe("https://backend.test/api/workflows/repository-update");
      expect(payload.body).toEqual({
        repository: "owner/repo",
        branch: "main",
        identity: { source: "push", runId: expect.any(String), runAttempt: 1 },
      });
      expect(payload.retries).toBe(5);
      expect(payload.deduplicationId).toMatch(/^repo-update-[0-9a-f]{64}$/);
    }
  });

  it("produces the same deduplication id for the same repo/branch/runId", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    try {
      const body = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "owner/repo" } });
      const signature = makeSignature(body, VALID_SECRET);
      vi.mocked(findEnabledRepositories).mockResolvedValue([
        { id: "r1", owner: "owner", repo: "repo", branch: "main", class_or_stream: "notes", lfs: false, mdx_styled_rendering: false, last_synced_commit_sha: null, last_synced_at: null },
      ]);
      await POST(webhookRequest({ body, signature, event: "push" }));
      const firstId = (qstashState.enqueueCalls[0].payload as { deduplicationId: string }).deduplicationId;
      qstashState.enqueueCalls.length = 0;
      await POST(webhookRequest({ body, signature, event: "push" }));
      const secondId = (qstashState.enqueueCalls[0].payload as { deduplicationId: string }).deduplicationId;
      expect(secondId).toBe(firstId);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("produces different deduplication ids for different branches", async () => {
    const bodyMain = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "owner/repo" } });
    const bodyDev = JSON.stringify({ ref: "refs/heads/dev", repository: { full_name: "owner/repo" } });
    const sigMain = makeSignature(bodyMain, VALID_SECRET);
    const sigDev = makeSignature(bodyDev, VALID_SECRET);
    vi.mocked(findEnabledRepositories).mockResolvedValue([
      { id: "r1", owner: "owner", repo: "repo", branch: "main", class_or_stream: "notes", lfs: false, mdx_styled_rendering: false, last_synced_commit_sha: null, last_synced_at: null },
    ]);
    await POST(webhookRequest({ body: bodyMain, signature: sigMain, event: "push" }));
    const idMain = (qstashState.enqueueCalls[0].payload as { deduplicationId: string }).deduplicationId;
    qstashState.enqueueCalls.length = 0;
    await POST(webhookRequest({ body: bodyDev, signature: sigDev, event: "push" }));
    const idDev = (qstashState.enqueueCalls[0].payload as { deduplicationId: string }).deduplicationId;
    expect(idDev).not.toBe(idMain);
  });
});
