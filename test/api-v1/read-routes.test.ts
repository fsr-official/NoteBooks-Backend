import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getBundleRoute, runtime as bundleRuntime } from "@/app/api/v1/bundles/[id]/route";
import { GET as getCatalogRoute, runtime as catalogRuntime } from "@/app/api/v1/catalog/route";
import { GET as getMediaRoute, runtime as mediaRuntime } from "@/app/api/v1/media/[...path]/route";
import { GET as getNoteRoute, runtime as noteRuntime } from "@/app/api/v1/notes/[id]/route";

const redisState = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  failingKeys: new Set<string>(),
  getCalls: [] as string[],
}));
const authState = vi.hoisted(() => ({
  client: {
    id: "site-public",
    name: "Synthetic public client",
    type: "first-party-public",
    scopes: ["read:catalog", "read:notes", "read:media"],
    rateLimit: { requests: 120, windowSeconds: 60, burst: 30 },
    enabled: true,
  },
  getClient: vi.fn(),
  enforceLimits: vi.fn(),
  verifySignature: vi.fn(),
  auditFailure: vi.fn(),
}));
const featureFlagState = vi.hoisted(() => ({
  getPublicFeatureFlags: vi.fn(),
}));

vi.mock("@upstash/redis", () => ({
  Redis: class {
    async get(key: string): Promise<unknown> {
      redisState.getCalls.push(key);
      if (redisState.failingKeys.has(key)) throw new Error("deterministic Redis failure");
      return redisState.values.get(key) ?? null;
    }

    async set(key: string, value: unknown): Promise<void> {
      redisState.values.set(key, value);
    }

    async ping(): Promise<string> {
      return "PONG";
    }
  },
}));

vi.mock("@/lib/auth/registry", () => ({
  getRegisteredClient: authState.getClient,
}));

vi.mock("@/lib/auth/rate-limit", () => ({
  enforceClientAndIpRateLimits: authState.enforceLimits,
  enforceUserRateLimit: vi.fn(),
}));

vi.mock("@/lib/auth/request-signature", () => ({
  verifyServerRequestSignature: authState.verifySignature,
}));

vi.mock("@/lib/auth/audit", () => ({
  recordAuthFailure: authState.auditFailure,
  writeAuditEvent: vi.fn(),
}));

vi.mock("@/lib/api-v1/telemetry", () => ({
  recordApiTelemetry: vi.fn(async () => undefined),
}));
vi.mock("@/lib/api-v1/feature-flags", () => ({
  getPublicFeatureFlags: featureFlagState.getPublicFeatureFlags,
}));

const DEVELOPERS_COMMIT = "99f331b1813036b758bfe29ab6e0c452a6785245";
const DEVELOPERS_REPOSITORY_ROOT = resolve(
  process.env.NOTEBOOKS_DEVELOPERS_ROOT ?? resolve(process.cwd(), "../NoteBooks-Developers"),
);
const DEVELOPERS_API_ROOT = resolve(DEVELOPERS_REPOSITORY_ROOT, "src/api/v1");
const REDIS_KEYS = {
  catalog: "notebooks:backend:api:v1:catalog",
  notes: "notebooks:backend:api:v1:notes",
  bundles: "notebooks:backend:api:v1:bundles",
  media: "notebooks:backend:api:v1:media",
};
const COMMIT_SHA = "0123456789abcdef0123456789abcdef01234567";

type CatalogEntry = {
  id: string;
  title: string;
  kind: string;
  parentId?: string | null;
  updatedAt: string;
  contentSha256: string;
  bundleId?: string | null;
};

type CatalogFixture = {
  revision: string;
  items: CatalogEntry[];
  page: { nextCursor: string | null; limit: number };
  flags: {
    mdxEnabled: boolean;
    mdxStyledRendering: boolean;
    minimumClientVersion: string;
  };
};

type NoteFixture = {
  id: string;
  contentType: string;
  content: string;
  contentSha256: string;
  updatedAt: string;
};

type BundleFixture = {
  id: string;
  sourceRevision: string;
  manifestSha256: string;
  manifestEntry: {
    entryPath: string;
    sourceSha256: string;
    bundleSha256: string;
    assets: Array<{ path: string; sha256: string; mediaType: string }>;
  };
  bundleSha256: string;
  bundle: string;
};

type OpenApi = {
  paths: Record<string, Record<string, {
    operationId?: string;
    responses?: Record<string, unknown>;
  }>>;
};

function readCanonical<T>(name: string): T {
  const file = resolve(DEVELOPERS_API_ROOT, name);
  if (!existsSync(file)) {
    throw new Error(`Pinned Developers API contract file is missing: ${file}`);
  }
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

function verifyCanonicalCommit(): void {
  if (!existsSync(DEVELOPERS_API_ROOT)) {
    throw new Error(
      `Pinned Developers API contract path is missing: ${DEVELOPERS_API_ROOT}. `
      + `Clone NoteBooks-Developers at ${DEVELOPERS_COMMIT} or set NOTEBOOKS_DEVELOPERS_ROOT.`,
    );
  }
  const actual = execFileSync("git", ["-C", DEVELOPERS_REPOSITORY_ROOT, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  if (actual !== DEVELOPERS_COMMIT) {
    throw new Error(`Expected Developers contract commit ${DEVELOPERS_COMMIT}, found ${actual}`);
  }
}

const openApi = (() => {
  verifyCanonicalCommit();
  return readCanonical<OpenApi>("openapi.json");
})();
const catalogFixture = readCanonical<CatalogFixture>("fixtures/catalog.json");
const noteFixture = readCanonical<NoteFixture>("fixtures/note.json");
const bundleFixture = readCanonical<BundleFixture>("fixtures/bundle.json");

type GitHubSource = {
  owner: string;
  repository: string;
  commitSha: string;
  path: string;
};

const upstreamBodies = new Map<string, Uint8Array>();
let fetchMock: ReturnType<typeof vi.fn>;

function sourceUrl(source: GitHubSource): string {
  const path = source.path.split("/").map(encodeURIComponent).join("/");
  return `https://raw.githubusercontent.com/${source.owner}/${source.repository}/${source.commitSha}/${path}`;
}

function catalogIndex(items: CatalogEntry[] = catalogFixture.items) {
  return {
    revision: catalogFixture.revision,
    items,
    flags: catalogFixture.flags,
  };
}

function noteEntry(): CatalogEntry {
  const entry = catalogFixture.items.find(
    (item) => item.kind === "chapter" && item.id === noteFixture.id,
  );
  if (!entry) throw new Error("Canonical catalog fixture has no chapter entry");
  return { ...entry, contentSha256: noteFixture.contentSha256 };
}

function noteSource(): GitHubSource & {
  sha256: string;
  updatedAt: string;
} {
  return {
    owner: "fsr-science",
    repository: "NCERT-Science",
    commitSha: COMMIT_SHA,
    path: "sample-mathematics/chapter-one/NOTES.md",
    sha256: noteFixture.contentSha256,
    updatedAt: noteFixture.updatedAt,
  };
}

function bundleSource(): GitHubSource & {
  sourceRevision: string;
  manifestSha256: string;
  manifestEntry: BundleFixture["manifestEntry"];
  bundleSha256: string;
} {
  return {
    owner: "fsr-science",
    repository: "NCERT-Science",
    commitSha: bundleFixture.sourceRevision,
    path: bundleFixture.manifestEntry.entryPath,
    sourceRevision: bundleFixture.sourceRevision,
    manifestSha256: bundleFixture.manifestSha256,
    manifestEntry: bundleFixture.manifestEntry,
    bundleSha256: bundleFixture.bundleSha256,
  };
}

function expectError(response: Response, status: number, code: string): Promise<void> {
  return response.json().then((body: unknown) => {
    expect(response.status).toBe(status);
    expect(body).toMatchObject({
      error: {
        code,
        message: expect.any(String),
        requestId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        ),
      },
    });
  });
}

async function callNote(id: string, request?: Request): Promise<Response> {
  return getNoteRoute(request ?? clientRequest(`https://backend.test/api/v1/notes/${id}`), {
    params: Promise.resolve({ id }),
  });
}

async function callBundle(id: string, request?: Request): Promise<Response> {
  return getBundleRoute(request ?? clientRequest(`https://backend.test/api/v1/bundles/${id}`), {
    params: Promise.resolve({ id }),
  });
}

async function callMedia(path: string, request?: Request): Promise<Response> {
  return getMediaRoute(request ?? clientRequest(`https://backend.test/api/v1/media/${path}`), {
    params: Promise.resolve({ path: path.split("/") }),
  });
}

function rawTargetRequest(target: string): Request {
  const request = clientRequest("https://backend.test/");
  Object.defineProperty(request, "url", { value: `https://backend.test${target}` });
  return request;
}

function clientRequest(url: string | URL, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("X-Client-ID", "site-public");
  return new Request(url, { ...init, headers });
}

function installBody(source: GitHubSource, body: Uint8Array): string {
  const url = sourceUrl(source);
  upstreamBodies.set(url, body);
  return url;
}

function seedNote(source = noteSource()): void {
  redisState.values.set(REDIS_KEYS.catalog, catalogIndex([noteEntry()]));
  redisState.values.set(REDIS_KEYS.notes, { [noteFixture.id]: source });
  installBody(source, new TextEncoder().encode(noteFixture.content));
}

function seedBundle(): void {
  redisState.values.set(REDIS_KEYS.catalog, catalogIndex([noteEntry()]));
  redisState.values.set(REDIS_KEYS.bundles, { [bundleFixture.id]: bundleSource() });
  installBody(bundleSource(), new TextEncoder().encode(bundleFixture.bundle));
}

function seedMedia(path: string, bytes: Uint8Array): void {
  const digest = createHash("sha256").update(bytes).digest("hex");
  const source: GitHubSource & { sha256: string } = {
    owner: "fsr-science",
    repository: "NCERT-Science",
    commitSha: COMMIT_SHA,
    path,
    sha256: digest,
  };
  redisState.values.set(REDIS_KEYS.catalog, catalogIndex([{
    id: path,
    title: "Synthetic media",
    kind: "media",
    updatedAt: "2026-01-15T12:00:00Z",
    contentSha256: digest,
  }]));
  redisState.values.set(REDIS_KEYS.media, { [path]: source });
  installBody(source, bytes);
}

beforeEach(() => {
  featureFlagState.getPublicFeatureFlags.mockResolvedValue(catalogFixture.flags);
  redisState.values.clear();
  redisState.failingKeys.clear();
  redisState.getCalls.length = 0;
  upstreamBodies.clear();
  authState.getClient.mockResolvedValue(authState.client);
  authState.enforceLimits.mockResolvedValue(undefined);
  authState.verifySignature.mockResolvedValue(undefined);
  authState.auditFailure.mockResolvedValue(undefined);
  vi.stubEnv("KV_REST_API_URL", "http://localhost:8079");
  vi.stubEnv("KV_REST_API_TOKEN", "test-token-only");
  vi.stubEnv("CORS_ALLOWED_ORIGINS", "https://reader.test");
  fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const body = upstreamBodies.get(String(input));
    if (!body) return new Response(null, { status: 404 });
    return new Response(body.slice(), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("public v1 read routes", () => {
  it("exports the documented GET operations and Node runtimes", () => {
    const operations = [
      { path: "/catalog", operationId: "getCatalog", get: getCatalogRoute, runtime: catalogRuntime },
      { path: "/notes/{id}", operationId: "getNote", get: getNoteRoute, runtime: noteRuntime },
      { path: "/bundles/{id}", operationId: "getBundle", get: getBundleRoute, runtime: bundleRuntime },
      { path: "/media/{path}", operationId: "getMedia", get: getMediaRoute, runtime: mediaRuntime },
    ];

    for (const route of operations) {
      const operation = openApi.paths[route.path]?.get;
      expect(typeof route.get).toBe("function");
      expect(route.runtime).toBe("nodejs");
      expect(operation?.operationId).toBe(route.operationId);
      expect(operation?.responses).toHaveProperty("200");
      expect(operation?.responses).toHaveProperty("304");
      expect(operation?.responses).toHaveProperty("400");
    }
  });

  it("serves the pinned catalog fixture and paginates against its revision", async () => {
    expect(noteFixture.id).toBe("sample-note");
    expect(catalogFixture.items.find((item) => item.kind === "chapter")?.id).toBe(noteFixture.id);
    redisState.values.set(REDIS_KEYS.catalog, catalogIndex());

    const fullResponse = await getCatalogRoute(clientRequest("https://backend.test/api/v1/catalog"));
    expect(fullResponse.status).toBe(200);
    expect(fullResponse.headers.get("content-type")).toContain("application/json");
    const fullBody = await fullResponse.json();
    expect(fullBody).toEqual(catalogFixture);
    expect(fullResponse.headers.get("x-content-sha256")).toBe(
      createHash("sha256").update(JSON.stringify(fullBody)).digest("hex"),
    );

    const first = await getCatalogRoute(
      clientRequest("https://backend.test/api/v1/catalog?limit=1"),
    );
    const firstPage = await first.json();
    expect(firstPage.items).toEqual([catalogFixture.items[0]]);
    expect(firstPage.page.limit).toBe(1);
    expect(typeof firstPage.page.nextCursor).toBe("string");

    const second = await getCatalogRoute(clientRequest(
      `https://backend.test/api/v1/catalog?limit=1&cursor=${firstPage.page.nextCursor}`,
    ));
    const secondPage = await second.json();
    expect(secondPage.items).toEqual([catalogFixture.items[1]]);
    expect(secondPage.page.nextCursor).toBeNull();
  });

  it("accepts contract-valid prerelease minimum versions in cached catalog read models", async () => {
    const flags = {
      ...catalogFixture.flags,
      minimumClientVersion: "3.1.0-rc.1",
    };
    redisState.values.set(REDIS_KEYS.catalog, {
      ...catalogIndex(),
      flags,
    });
    featureFlagState.getPublicFeatureFlags.mockResolvedValue(flags);

    const response = await getCatalogRoute(
      clientRequest("https://backend.test/api/v1/catalog"),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      flags: { minimumClientVersion: "3.1.0-rc.1" },
    });
  });

  it("rejects malformed or stale catalog pagination inputs", async () => {
    redisState.values.set(REDIS_KEYS.catalog, catalogIndex());
    const requests = [
      "https://backend.test/api/v1/catalog?limit=0",
      "https://backend.test/api/v1/catalog?limit=1&limit=2",
      "https://backend.test/api/v1/catalog?unknown=1",
      "https://backend.test/api/v1/catalog?cursor=not_base64!",
      "https://backend.test/api/v1/catalog?cursor=eyJyZXZpc2lvbiI6Im9sZCIsIm9mZnNldCI6MH0",
    ];

    for (const url of requests) {
      await expectError(await getCatalogRoute(clientRequest(url)), 400, "BAD_REQUEST");
    }
  });

  it("returns 304 with no body when the catalog ETag matches", async () => {
    redisState.values.set(REDIS_KEYS.catalog, catalogIndex());
    const initial = await getCatalogRoute(clientRequest("https://backend.test/api/v1/catalog"));
    const etag = initial.headers.get("etag");
    expect(etag).toBeTruthy();

    const conditional = await getCatalogRoute(clientRequest("https://backend.test/api/v1/catalog", {
      headers: { "If-None-Match": etag as string },
    }));
    expect(conditional.status).toBe(304);
    expect(await conditional.text()).toBe("");
  });

  it("returns the pinned note document, verifies its digest, and revalidates its ETag", async () => {
    seedNote();

    const response = await callNote(noteFixture.id);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const document = await response.json();
    expect(document).toEqual(noteFixture);
    expect(response.headers.get("x-content-sha256")).toBe(
      createHash("sha256").update(JSON.stringify(document)).digest("hex"),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const conditional = await callNote(noteFixture.id, clientRequest(
      `https://backend.test/api/v1/notes/${noteFixture.id}`,
      { headers: { "If-None-Match": response.headers.get("etag") as string } },
    ));
    expect(conditional.status).toBe(304);
    expect(await conditional.text()).toBe("");
  });

  it("rejects malformed note identifiers and returns 404 for an uncatalogued note", async () => {
    seedNote();
    await expectError(await callNote("../private"), 400, "BAD_REQUEST");
    await expectError(await callNote("not-in-catalog"), 404, "NOT_FOUND");
  });

  it("rejects slash-bearing chapter IDs in the catalog", async () => {
    redisState.values.set(REDIS_KEYS.catalog, catalogIndex([{
      ...noteEntry(),
      id: "sample-mathematics/chapter-one",
    }]));

    await expectError(
      await getCatalogRoute(clientRequest("https://backend.test/api/v1/catalog")),
      503,
      "SERVICE_UNAVAILABLE",
    );
  });

  it("returns a 502 when upstream note bytes do not match the catalog digest", async () => {
    const source = noteSource();
    redisState.values.set(REDIS_KEYS.catalog, catalogIndex([noteEntry()]));
    redisState.values.set(REDIS_KEYS.notes, { [noteFixture.id]: source });
    installBody(source, new TextEncoder().encode(`${noteFixture.content}tampered`));

    await expectError(await callNote(noteFixture.id), 502, "UPSTREAM_UNVERIFIED");
  });

  it("returns the pinned immutable bundle and supports its contract ETag", async () => {
    seedBundle();

    const response = await callBundle(bundleFixture.id);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("immutable");
    const document = await response.json();
    expect(document).toEqual(bundleFixture);

    const conditional = await callBundle(bundleFixture.id, clientRequest(
      `https://backend.test/api/v1/bundles/${bundleFixture.id}`,
      { headers: { "If-None-Match": response.headers.get("etag") as string } },
    ));
    expect(conditional.status).toBe(304);
    expect(await conditional.text()).toBe("");
  });

  it("rejects invalid bundle identifiers and reports catalog misses", async () => {
    seedBundle();
    await expectError(await callBundle("../private"), 400, "BAD_REQUEST");
    await expectError(await callBundle("missing-bundle"), 404, "NOT_FOUND");
  });

  it("returns 502 for an upstream bundle digest mismatch", async () => {
    seedBundle();
    const source = bundleSource();
    installBody(source, new TextEncoder().encode(`${bundleFixture.bundle}tampered`));

    await expectError(await callBundle(bundleFixture.id), 502, "UPSTREAM_UNVERIFIED");
  });

  it("serves catalogued media bytes with the catalogued media type and ETag", async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    seedMedia("media/sample-diagram.png", bytes);

    const response = await callMedia("media/sample-diagram.png");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-content-sha256")).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);

    const conditional = await callMedia("media/sample-diagram.png", clientRequest(
      "https://backend.test/api/v1/media/media/sample-diagram.png",
      { headers: { "If-None-Match": response.headers.get("etag") as string } },
    ));
    expect(conditional.status).toBe(304);
    expect(await conditional.text()).toBe("");
  });

  it("rejects traversal and media paths outside the contract bounds", async () => {
    redisState.values.set(REDIS_KEYS.catalog, catalogIndex([]));
    const invalidPaths = [
      "../private.png",
      "/absolute.png",
      "media//empty-segment.png",
      "media/./dot.png",
      "media/..",
      "media\\private.png",
    ];

    for (const path of invalidPaths) {
      await expectError(await callMedia(path), 400, "BAD_REQUEST");
    }
  });

  it.each([
    ["/api/v1/media/media%2Fsample.png", "media/sample.png"],
    ["/api/v1/media/media/%2e%2e/private.png", "media/../private.png"],
  ])("rejects raw media request target %s before Redis or upstream access", async (target, path) => {
    const request = rawTargetRequest(target);
    expect(request.url).toBe(`https://backend.test${target}`);

    await expectError(await callMedia(path, request), 400, "BAD_REQUEST");
    expect(redisState.getCalls).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects media paths with more than 16 segments", async () => {
    redisState.values.set(REDIS_KEYS.catalog, catalogIndex([]));
    const path = Array.from({ length: 17 }, (_, index) => `part${index}.png`).join("/");
    await expectError(await callMedia(path), 400, "BAD_REQUEST");
  });

  it("rejects media paths longer than 1024 decoded UTF-8 bytes", async () => {
    redisState.values.set(REDIS_KEYS.catalog, catalogIndex([]));
    const path = `media/${"é".repeat(600)}.png`;
    await expectError(await callMedia(path), 400, "BAD_REQUEST");
  });

  it("returns 404 for media not present in the enabled catalog", async () => {
    redisState.values.set(REDIS_KEYS.catalog, catalogIndex());
    await expectError(await callMedia("media/not-listed.png"), 404, "NOT_FOUND");
  });

  it("accepts media below the OpenAPI 50 MiB bound", async () => {
    const bytes = new Uint8Array(33 * 1024 * 1024);
    bytes.fill(7);
    seedMedia("media/large.png", bytes);

    const response = await callMedia("media/large.png");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(Number(response.headers.get("content-length"))).toBe(bytes.byteLength);
  });

  it("returns 413 when the declared media length exceeds the OpenAPI bound", async () => {
    const bytes = new Uint8Array([1]);
    seedMedia("media/too-large.png", bytes);
    fetchMock = vi.fn(async (): Promise<Response> =>
      new Response(bytes, {
        status: 200,
        headers: { "Content-Length": String(50 * 1024 * 1024 + 1) },
      }));
    vi.stubGlobal("fetch", fetchMock);

    await expectError(await callMedia("media/too-large.png"), 413, "PAYLOAD_TOO_LARGE");
  });

  it("maps Redis index failures to 503 and upstream failures to 502", async () => {
    redisState.failingKeys.add(REDIS_KEYS.catalog);
    await expectError(
      await getCatalogRoute(clientRequest("https://backend.test/api/v1/catalog")),
      503,
      "SERVICE_UNAVAILABLE",
    );

    redisState.failingKeys.clear();
    const source = noteSource();
    redisState.values.set(REDIS_KEYS.catalog, catalogIndex([noteEntry()]));
    redisState.values.set(REDIS_KEYS.notes, { [noteFixture.id]: source });
    fetchMock = vi.fn(async (): Promise<Response> => new Response("upstream unavailable", {
      status: 503,
    }));
    vi.stubGlobal("fetch", fetchMock);
    await expectError(await callNote(noteFixture.id), 502, "UPSTREAM_UNVERIFIED");
  });
});
