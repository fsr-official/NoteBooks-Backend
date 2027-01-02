import { createHmac } from "node:crypto";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { POST as postWebhook, OPTIONS as optionsWebhook } from "@/app/api/webhooks/github/route";

const state = vi.hoisted(() => ({
  secretState: null as null | { id: string; webhook_secret: string; last_synced_commit_sha: string | null },
  failLookup: false,
}));

vi.mock("@/lib/api-v1/admin-repositories", () => ({
  findWebhookSecretState: async () => {
    if (state.failLookup) {
      const { ApiFailure } = await import("@/lib/api-v1/errors");
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
    }
    return state.secretState;
  },
}));

const SECRET = "whsec_test_secret_0123456789abcdef";
const HEAD_SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);

function pushPayload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    repository: { full_name: "fsr-official/NoteBooks-Backend" },
    ref: "refs/heads/main",
    after: HEAD_SHA,
    ...overrides,
  });
}

function signedHeaders(body: string, secret = SECRET): Headers {
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return new Headers({
    "content-type": "application/json",
    "x-github-event": "push",
    "x-hub-signature-256": `sha256=${signature}`,
  });
}

function webhookRequest(body: string, headers: Headers): Request {
  return new Request("https://notebooks-backend.vercel.app/api/webhooks/github", {
    method: "POST",
    headers,
    body,
  });
}

beforeEach(() => {
  state.secretState = null;
  state.failLookup = false;
});

describe("POST /api/webhooks/github", () => {
  it("acknowledges non-push events without touching the registry", async () => {
    const body = "not even json";
    const headers = new Headers({ "x-github-event": "ping" });
    const response = await postWebhook(webhookRequest(body, headers));
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.skipped).toBe(true);
    expect(json.reason).toBe("event-not-handled:ping");
  });

  it("rejects a malformed JSON body with 400", async () => {
    const body = "{not json";
    const headers = new Headers({ "x-github-event": "push" });
    const response = await postWebhook(webhookRequest(body, headers));
    expect(response.status).toBe(400);
    const json = await response.json();
    expect(json.error.code).toBe("BAD_REQUEST");
  });

  it("rejects a push payload missing the expected shape with 422", async () => {
    const body = JSON.stringify({ repository: { full_name: "missing-slash" }, ref: "refs/heads/main" });
    const response = await postWebhook(webhookRequest(body, new Headers({ "x-github-event": "push" })));
    expect(response.status).toBe(422);
    const json = await response.json();
    expect(json.error.code).toBe("VALIDATION_FAILED");
  });

  it("rejects a push payload whose ref is not a branch with 422", async () => {
    const body = pushPayload({ ref: "refs/tags/v1.0.0" });
    const response = await postWebhook(webhookRequest(body, new Headers({ "x-github-event": "push" })));
    expect(response.status).toBe(422);
    const json = await response.json();
    expect(json.error.code).toBe("VALIDATION_FAILED");
  });

  it("silently skips repositories that are not registered or disabled", async () => {
    const body = pushPayload();
    const response = await postWebhook(webhookRequest(body, signedHeaders(body)));
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.skipped).toBe(true);
    expect(json.reason).toBe("repository-not-enabled");
  });

  it("returns 503 when the registry lookup fails", async () => {
    state.failLookup = true;
    const body = pushPayload();
    const response = await postWebhook(webhookRequest(body, signedHeaders(body)));
    expect(response.status).toBe(503);
    const json = await response.json();
    expect(json.error.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("rejects a missing signature with 401", async () => {
    state.secretState = { id: "id-1", webhook_secret: SECRET, last_synced_commit_sha: null };
    const body = pushPayload();
    const headers = new Headers({ "x-github-event": "push", "content-type": "application/json" });
    const response = await postWebhook(webhookRequest(body, headers));
    expect(response.status).toBe(401);
    const json = await response.json();
    expect(json.error.code).toBe("UNAUTHENTICATED");
  });

  it("rejects an incorrect signature with 401", async () => {
    state.secretState = { id: "id-1", webhook_secret: SECRET, last_synced_commit_sha: null };
    const body = pushPayload();
    const response = await postWebhook(webhookRequest(body, signedHeaders(body, "whsec_wrong")));
    expect(response.status).toBe(401);
    const json = await response.json();
    expect(json.error.code).toBe("UNAUTHENTICATED");
  });

  it("acknowledges a valid push for an unsynced repository as unchanged", async () => {
    state.secretState = { id: "id-1", webhook_secret: SECRET, last_synced_commit_sha: null };
    const body = pushPayload();
    const response = await postWebhook(webhookRequest(body, signedHeaders(body)));
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.changed).toBe(false);
    expect(json.commit_sha).toBe(HEAD_SHA);
    expect(json.reason).toBe("commit-sha-unchanged");
  });

  it("reports a changed head commit with 202", async () => {
    state.secretState = { id: "id-1", webhook_secret: SECRET, last_synced_commit_sha: OLD_SHA };
    const body = pushPayload();
    const response = await postWebhook(webhookRequest(body, signedHeaders(body)));
    expect(response.status).toBe(202);
    const json = await response.json();
    expect(json.changed).toBe(true);
    expect(json.last_synced_commit_sha).toBe(OLD_SHA);
    expect(json.reason).toBe("commit-sha-changed");
  });

  it("reports an unchanged head commit with 200", async () => {
    state.secretState = { id: "id-1", webhook_secret: SECRET, last_synced_commit_sha: HEAD_SHA };
    const body = pushPayload();
    const response = await postWebhook(webhookRequest(body, signedHeaders(body)));
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.changed).toBe(false);
    expect(json.reason).toBe("commit-sha-unchanged");
  });
});

describe("OPTIONS /api/webhooks/github", () => {
  it("answers CORS preflight with 204", async () => {
    expect(optionsWebhook().status).toBe(204);
  });
});
