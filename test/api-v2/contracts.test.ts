import { describe, expect, it } from "vitest";
import {
  BODY_LIMIT_BYTES,
  CACHE_CONTROL,
  CACHE_TTL_SECONDS,
  PAGINATION,
  UPSTREAM_LIMIT_BYTES,
} from "@/lib/limits";
import {
  ACCOUNT_ID_PATTERN,
  CLIENT_ID_PATTERN,
  COMMIT_SHA_PATTERN,
  GENERATED_ACCOUNT_ID_PATTERN,
  SESSION_ID_PATTERN,
  SHA256_PATTERN,
} from "@/lib/patterns";
import {
  CALLBACK_MAX_BODY_BYTES_ENV,
  CALLBACK_OUTCOMES,
  CALLBACK_SCHEMA_VERSION,
  POINTER_SCHEMA_VERSION,
  buildPointerResponse,
  computeCallbackSignature,
  parseCallbackEnvelope,
  readCallbackMaxBodyBytes,
  verifyCallbackSignature,
} from "@/lib/api-v2/contracts";

const VALID_ENVELOPE = {
  schemaVersion: 1,
  kind: "content",
  repository: "fsr-science/NCERT-Science",
  branch: "main",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
  source: "push",
  runId: "1234567890",
  runAttempt: 1,
} as const;

describe("central limits", () => {
  it("keeps the request body limits the service already enforces", () => {
    expect(BODY_LIMIT_BYTES).toEqual({
      account: 65_536,
      admin: 16_384,
      aiChat: 65_536,
      chat: 65_536,
      progress: 65_536,
      settings: 16_384,
      signedRequest: 65_536,
    });
  });

  it("keeps the pagination contract", () => {
    expect(PAGINATION).toEqual({ defaultLimit: 50, maxLimit: 100, maxCursorLength: 512 });
  });

  it("keeps the upstream size limits", () => {
    expect(UPSTREAM_LIMIT_BYTES.note).toBe(2 * 1024 * 1024);
    expect(UPSTREAM_LIMIT_BYTES.media).toBe(50 * 1024 * 1024);
    expect(UPSTREAM_LIMIT_BYTES.publicHtml).toBe(8 * 1024 * 1024);
    expect(UPSTREAM_LIMIT_BYTES.aiProviderResponse).toBe(1024 * 1024);
  });

  it("keeps the shared and private cache directives", () => {
    expect(CACHE_CONTROL.publicShared).toBe("public, max-age=60, must-revalidate");
    expect(CACHE_CONTROL.privateNoStore).toBe("private, no-store");
    expect(CACHE_CONTROL.noStore).toBe("no-store");
    expect(CACHE_CONTROL.immutable).toBe("public, max-age=31536000, immutable");
  });

  it("keeps the frozen v2 pointer cache split", () => {
    expect(CACHE_CONTROL.pointerFirstParty).toBe("public, max-age=60, s-maxage=60, must-revalidate");
    expect(CACHE_CONTROL.pointerApiKey).toBe("private, no-cache, must-revalidate");
  });

  it("keeps the cache lifetimes", () => {
    expect(CACHE_TTL_SECONDS.verifiedContent).toBe(86_400);
    expect(CACHE_TTL_SECONDS.chat).toBe(2_592_000);
    expect(CACHE_TTL_SECONDS.requestNonce).toBe(600);
  });
});

describe("central patterns", () => {
  it("accepts and rejects client identifiers", () => {
    expect(CLIENT_ID_PATTERN.test("site-public")).toBe(true);
    expect(CLIENT_ID_PATTERN.test("ab")).toBe(false);
    expect(CLIENT_ID_PATTERN.test("has space")).toBe(false);
  });

  it("accepts and rejects account identifiers", () => {
    expect(ACCOUNT_ID_PATTERN.test("student-one")).toBe(true);
    expect(ACCOUNT_ID_PATTERN.test("Student")).toBe(false);
    expect(GENERATED_ACCOUNT_ID_PATTERN.test("user-abcdef123456")).toBe(true);
    expect(GENERATED_ACCOUNT_ID_PATTERN.test("user-ABCDEF123456")).toBe(false);
  });

  it("accepts and rejects session identifiers", () => {
    expect(SESSION_ID_PATTERN.test("0f9a7c1e-2b3c-4d5e-8f90-a1b2c3d4e5f6")).toBe(true);
    expect(SESSION_ID_PATTERN.test("not-a-session")).toBe(false);
  });

  it("accepts and rejects digests and commit identifiers", () => {
    expect(SHA256_PATTERN.test("a".repeat(64))).toBe(true);
    expect(SHA256_PATTERN.test("A".repeat(64))).toBe(false);
    expect(COMMIT_SHA_PATTERN.test("0".repeat(40))).toBe(true);
    expect(COMMIT_SHA_PATTERN.test("0".repeat(39))).toBe(false);
  });
});

describe("v2 callback contract", () => {
  it("accepts the frozen envelope", () => {
    expect(parseCallbackEnvelope(VALID_ENVELOPE)).toEqual(VALID_ENVELOPE);
  });

  it("rejects unknown fields", () => {
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, extra: true })).toBeNull();
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, manifestPath: "files.json" })).toBeNull();
  });

  it("rejects a wrong schema version or kind", () => {
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, schemaVersion: 2 })).toBeNull();
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, kind: "index" })).toBeNull();
  });

  it("rejects an invalid repository, branch, or commit", () => {
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, repository: "not-a-repository" })).toBeNull();
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, branch: "../main" })).toBeNull();
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, branch: "/main" })).toBeNull();
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, commitSha: "abc" })).toBeNull();
  });

  it("rejects an unknown source", () => {
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, source: "release" })).toBeNull();
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, source: "workflow_dispatch" })).not.toBeNull();
  });

  it("rejects an invalid run identifier or attempt", () => {
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, runId: "12a" })).toBeNull();
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, runAttempt: 0 })).toBeNull();
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, runAttempt: 1.5 })).toBeNull();
    expect(parseCallbackEnvelope({ ...VALID_ENVELOPE, runAttempt: 2 })).not.toBeNull();
  });

  it("rejects non-objects", () => {
    expect(parseCallbackEnvelope(null)).toBeNull();
    expect(parseCallbackEnvelope("content")).toBeNull();
    expect(parseCallbackEnvelope([VALID_ENVELOPE])).toBeNull();
  });

  it("exposes stable outcome codes", () => {
    expect(Object.values(CALLBACK_OUTCOMES)).toEqual(["updated", "duplicate", "stale", "ignored"]);
  });

  it("signs the exact raw body and verifies in constant time", () => {
    const body = new TextEncoder().encode(JSON.stringify(VALID_ENVELOPE));
    const signature = computeCallbackSignature("current-secret", body);

    expect(signature).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(verifyCallbackSignature(signature, "current-secret", body)).toBe(true);
    expect(verifyCallbackSignature(signature, "previous-secret", body)).toBe(false);
    expect(verifyCallbackSignature(signature, "current-secret", new TextEncoder().encode("{}"))).toBe(false);
  });

  it("rejects a malformed signature header", () => {
    const body = new TextEncoder().encode("{}");
    expect(verifyCallbackSignature(null, "secret", body)).toBe(false);
    expect(verifyCallbackSignature("sha1=abc", "secret", body)).toBe(false);
    expect(verifyCallbackSignature("sha256=nothex", "secret", body)).toBe(false);
    expect(verifyCallbackSignature("sha256=", "secret", body)).toBe(false);
  });

  it("requires the callback body limit to be configured", () => {
    expect(readCallbackMaxBodyBytes({ [CALLBACK_MAX_BODY_BYTES_ENV]: "65536" })).toBe(65_536);
    expect(() => readCallbackMaxBodyBytes({})).toThrow();
    expect(() => readCallbackMaxBodyBytes({ [CALLBACK_MAX_BODY_BYTES_ENV]: "0" })).toThrow();
    expect(() => readCallbackMaxBodyBytes({ [CALLBACK_MAX_BODY_BYTES_ENV]: "abc" })).toThrow();
    expect(() => readCallbackMaxBodyBytes({ [CALLBACK_MAX_BODY_BYTES_ENV]: "-1" })).toThrow();
  });
});

describe("v2 pointer contract", () => {
  it("builds the pointer response with the manifest URL", () => {
    expect(buildPointerResponse({
      path: "science",
      repository: "fsr-science/NCERT-Science",
      revision: "0123456789abcdef0123456789abcdef01234567",
      manifestPath: "build/files.json",
    })).toEqual({
      schemaVersion: POINTER_SCHEMA_VERSION,
      path: "science",
      repository: "fsr-science/NCERT-Science",
      revision: "0123456789abcdef0123456789abcdef01234567",
      manifestUrl: "https://raw.githubusercontent.com/fsr-science/NCERT-Science/0123456789abcdef0123456789abcdef01234567/build/files.json",
    });
  });

  it("keeps one schema version for both surfaces", () => {
    expect(CALLBACK_SCHEMA_VERSION).toBe(1);
    expect(POINTER_SCHEMA_VERSION).toBe(1);
  });
});
