import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GET as getChapterBundleRoute,
  OPTIONS as chapterBundleOptions,
} from "@/app/api/v1/chapter-bundles/[id]/route";
import {
  GET as getDesmosRoute,
  OPTIONS as desmosOptions,
} from "@/app/api/v1/desmos/[kind]/route";

const state = vi.hoisted(() => ({
  cache: new Map<string, unknown>(),
  client: {
    id: "site-public",
    name: "Synthetic public client",
    type: "first-party-public",
    scopes: ["read:notes"],
    rateLimit: { requests: 120, windowSeconds: 60, burst: 30 },
    enabled: true,
  },
  getRegisteredClient: vi.fn(),
  enforceClientAndIpRateLimits: vi.fn(),
  verifyServerRequestSignature: vi.fn(),
  recordAuthFailure: vi.fn(),
  recordApiTelemetry: vi.fn(),
  getMdxRuntimeConfig: vi.fn(),
}));

vi.mock("@upstash/redis", () => ({
  Redis: class {
    async get(key: string): Promise<unknown> {
      return state.cache.get(key) ?? null;
    }

    async set(key: string, value: unknown): Promise<string> {
      state.cache.set(key, value);
      return "OK";
    }

    async ping(): Promise<string> {
      return "PONG";
    }
  },
}));

vi.mock("@/lib/auth/registry", () => ({
  getRegisteredClient: state.getRegisteredClient,
}));
vi.mock("@/lib/auth/rate-limit", () => ({
  enforceClientAndIpRateLimits: state.enforceClientAndIpRateLimits,
  enforceUserRateLimit: vi.fn(),
}));
vi.mock("@/lib/auth/request-signature", () => ({
  verifyServerRequestSignature: state.verifyServerRequestSignature,
}));
vi.mock("@/lib/auth/audit", () => ({
  recordAuthFailure: state.recordAuthFailure,
  writeAuditEvent: vi.fn(),
}));
vi.mock("@/lib/api-v1/telemetry", () => ({
  recordApiTelemetry: state.recordApiTelemetry,
}));
vi.mock("@/lib/api-v1/feature-flags", () => ({
  getMdxRuntimeConfig: state.getMdxRuntimeConfig,
}));

const DEVELOPERS_COMMIT = "6d4eae94a220cd2e5ab19c6ff9291b3810a8eb09";
const DEVELOPERS_BASE = `https://raw.githubusercontent.com/fsr-official/NoteBooks-Developers/${DEVELOPERS_COMMIT}`;
const CHAPTER_ID = "algebra";
const CHAPTER_SOURCE_SHAS = {
  glossary: "a".repeat(64),
  notes: "b".repeat(64),
  cnotes: "c".repeat(64),
};
const manifestEntry = {
  id: CHAPTER_ID,
  title: "Algebra",
  bundle: `${CHAPTER_ID}.json`,
  sourceShas: CHAPTER_SOURCE_SHAS,
};
const manifest = {
  schemaVersion: 3,
  rendererVersion: "renderer-v3",
  chapters: [manifestEntry],
};
const chapterBundle = {
  schemaVersion: 3,
  id: CHAPTER_ID,
  title: "Algebra",
  rendererVersion: "renderer-v3",
  sourceShas: CHAPTER_SOURCE_SHAS,
  outline: [],
  notes: { tree: [] },
  facts: [],
  examples: [],
  glossary: {},
  diagrams: [],
  desmos: [],
};
const CHAPTER_CACHE_KEY = `notebooks:backend:api:v1:chapter-bundles:${DEVELOPERS_COMMIT}:${CHAPTER_ID}`;
const MANIFEST_CACHE_KEY =
  `notebooks:backend:api:v1:chapter-bundles:manifest:${DEVELOPERS_COMMIT}`;
const DESMOS_SECRET = "synthetic-desmos-key-do-not-return";

type FetchHandler = (init?: RequestInit) => Response | Promise<Response>;
let upstream: Map<string, FetchHandler>;
let fetchMock: ReturnType<typeof vi.fn>;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`,
  ).join(",")}}`;
}

function jsonResponse(value: unknown, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json", ...Object.fromEntries(new Headers(headers)) },
  });
}

function setJson(url: string, value: unknown, headers: HeadersInit = {}): void {
  upstream.set(url, () => jsonResponse(value, headers));
}

function setChapterUpstream(
  manifestValue: unknown = manifest,
  bundleValue: unknown = chapterBundle,
): void {
  setJson(`${DEVELOPERS_BASE}/build/manifest.json`, manifestValue);
  setJson(`${DEVELOPERS_BASE}/build/${CHAPTER_ID}.json`, bundleValue);
}

function clientRequest(url: string | URL, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("X-Client-ID", "site-public");
  return new Request(url, { ...init, headers });
}

function chapterRequest(
  id: string,
  request = clientRequest(`https://backend.test/api/v1/chapter-bundles/${id}`),
): Promise<Response> {
  return getChapterBundleRoute(request, { params: Promise.resolve({ id }) });
}

function desmosRequest(
  kind: string,
  request = clientRequest(`https://backend.test/api/v1/desmos/${kind}`),
): Promise<Response> {
  return getDesmosRoute(request, { params: Promise.resolve({ kind }) });
}

function errorCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("error" in body)) return undefined;
  const error = body.error;
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

function chunkedOverflowResponse(limit: number, contentType: string): {
  response: Response;
  wasCancelled: () => boolean;
} {
  const chunkSize = 1024 * 1024;
  let sent = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent > limit) return;
      const size = Math.min(chunkSize, limit + 1 - sent);
      controller.enqueue(new Uint8Array(size));
      sent += size;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, {
      status: 200,
      headers: { "content-type": contentType },
    }),
    wasCancelled: () => cancelled,
  };
}

beforeEach(() => {
  state.cache.clear();
  state.client.scopes = ["read:notes"];
  state.getRegisteredClient.mockImplementation(async (id: string) => (
    id === state.client.id ? state.client : null
  ));
  state.enforceClientAndIpRateLimits.mockResolvedValue(undefined);
  state.verifyServerRequestSignature.mockResolvedValue(undefined);
  state.recordAuthFailure.mockResolvedValue(undefined);
  state.recordApiTelemetry.mockResolvedValue(undefined);
  upstream = new Map();
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const handler = upstream.get(String(input));
    if (!handler) throw new Error("Blocked unmocked upstream request");
    return handler(init);
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("KV_REST_API_URL", "http://localhost:8079");
  vi.stubEnv("KV_REST_API_TOKEN", "test-token-only");
  state.getMdxRuntimeConfig.mockResolvedValue({ mdxCommitSha: DEVELOPERS_COMMIT });
  vi.stubEnv("DESMOS_API_KEY", DESMOS_SECRET);
  vi.stubEnv("CORS_ALLOWED_ORIGINS", "https://reader.test");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Phase F2 reader endpoint authentication and CORS", () => {
  it.each([
    ["chapter bundle", chapterRequest],
    ["Desmos script", desmosRequest],
  ])("requires a registered public client with read:notes for %s", async (_name, call) => {
    const missingIdentity = await call(
      _name === "chapter bundle" ? CHAPTER_ID : "2d",
      new Request(`https://backend.test/api/v1/${_name === "chapter bundle" ? "chapter-bundles/algebra" : "desmos/2d"}`),
    );
    expect(missingIdentity.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();

    state.client.scopes = ["read:catalog"];
    const missingScope = await call(_name === "chapter bundle" ? CHAPTER_ID : "2d", clientRequest(
      `https://backend.test/api/v1/${_name === "chapter bundle" ? "chapter-bundles/algebra" : "desmos/2d"}`,
    ));
    expect(missingScope.status).toBe(403);
    expect(await missingScope.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["chapter bundle", chapterBundleOptions],
    ["Desmos script", desmosOptions],
  ])("answers the %s CORS preflight without upstream access", async (_name, options) => {
    const response = await options(new Request(`https://backend.test/api/v1/${_name}`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://reader.test",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "x-client-id, if-none-match",
      },
    }));
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://reader.test");
    expect(response.headers.get("access-control-allow-methods")).toContain("GET");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("GET /api/v1/chapter-bundles/{id}", () => {
  it("serves only manifest members from the pinned repository and revision", async () => {
    setChapterUpstream();
    const request = clientRequest(
      `https://backend.test/api/v1/chapter-bundles/${CHAPTER_ID}?owner=attacker&repo=other&commit=deadbeef&path=private.json`,
      { headers: { Origin: "https://reader.test" } },
    );
    const response = await chapterRequest(CHAPTER_ID, request);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(response.headers.get("access-control-allow-origin")).toBe("https://reader.test");
    const body = await response.json();
    expect(body).toMatchObject({
      id: CHAPTER_ID,
      sourceRevision: DEVELOPERS_COMMIT,
      manifestEntry,
      bundle: chapterBundle,
    });
    expect(body.manifestSha256).toBe(sha256(new TextEncoder().encode(canonicalJson(manifestEntry))));
    expect(body.bundleSha256).toBe(
      sha256(new TextEncoder().encode(canonicalJson(chapterBundle))),
    );
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      `${DEVELOPERS_BASE}/build/manifest.json`,
      `${DEVELOPERS_BASE}/build/${CHAPTER_ID}.json`,
    ]);
    const firstOptions = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(firstOptions.redirect).toBe("error");
    expect(firstOptions.signal).toBeInstanceOf(AbortSignal);
  });

  it("uses response ETag for conditional GET and caches verified pinned data", async () => {
    setChapterUpstream();
    const first = await chapterRequest(CHAPTER_ID);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    const second = await chapterRequest(CHAPTER_ID, clientRequest(
      `https://backend.test/api/v1/chapter-bundles/${CHAPTER_ID}`,
      { headers: { "If-None-Match": etag ?? "" } },
    ));
    expect(second.status).toBe(304);
    expect(second.headers.get("etag")).toBe(etag);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(state.cache.has(CHAPTER_CACHE_KEY)).toBe(true);
    expect(state.cache.has(MANIFEST_CACHE_KEY)).toBe(true);
  });

  it("rejects malformed IDs before reading cache or contacting upstream", async () => {
    for (const id of ["../private", "UPPERCASE", "a".repeat(129)]) {
      const response = await chapterRequest(id);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns not found for IDs outside the pinned manifest", async () => {
    setJson(`${DEVELOPERS_BASE}/build/manifest.json`, manifest);
    const response = await chapterRequest("unlisted-chapter");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${DEVELOPERS_BASE}/build/manifest.json`);
  });

  it("returns a service error when the pinned revision is missing", async () => {
    state.getMdxRuntimeConfig.mockResolvedValue({ mdxCommitSha: null });
    const response = await chapterRequest(CHAPTER_ID);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "SERVICE_UNAVAILABLE" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["invalid manifest schema", { ...manifest, schemaVersion: 2 }],
    ["duplicate manifest member", { ...manifest, chapters: [manifestEntry, manifestEntry] }],
  ])("rejects %s", async (_name, invalidManifest) => {
    setJson(`${DEVELOPERS_BASE}/build/manifest.json`, invalidManifest);
    const response = await chapterRequest(CHAPTER_ID);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "UPSTREAM_UNVERIFIED" } });
  });

  it.each([
    ["schema", { ...chapterBundle, schemaVersion: 2 }],
    ["manifest title", { ...chapterBundle, title: "Tampered title" }],
    ["source SHA", {
      ...chapterBundle,
      sourceShas: { ...CHAPTER_SOURCE_SHAS, notes: "d".repeat(64) },
    }],
  ])("rejects an upstream bundle with invalid %s integrity", async (_name, invalidBundle) => {
    setChapterUpstream(manifest, invalidBundle);
    const response = await chapterRequest(CHAPTER_ID);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "UPSTREAM_UNVERIFIED" } });
  });

  it("does not trust a cached bundle whose verified digest no longer matches", async () => {
    state.cache.set(MANIFEST_CACHE_KEY, JSON.stringify(manifest));
    state.cache.set(CHAPTER_CACHE_KEY, JSON.stringify({
      id: CHAPTER_ID,
      sourceRevision: DEVELOPERS_COMMIT,
      manifestSha256: "0".repeat(64),
      manifestEntry,
      bundleSha256: "0".repeat(64),
      bundle: chapterBundle,
    }));
    const response = await chapterRequest(CHAPTER_ID);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "UPSTREAM_UNVERIFIED" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `${DEVELOPERS_BASE}/build/${CHAPTER_ID}.json`,
    );
  });

  it("enforces upstream response-size and timeout bounds", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    upstream.set(`${DEVELOPERS_BASE}/build/manifest.json`, () => new Response(null, {
      status: 200,
      headers: { "content-length": String(5 * 1024 * 1024 + 1) },
    }));
    const response = await chapterRequest(CHAPTER_ID);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
    expect(timeoutSpy).toHaveBeenCalledWith(15_000);
    const options = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("aborts a stalled upstream fetch when the configured timeout fires", async () => {
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(
      () => nativeTimeout(1),
    );
    fetchMock.mockImplementationOnce(async () => jsonResponse(manifest));
    fetchMock.mockImplementationOnce((_input, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!(signal instanceof AbortSignal)) {
        reject(new Error("Missing request timeout signal"));
        return;
      }
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));

    const response = await chapterRequest(CHAPTER_ID);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "UPSTREAM_UNVERIFIED" } });
    expect(timeoutSpy).toHaveBeenCalledWith(15_000);
    const options = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect((options.signal as AbortSignal).aborted).toBe(true);
    expect((options.signal as AbortSignal).reason).toMatchObject({ name: "TimeoutError" });
  });

  it("rejects a chunked body that exceeds the bundle limit without Content-Length", async () => {
    setJson(`${DEVELOPERS_BASE}/build/manifest.json`, manifest);
    const chunked = chunkedOverflowResponse(10 * 1024 * 1024, "application/json");
    upstream.set(`${DEVELOPERS_BASE}/build/${CHAPTER_ID}.json`, () => chunked.response);
    const response = await chapterRequest(CHAPTER_ID);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
    expect(response.headers.get("content-length")).toBeNull();
    expect(chunked.wasCancelled()).toBe(true);
  });
});

describe("GET /api/v1/desmos/{kind}", () => {
  function setDesmosScript(kind: "2d" | "3d", script: string): string {
    const url = new URL(
      `/api/v1.11.4/${kind === "2d" ? "calculator.js" : "calculator3d.js"}`,
      "https://www.desmos.com",
    );
    url.searchParams.set("apiKey", DESMOS_SECRET);
    const bytes = new TextEncoder().encode(script);
    upstream.set(url.toString(), () => new Response(bytes.slice(), {
      status: 200,
      headers: { "content-type": "application/javascript; charset=utf-8" },
    }));
    return url.toString();
  }

  it.each([
    ["2d", "window.Desmos2D = 'ready';"],
    ["3d", "window.Desmos3D = 'ready';"],
  ] as const)("fetches only the pinned %s script and returns its UTF-8 digest", async (kind, script) => {
    const expectedUrl = setDesmosScript(kind, script);
    const response = await desmosRequest(kind);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=300, must-revalidate");
    const body = await response.json();
    expect(body).toEqual({
      kind,
      apiVersion: "1.11.4",
      scriptSha256: sha256(new TextEncoder().encode(script)),
      script,
    });
    const requestedUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(requestedUrl.origin).toBe("https://www.desmos.com");
    expect(requestedUrl.pathname).toBe(
      `/api/v1.11.4/${kind === "2d" ? "calculator.js" : "calculator3d.js"}`,
    );
    expect(requestedUrl.searchParams.get("apiKey")).toBe(DESMOS_SECRET);
    expect(requestedUrl.toString()).toBe(expectedUrl);
    const options = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(options.redirect).toBe("error");
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("supports cache and conditional GET without another upstream request", async () => {
    const script = "window.Desmos = 'cached';";
    setDesmosScript("2d", script);
    const first = await desmosRequest("2d");
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    const second = await desmosRequest("2d", clientRequest(
      "https://backend.test/api/v1/desmos/2d",
      { headers: { "If-None-Match": etag ?? "" } },
    ));
    expect(second.status).toBe(304);
    expect(second.headers.get("etag")).toBe(etag);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects unsupported kinds before cache or upstream access", async () => {
    const response = await desmosRequest("4d");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns a service error when the API key is missing", async () => {
    vi.stubEnv("DESMOS_API_KEY", "");
    const response = await desmosRequest("2d");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "SERVICE_UNAVAILABLE" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps upstream failures and invalid response types without exposing or logging the key", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const url = new URL(
      "/api/v1.11.4/calculator.js",
      "https://www.desmos.com",
    );
    url.searchParams.set("apiKey", DESMOS_SECRET);
    fetchMock.mockRejectedValueOnce(new Error(`Synthetic upstream failure: ${DESMOS_SECRET}`));
    const networkFailure = await desmosRequest("2d");
    const networkFailureText = await networkFailure.text();
    expect(networkFailure.status).toBe(502);
    expect(networkFailureText).not.toContain(DESMOS_SECRET);
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(DESMOS_SECRET);
    expect(warnSpy.mock.calls.flat().join(" ")).not.toContain(DESMOS_SECRET);
    expect(logSpy.mock.calls.flat().join(" ")).not.toContain(DESMOS_SECRET);

    upstream.set(url.toString(), () => new Response("denied", {
      status: 503,
      headers: { "content-type": "text/plain" },
    }));
    const response = await desmosRequest("2d");
    const responseText = await response.text();
    expect(response.status).toBe(502);
    expect(responseText).not.toContain(DESMOS_SECRET);
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(DESMOS_SECRET);
    expect(warnSpy.mock.calls.flat().join(" ")).not.toContain(DESMOS_SECRET);

    upstream.set(url.toString(), () => new Response("not javascript", {
      status: 200,
      headers: { "content-type": "text/plain" },
    }));
    const invalidType = await desmosRequest("2d");
    const invalidText = await invalidType.text();
    expect(invalidType.status).toBe(502);
    expect(invalidText).not.toContain(DESMOS_SECRET);
  });

  it("rejects an upstream script that contains the API key", async () => {
    setDesmosScript("2d", `window.key = '${DESMOS_SECRET}';`);
    const response = await desmosRequest("2d");
    const responseText = await response.text();
    expect(response.status).toBe(502);
    expect(errorCode(JSON.parse(responseText))).toBe("UPSTREAM_UNVERIFIED");
    expect(responseText).not.toContain(DESMOS_SECRET);
  });

  it("enforces the script response-size and timeout bounds", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const url = new URL(
      "/api/v1.11.4/calculator.js",
      "https://www.desmos.com",
    );
    url.searchParams.set("apiKey", DESMOS_SECRET);
    upstream.set(url.toString(), () => new Response(null, {
      status: 200,
      headers: {
        "content-type": "application/javascript",
        "content-length": String(5 * 1024 * 1024 + 1),
      },
    }));
    const response = await desmosRequest("2d");
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    const options = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("aborts a stalled Desmos fetch when the configured timeout fires", async () => {
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(
      () => nativeTimeout(1),
    );
    const url = new URL("/api/v1.11.4/calculator.js", "https://www.desmos.com");
    url.searchParams.set("apiKey", DESMOS_SECRET);
    fetchMock.mockImplementationOnce((_input, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!(signal instanceof AbortSignal)) {
        reject(new Error("Missing request timeout signal"));
        return;
      }
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));

    const response = await desmosRequest("2d");
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "UPSTREAM_UNVERIFIED" } });
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    const options = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect((options.signal as AbortSignal).aborted).toBe(true);
    expect((options.signal as AbortSignal).reason).toMatchObject({ name: "TimeoutError" });
  });

  it("rejects a chunked Desmos script that exceeds its limit without Content-Length", async () => {
    const url = new URL("/api/v1.11.4/calculator.js", "https://www.desmos.com");
    url.searchParams.set("apiKey", DESMOS_SECRET);
    const chunked = chunkedOverflowResponse(5 * 1024 * 1024, "application/javascript");
    upstream.set(url.toString(), () => chunked.response);
    const response = await desmosRequest("2d");
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
    expect(response.headers.get("content-length")).toBeNull();
    expect(chunked.wasCancelled()).toBe(true);
  });
});
