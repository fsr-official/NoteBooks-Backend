import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  getRepositoryByFullName: vi.fn(),
  getRepositorySecretCandidates: vi.fn(),
  applyRepositoryUpdate: vi.fn(),
}));

vi.mock("@/lib/api-v2/publication-store", () => ({
  getRepositoryByFullName: state.getRepositoryByFullName,
  getRepositorySecretCandidates: state.getRepositorySecretCandidates,
  applyRepositoryUpdate: state.applyRepositoryUpdate,
}));

import { POST } from "@/app/api/v1/repo-update/route";
import { computeCallbackSignature } from "@/lib/api-v2/contracts";

const MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
const CURRENT_SECRET = "current-shared-secret";
const PREVIOUS_SECRET = "previous-shared-secret";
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

function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: "content",
    repository: "fsr-science/NCERT-Science",
    branch: "main",
    commitSha: COMMIT_SHA,
    source: "push",
    runId: "100",
    runAttempt: 1,
    ...overrides,
  };
}

function callbackRequest(
  body: string,
  options: {
    secret?: string;
    signature?: string | null;
    headers?: Record<string, string>;
  } = {},
): Request {
  const raw = new TextEncoder().encode(body);
  const headers: Record<string, string> = { ...options.headers };
  const signature = options.signature === undefined
    ? computeCallbackSignature(options.secret ?? CURRENT_SECRET, raw)
    : options.signature;
  if (signature !== null) headers["X-NoteBooks-Signature"] = signature;

  return new Request("https://backend.test/api/v1/repo-update", {
    method: "POST",
    headers,
    body,
  });
}

async function errorCode(response: Response): Promise<string> {
  const payload = await response.json() as { error: { code: string; requestId: string } };
  return payload.error.code;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("WEBHOOK_MAX_BODY_BYTES", "4096");
  vi.stubEnv("WEBHOOK_SECRET_MASTER_KEY", MASTER_KEY);
  vi.stubEnv("WEBHOOK_SECRET_KEY_VERSION", "1");

  state.getRepositoryByFullName.mockResolvedValue(REPOSITORY);
  state.getRepositorySecretCandidates.mockResolvedValue({
    secrets: [CURRENT_SECRET, PREVIOUS_SECRET],
    otherKeyVersionCount: 0,
  });
  state.applyRepositoryUpdate.mockResolvedValue("updated");
});

describe("signed callback delivery", () => {
  it("applies a signed delivery and returns the outcome the database decided", async () => {
    const body = JSON.stringify(envelope());

    const response = await POST(callbackRequest(body));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: "updated" });
    expect(state.applyRepositoryUpdate).toHaveBeenCalledTimes(1);
    expect(state.applyRepositoryUpdate).toHaveBeenCalledWith({
      repositoryId: REPOSITORY.id,
      branch: "main",
      commitSha: COMMIT_SHA,
      runId: "100",
      runAttempt: 1,
      source: "push",
      deliveryKey: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it("keys the delivery by the digest of the exact raw body", async () => {
    const body = JSON.stringify(envelope());
    const { createHash } = await import("node:crypto");

    await POST(callbackRequest(body));

    const parameters = state.applyRepositoryUpdate.mock.calls[0][0];
    expect(parameters.deliveryKey).toBe(createHash("sha256").update(body, "utf8").digest("hex"));
  });

  it.each(["duplicate", "stale", "ignored"])("answers %s with its stable outcome code", async (outcome) => {
    state.applyRepositoryUpdate.mockResolvedValue(outcome);

    const response = await POST(callbackRequest(JSON.stringify(envelope())));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome });
  });

  it("accepts a delivery signed with the previous secret", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope()), {
      secret: PREVIOUS_SECRET,
    }));

    expect(response.status).toBe(200);
  });

  it("accepts a delivery without a registered client identifier", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope())));

    expect(response.status).toBe(200);
  });

  it("never caches the outcome", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope())));

    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("callback authentication", () => {
  it("answers an unknown repository exactly like a bad signature", async () => {
    state.getRepositoryByFullName.mockResolvedValue(null);

    const response = await POST(callbackRequest(JSON.stringify(envelope())));

    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("UNAUTHENTICATED");
    expect(state.applyRepositoryUpdate).not.toHaveBeenCalled();
  });

  it("rejects a delivery without a signature", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope()), { signature: null }));

    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("UNAUTHENTICATED");
  });

  it("rejects a delivery signed with the wrong secret", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope()), {
      secret: "not-the-registered-secret",
    }));

    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("UNAUTHENTICATED");
  });

  it("rejects a signature that does not cover the delivered body", async () => {
    const body = JSON.stringify(envelope());
    const signature = computeCallbackSignature(CURRENT_SECRET, new TextEncoder().encode("other"));

    const response = await POST(callbackRequest(body, { signature }));

    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("UNAUTHENTICATED");
  });

  it("rejects a malformed signature header", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope()), { signature: "sha256=xyz" }));

    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("UNAUTHENTICATED");
  });

  it("reports a secret stored under another key version as a configuration failure", async () => {
    state.getRepositorySecretCandidates.mockResolvedValue({ secrets: [], otherKeyVersionCount: 1 });

    const response = await POST(callbackRequest(JSON.stringify(envelope())));

    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe("SERVICE_UNAVAILABLE");
  });

  it("reports an unconfigured deployment as a service failure", async () => {
    vi.stubEnv("WEBHOOK_SECRET_MASTER_KEY", "");

    const response = await POST(callbackRequest(JSON.stringify(envelope())));

    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe("SERVICE_UNAVAILABLE");
  });
});

describe("callback validation", () => {
  it("rejects a body that is not a JSON object", async () => {
    const response = await POST(callbackRequest("not json"));

    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("BAD_REQUEST");
  });

  it("rejects a body without a repository name", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope({ repository: undefined }))));

    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("BAD_REQUEST");
  });

  it("rejects an envelope with an unknown field", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope({ extra: "field" }))));

    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("BAD_REQUEST");
  });

  it("rejects an envelope with the wrong schema version", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope({ schemaVersion: 2 }))));

    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("BAD_REQUEST");
  });

  it("rejects an envelope with an unknown source", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope({ source: "schedule" }))));

    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("BAD_REQUEST");
  });

  it("rejects a delivery for a branch that is not the registered default branch", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope({ branch: "release" }))));

    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("BAD_REQUEST");
    expect(state.applyRepositoryUpdate).not.toHaveBeenCalled();
  });

  it("rejects a commit that is not a full commit identifier", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope({ commitSha: "abc123" }))));

    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("BAD_REQUEST");
  });
});

describe("callback body limit", () => {
  it("rejects an oversized body before it is parsed", async () => {
    vi.stubEnv("WEBHOOK_MAX_BODY_BYTES", "64");

    const response = await POST(callbackRequest("x".repeat(256)));

    expect(response.status).toBe(413);
    expect(await errorCode(response)).toBe("PAYLOAD_TOO_LARGE");
    expect(state.getRepositoryByFullName).not.toHaveBeenCalled();
  });

  it("rejects an oversized declared content length", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope()), {
      headers: { "content-length": "8192" },
    }));

    expect(response.status).toBe(413);
    expect(await errorCode(response)).toBe("PAYLOAD_TOO_LARGE");
  });

  it("rejects an invalid content length", async () => {
    const response = await POST(callbackRequest(JSON.stringify(envelope()), {
      headers: { "content-length": "many" },
    }));

    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("BAD_REQUEST");
  });

  it("fails closed when the body limit is not configured", async () => {
    vi.stubEnv("WEBHOOK_MAX_BODY_BYTES", "");

    const response = await POST(callbackRequest(JSON.stringify(envelope())));

    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe("SERVICE_UNAVAILABLE");
  });
});
