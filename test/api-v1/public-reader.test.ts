import { createHash } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getPublicRepositories } from "@/app/api/v1/public-indexes/repositories/route";
import { GET as getPublicTree } from "@/app/api/v1/public-indexes/[group]/tree/route";
import {
  GET as getPublicContent,
} from "@/app/api/v1/public-content/route";
import {
  GET as getPublicMedia,
  HEAD as headPublicMedia,
  OPTIONS as publicMediaOptions,
} from "@/app/api/v1/public-media/route";
import {
  OPTIONS as publicContentOptions,
} from "@/app/api/v1/public-content/route";
import { POST as postPageView } from "@/app/api/v1/telemetry/page-view/route";
import { getPublicRepositoryIndex } from "@/lib/api-v1/public-indexes";
import {
  gitBlobSha1,
  mediaTypeForPath,
} from "@/lib/api-v1/public-reader";

const state = vi.hoisted(() => ({
  cache: new Map<string, unknown>(),
  readJson: vi.fn(),
  rpc: vi.fn(),
  scopeCalls: [] as string[][],
  tempRoot: "",
}));

vi.mock("@/lib/api-v1/redis", () => ({
  readJson: state.readJson,
}));

vi.mock("@/lib/auth/public-route", async () => {
  const { withApiErrors } = await import("@/lib/api-v1/errors");
  return {
    withPublicClient: async (
      _request: Request,
      scopes: string[],
      operation: () => Promise<Response>,
    ) => {
      state.scopeCalls.push(scopes);
      return withApiErrors(operation);
    },
  };
});

vi.mock("@/lib/auth/supabase-clients", () => ({
  getSupabaseServiceClient: () => ({ rpc: state.rpc }),
}));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    tmpdir: () => state.tempRoot || actual.tmpdir(),
  };
});

const DEVELOPERS_CONTRACT_COMMIT = "8f9199371be38ace9fa0102b6b7a41af23e691ab";
const REPOSITORY = "acme/repo";
const OWNER = "acme";
const REPO = "repo";
const REPOSITORY_INDEX_KEY = "notebooks:public-index:v1:github_repositories:json";
const TREE_INDEX_KEY = "notebooks:public-index:v1:science-tree:json";
const PUBLIC_CONTENT_URL = "https://backend.test/api/v1/public-content";
const PUBLIC_MEDIA_URL = "https://backend.test/api/v1/public-media";

const repositoryRecord = {
  branch: "main",
  classOrStream: "science",
  commitSha: null,
  id: "acme-repo",
  lfs: true,
  mdxStyledRendering: true,
  name: "Synthetic Repository",
  owner: OWNER,
  pages: true,
  priority: null,
  repoName: REPO,
  root: "",
};

type MockFetch = ReturnType<typeof vi.fn>;
let fetchMock: MockFetch;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function textBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function bodyBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function fileRecord(path: string, bytes: Uint8Array) {
  return {
    branch: "main",
    commitSha: null,
    fileName: path.split("/").at(-1) as string,
    filePath: path,
    fileSha: gitBlobSha1(bytes),
    repository: REPOSITORY,
    repositoryId: "acme-repo",
    root: "",
  };
}

function installIndexes(files: Array<{ path: string; bytes: Uint8Array }> = []): void {
  state.cache.set(REPOSITORY_INDEX_KEY, {
    schemaVersion: 1,
    entries: { [REPOSITORY]: repositoryRecord },
  });
  state.cache.set(TREE_INDEX_KEY, {
    schemaVersion: 1,
    entries: Object.fromEntries(
      files.map(({ path, bytes }) => [`${REPOSITORY}/${path}`, fileRecord(path, bytes)]),
    ),
  });
}

function tupleUrl(base: string, path: string, extra = ""): string {
  return `${base}?owner=${OWNER}&repo=${REPO}&path=${encodeURIComponent(path)}${extra}`;
}

function request(
  url: string,
  init: RequestInit = {},
): Request {
  return new Request(url, init);
}

function errorCode(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null || !("error" in payload)) return undefined;
  const error = payload.error;
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

function upstreamResponse(bytes: Uint8Array, headers: HeadersInit = {}): Response {
  return new Response(bodyBuffer(bytes), {
    status: 200,
    headers: { "content-length": String(bytes.byteLength), ...Object.fromEntries(new Headers(headers)) },
  });
}

function mockLfsUpstream(
  pointer: Uint8Array,
  respondToMedia: (url: URL, init?: RequestInit) => Response | Promise<Response>,
): void {
  fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "raw.githubusercontent.com") return upstreamResponse(pointer);
    if (url.hostname === "media.githubusercontent.com") return respondToMedia(url, init);
    throw new Error(`Unexpected mocked host ${url.hostname}`);
  });
}

const TEST_DIRECTORY = join(process.cwd(), "test/api-v1");
const SPOOL_DIRECTORY_PREFIX = "notebooks-public-media-";

async function spoolDirectories(): Promise<string[]> {
  const entries = await readdir(TEST_DIRECTORY, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(SPOOL_DIRECTORY_PREFIX))
    .map((entry) => entry.name)
    .sort();
}

async function cleanTestSpools(): Promise<void> {
  for (const name of await spoolDirectories()) {
    await rm(join(TEST_DIRECTORY, name), { recursive: true, force: true });
  }
}

beforeEach(async () => {
  state.tempRoot = TEST_DIRECTORY;
  await cleanTestSpools();
  state.cache.clear();
  state.scopeCalls.length = 0;
  state.readJson.mockReset().mockImplementation(
    async (key: string) => state.cache.get(key) ?? null,
  );
  state.rpc.mockReset().mockResolvedValue({ data: null, error: null });
  installIndexes();
  fetchMock = vi.fn(async () => new Response("unexpected upstream request", { status: 404 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await cleanTestSpools();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("public-reader v1 pinned contract", () => {
  it("pins these runtime assertions to the reviewed Developers integration", () => {
    expect(DEVELOPERS_CONTRACT_COMMIT).toBe("8f9199371be38ace9fa0102b6b7a41af23e691ab");
  });

  it("serves repository and allowed tree indexes from the published Redis keys", async () => {
    const repositoryResponse = await getPublicRepositories(request(
      "https://backend.test/api/v1/public-indexes/repositories",
    ));
    expect(repositoryResponse.status).toBe(200);
    expect(await repositoryResponse.json()).toMatchObject({
      schemaVersion: 1,
      entries: { [REPOSITORY]: { owner: OWNER, repoName: REPO } },
    });
    expect(state.scopeCalls.at(-1)).toEqual(["read:catalog"]);
    expect(state.readJson).toHaveBeenCalledWith(REPOSITORY_INDEX_KEY);

    for (const group of ["commerce", "developer", "humanities", "lowersecondary", "science"]) {
      state.cache.set(`notebooks:public-index:v1:${group}-tree:json`, {
        schemaVersion: 1,
        entries: {},
      });
      const response = await getPublicTree(
        request(`https://backend.test/api/v1/public-indexes/${group}/tree`),
        { params: Promise.resolve({ group }) },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ schemaVersion: 1, entries: {} });
      expect(state.scopeCalls.at(-1)).toEqual(["read:catalog"]);
      expect(state.readJson).toHaveBeenLastCalledWith(`notebooks:public-index:v1:${group}-tree:json`);
    }

    const invalidGroup = await getPublicTree(
      request("https://backend.test/api/v1/public-indexes/unknown/tree"),
      { params: Promise.resolve({ group: "unknown" }) },
    );
    expect(invalidGroup.status).toBe(400);
    expect(state.readJson).not.toHaveBeenCalledWith(
      "notebooks:public-index:v1:unknown-tree:json",
    );
  });

  it("rejects malformed or oversized published indexes instead of returning them", async () => {
    state.cache.set(REPOSITORY_INDEX_KEY, { schemaVersion: 2, entries: {} });
    const wrongVersion = await getPublicRepositories(request(
      "https://backend.test/api/v1/public-indexes/repositories",
    ));
    expect(wrongVersion.status).toBe(503);
    expect(errorCode(await wrongVersion.json())).toBe("SERVICE_UNAVAILABLE");

    state.cache.set(REPOSITORY_INDEX_KEY, {
      schemaVersion: 1,
      entries: { [REPOSITORY]: { ...repositoryRecord, extra: true } },
    });
    const invalidRecord = await getPublicRepositories(request(
      "https://backend.test/api/v1/public-indexes/repositories",
    ));
    expect(invalidRecord.status).toBe(503);

    state.cache.set(REPOSITORY_INDEX_KEY, {
      schemaVersion: 1,
      entries: { "bad/repo/path": repositoryRecord },
    });
    await expect(getPublicRepositoryIndex()).rejects.toMatchObject({
      status: 503,
      code: "SERVICE_UNAVAILABLE",
    });

    state.cache.set(REPOSITORY_INDEX_KEY, null);
    await expect(getPublicRepositoryIndex()).rejects.toMatchObject({
      status: 503,
      code: "SERVICE_UNAVAILABLE",
    });
  });

  it("serves indexed UTF-8 content with verified Git SHA-1, response SHA-256, ETag and 304", async () => {
    const path = "notes/overview.md";
    const bytes = textBytes("# A verified public note\n");
    installIndexes([{ path, bytes }]);
    fetchMock.mockImplementation(async () => upstreamResponse(bytes));

    const first = await getPublicContent(request(tupleUrl(PUBLIC_CONTENT_URL, path)));
    const etag = `"sha256:${sha256(bytes)}"`;
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("# A verified public note\n");
    expect(first.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(first.headers.get("etag")).toBe(etag);
    expect(first.headers.get("x-content-sha256")).toBe(sha256(bytes));
    expect(first.headers.get("x-file-sha")).toBe(gitBlobSha1(bytes));
    expect(first.headers.get("x-repository")).toBe(REPOSITORY);
    expect(first.headers.get("x-repository-branch")).toBe("main");
    expect(first.headers.get("content-length")).toBe(String(bytes.byteLength));
    expect(state.scopeCalls.at(-1)).toEqual(["read:notes"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://raw.githubusercontent.com/acme/repo/main/notes/overview.md",
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });

    const notModified = await getPublicContent(request(tupleUrl(PUBLIC_CONTENT_URL, path), {
      headers: { "If-None-Match": etag },
    }));
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe(etag);
    expect(notModified.headers.get("x-content-sha256")).toBe(sha256(bytes));
    expect(await notModified.text()).toBe("");
  });

  it("requires one exact indexed tuple and rejects duplicate, unknown, traversal and mismatched lookups before fetch", async () => {
    const path = "notes/overview.md";
    const bytes = textBytes("indexed");
    installIndexes([{ path, bytes }]);

    const invalidUrls: Array<[string, number]> = [
      [`${PUBLIC_CONTENT_URL}?owner=${OWNER}&owner=${OWNER}&repo=${REPO}&path=${path}`, 400],
      [`${PUBLIC_CONTENT_URL}?owner=${OWNER}&repo=${REPO}&path=${path}&url=https://evil.test`, 400],
      [`${PUBLIC_CONTENT_URL}?owner=${OWNER}&repo=${REPO}&path=..%2Fsecret.md`, 400],
      [`${PUBLIC_CONTENT_URL}?owner=ACME&repo=${REPO}&path=${path}`, 404],
    ];
    for (const [url, expectedStatus] of invalidUrls) {
      const response = await getPublicContent(request(url));
      expect(response.status).toBe(expectedStatus);
      if (expectedStatus === 400) {
        expect(errorCode(await response.json())).toBe("BAD_REQUEST");
      }
    }

    const unknownFile = await getPublicContent(request(tupleUrl(
      PUBLIC_CONTENT_URL,
      "notes/not-indexed.md",
    )));
    expect(unknownFile.status).toBe(404);
    const unknownRepository = await getPublicContent(request(
      "https://backend.test/api/v1/public-content?owner=acme&repo=other&path=notes%2Foverview.md",
    ));
    expect(unknownRepository.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();

    state.cache.set(TREE_INDEX_KEY, {
      schemaVersion: 1,
      entries: {
        [`${REPOSITORY}/${path}`]: {
          ...fileRecord(path, bytes),
          filePath: "notes/other.md",
        },
      },
    });
    const tupleMismatch = await getPublicContent(request(tupleUrl(PUBLIC_CONTENT_URL, path)));
    expect(tupleMismatch.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gates HTML, rejects unsupported content, oversize text and a Git blob mismatch", async () => {
    const htmlPath = "pages/index.html";
    const htmlBytes = textBytes("<main>precompiled</main>");
    installIndexes([{ path: htmlPath, bytes: htmlBytes }]);
    state.cache.set(REPOSITORY_INDEX_KEY, {
      schemaVersion: 1,
      entries: {
        [REPOSITORY]: { ...repositoryRecord, mdxStyledRendering: false },
      },
    });
    const gated = await getPublicContent(request(tupleUrl(PUBLIC_CONTENT_URL, htmlPath)));
    expect(gated.status).toBe(415);
    expect(fetchMock).not.toHaveBeenCalled();

    state.cache.set(REPOSITORY_INDEX_KEY, {
      schemaVersion: 1,
      entries: { [REPOSITORY]: repositoryRecord },
    });
    const binaryPath = "docs/archive.bin";
    installIndexes([{ path: binaryPath, bytes: textBytes("not text") }]);
    const unsupported = await getPublicContent(request(tupleUrl(PUBLIC_CONTENT_URL, binaryPath)));
    expect(unsupported.status).toBe(415);
    expect(fetchMock).not.toHaveBeenCalled();

    const oversizedPath = "docs/too-large.md";
    const oversized = new Uint8Array(2 * 1024 * 1024 + 1);
    installIndexes([{ path: oversizedPath, bytes: oversized }]);
    fetchMock.mockResolvedValueOnce(upstreamResponse(oversized));
    const tooLarge = await getPublicContent(request(tupleUrl(PUBLIC_CONTENT_URL, oversizedPath)));
    expect(tooLarge.status).toBe(413);
    expect(errorCode(await tooLarge.json())).toBe("PAYLOAD_TOO_LARGE");

    const corruptPath = "docs/corrupt.md";
    const verifiedBytes = textBytes("the indexed version");
    installIndexes([{ path: corruptPath, bytes: verifiedBytes }]);
    fetchMock.mockResolvedValueOnce(upstreamResponse(textBytes("different upstream body")));
    const corrupt = await getPublicContent(request(tupleUrl(PUBLIC_CONTENT_URL, corruptPath)));
    expect(corrupt.status).toBe(502);
    expect(errorCode(await corrupt.json())).toBe("UPSTREAM_UNVERIFIED");
  });

  it("serves the media MIME allowlist with the contract's inline or attachment disposition", async () => {
    const expectedTypes: Record<string, string> = {
      bmp: "image/bmp",
      gif: "image/gif",
      ico: "image/vnd.microsoft.icon",
      jpeg: "image/jpeg",
      jpg: "image/jpeg",
      png: "image/png",
      svg: "image/svg+xml",
      webp: "image/webp",
      flac: "audio/flac",
      m4a: "audio/mp4",
      mp3: "audio/mpeg",
      ogg: "audio/ogg",
      wav: "audio/wav",
      mkv: "video/x-matroska",
      mov: "video/quicktime",
      mp4: "video/mp4",
      webm: "video/webm",
      pdf: "application/pdf",
      doc: "application/msword",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ppt: "application/vnd.ms-powerpoint",
      pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      xls: "application/vnd.ms-excel",
      xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    };

    for (const [extension, contentType] of Object.entries(expectedTypes)) {
      expect(mediaTypeForPath(`asset.${extension}`)).toBe(contentType);
      const path = `media/asset.${extension}`;
      const bytes = textBytes(`synthetic ${extension} bytes`);
      installIndexes([{ path, bytes }]);
      fetchMock.mockResolvedValueOnce(upstreamResponse(bytes));
      const response = await getPublicMedia(request(tupleUrl(PUBLIC_MEDIA_URL, path)));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(contentType);
      expect(response.headers.get("content-disposition")).toBe(
        contentType.startsWith("application/") && contentType !== "application/pdf"
          ? "attachment"
          : "inline",
      );
    }
    expect(mediaTypeForPath("asset.exe")).toBeNull();
  });

  it("implements HEAD, byte ranges, 416, malformed and multi-range fallback, and exact strong If-Range", async () => {
    const path = "media/clip.mp4";
    const bytes = textBytes("0123456789");
    installIndexes([{ path, bytes }]);
    fetchMock.mockImplementation(async () => upstreamResponse(bytes));

    const base = tupleUrl(PUBLIC_MEDIA_URL, path);
    const full = await getPublicMedia(request(base));
    const etag = `"sha256:${sha256(bytes)}"`;
    expect(full.status).toBe(200);
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("etag")).toBe(etag);
    expect(full.headers.get("x-content-sha256")).toBe(sha256(bytes));
    expect(full.headers.get("x-file-sha")).toBe(gitBlobSha1(bytes));

    const head = await headPublicMedia(request(base, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("10");
    expect(await head.text()).toBe("");
    expect(state.scopeCalls.at(-1)).toEqual(["read:media"]);

    const partial = await getPublicMedia(request(base, {
      headers: { Range: "bytes=2-5", "If-Range": etag },
    }));
    expect(partial.status).toBe(206);
    expect(await partial.text()).toBe("2345");
    expect(partial.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(partial.headers.get("content-length")).toBe("4");
    expect(partial.headers.get("x-content-sha256")).toBe(sha256(textBytes("2345")));

    const suffix = await getPublicMedia(request(base, { headers: { Range: "bytes=-3" } }));
    expect(suffix.status).toBe(206);
    expect(await suffix.text()).toBe("789");

    const unsatisfiable = await getPublicMedia(request(base, {
      headers: { Range: "bytes=10-" },
    }));
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("content-range")).toBe("bytes */10");
    expect(errorCode(await unsatisfiable.json())).toBe("BAD_REQUEST");

    for (const range of ["bytes=1-2,4-5", "items=1-2", "bytes=-", "bytes=8-2"]) {
      const fallback = await getPublicMedia(request(base, { headers: { Range: range } }));
      expect(fallback.status).toBe(200);
      expect(await fallback.text()).toBe("0123456789");
    }
    const staleIfRange = await getPublicMedia(request(base, {
      headers: { Range: "bytes=2-5", "If-Range": `W/${etag}` },
    }));
    expect(staleIfRange.status).toBe(200);
    expect(await staleIfRange.text()).toBe("0123456789");
  });

  it("validates LFS pointers, full-object OIDs and exact range metadata with mocked upstreams", async () => {
    const path = "media/large.mp4";
    const object = textBytes("verified large synthetic media");
    const oid = sha256(object);
    const pointer = textBytes(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${object.byteLength}\n`,
    );
    installIndexes([{ path, bytes: pointer }]);

    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "raw.githubusercontent.com") return upstreamResponse(pointer);
      if (url.hostname === "media.githubusercontent.com") {
        const range = new Headers(init?.headers).get("range");
        if (range) {
          const selected = object.subarray(2, 7);
          return new Response(bodyBuffer(selected), {
            status: 206,
            headers: {
              "content-length": String(selected.byteLength),
              "content-range": `bytes 2-6/${object.byteLength}`,
              etag: `"${oid}"`,
            },
          });
        }
        return upstreamResponse(object, { etag: `"${oid}"` });
      }
      throw new Error(`Unexpected mocked host ${url.hostname}`);
    });

    const full = await getPublicMedia(request(tupleUrl(PUBLIC_MEDIA_URL, path)));
    expect(full.status).toBe(200);
    expect(await full.text()).toBe("verified large synthetic media");
    expect(full.headers.get("content-length")).toBe(String(object.byteLength));
    expect(full.headers.get("etag")).toBe(`"sha256:${oid}"`);
    expect(full.headers.get("x-content-sha256")).toBe(oid);
    expect(full.headers.get("x-file-sha")).toBe(gitBlobSha1(pointer));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const lfsRequest = fetchMock.mock.calls[1];
    expect(String(lfsRequest?.[0])).toContain("https://media.githubusercontent.com/media/acme/repo/");
    expect(String(lfsRequest?.[0])).toContain(`sha=${oid}`);
    expect(lfsRequest?.[1]).toMatchObject({ redirect: "error" });

    fetchMock.mockClear();
    const selected = object.subarray(2, 7);
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "raw.githubusercontent.com") return upstreamResponse(pointer);
      expect(new Headers(init?.headers).get("range")).toBe("bytes=2-6");
      return new Response(bodyBuffer(selected), {
        status: 206,
        headers: {
          "content-length": String(selected.byteLength),
          "content-range": `bytes 2-6/${object.byteLength}`,
          etag: `"${oid}"`,
        },
      });
    });
    const range = await getPublicMedia(request(tupleUrl(PUBLIC_MEDIA_URL, path), {
      headers: { Range: "bytes=2-6" },
    }));
    expect(range.status).toBe(206);
    expect(await range.text()).toBe(new TextDecoder().decode(selected));
    expect(range.headers.get("content-range")).toBe(`bytes 2-6/${object.byteLength}`);
    expect(range.headers.get("content-length")).toBe(String(selected.byteLength));
    expect(range.headers.get("etag")).toBe(`"sha256:${oid}"`);
    expect(range.headers.get("x-content-sha256")).toBe(sha256(selected));

    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "raw.githubusercontent.com") return upstreamResponse(pointer);
      return upstreamResponse(object, { etag: `"${"0".repeat(64)}"` });
    });
    const wrongOid = await getPublicMedia(request(tupleUrl(PUBLIC_MEDIA_URL, path)));
    expect(wrongOid.status).toBe(502);
    expect(errorCode(await wrongOid.json())).toBe("UPSTREAM_UNVERIFIED");

    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "raw.githubusercontent.com") return upstreamResponse(pointer);
      return new Response(bodyBuffer(selected), {
        status: 206,
        headers: {
          "content-length": String(selected.byteLength),
          "content-range": `bytes 1-5/${object.byteLength}`,
          etag: `"${oid}"`,
        },
      });
    });
    const wrongRangeMetadata = await getPublicMedia(request(tupleUrl(PUBLIC_MEDIA_URL, path), {
      headers: { Range: "bytes=2-6" },
    }));
    expect(wrongRangeMetadata.status).toBe(502);
    expect(errorCode(await wrongRangeMetadata.json())).toBe("UPSTREAM_UNVERIFIED");
  });

  it("rejects case-variant and malformed Git LFS v1 pointer-like content", async () => {
    const path = "media/malformed.mp4";
    const object = textBytes("pointer fixture target");
    const oid = sha256(object);
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${object.byteLength}\n`;
    const malformedPointers = [
      pointer.replace(/^version/, "VERSION"),
      pointer.replace(/^version/, "Version").replace("\noid ", "\noId "),
      pointer.replace("\noid ", "\nOID "),
      pointer.replace("oid sha256:", "oid SHA256:"),
      pointer.replace(`sha256:${oid}`, `sha256:${oid.toUpperCase()}`),
      pointer.replace("\nsize ", "\nSize "),
      pointer.replace("\nsize ", "\nsize many\n"),
      `${pointer}unexpected-trailing-data`,
    ];

    for (const malformed of malformedPointers) {
      const pointerBytes = textBytes(malformed);
      installIndexes([{ path, bytes: pointerBytes }]);
      mockLfsUpstream(pointerBytes, () => {
        throw new Error("malformed pointers must not request the LFS object");
      });
      fetchMock.mockClear();

      const response = await getPublicMedia(request(tupleUrl(PUBLIC_MEDIA_URL, path)));
      expect(response.status).toBe(502);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(errorCode(await response.json())).toBe("UPSTREAM_UNVERIFIED");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("returns common JSON 502 responses for full-object LFS OID and size mismatches", async () => {
    const path = "media/mismatch.mp4";
    const object = textBytes("full object with verified size");
    const oid = sha256(object);
    const pointer = textBytes(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${object.byteLength}\n`,
    );
    installIndexes([{ path, bytes: pointer }]);

    const mismatches: Array<{ body: Uint8Array; declaredSize: number }> = [
      { body: textBytes("X".repeat(object.byteLength)), declaredSize: object.byteLength },
      { body: object.subarray(0, object.byteLength - 1), declaredSize: object.byteLength },
      { body: object, declaredSize: object.byteLength + 1 },
    ];
    for (const mismatch of mismatches) {
      mockLfsUpstream(pointer, () => new Response(bodyBuffer(mismatch.body), {
        status: 200,
        headers: {
          "content-length": String(mismatch.declaredSize),
          etag: `"${oid}"`,
        },
      }));

      const response = await getPublicMedia(request(tupleUrl(PUBLIC_MEDIA_URL, path)));
      expect(response.status).toBe(502);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(errorCode(await response.json())).toBe("UPSTREAM_UNVERIFIED");
    }
  });

  it("cleans its isolated spool directory when full-object verification fails", async () => {
    const path = "media/spooled.mp4";
    const object = textBytes("small object for deterministic spool tests");
    const oid = sha256(object);
    const pointer = textBytes(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${object.byteLength}\n`,
    );
    installIndexes([{ path, bytes: pointer }]);
    const originalDirectories = await spoolDirectories();

    mockLfsUpstream(pointer, () => new Response(bodyBuffer(textBytes("wrong object bytes")), {
      status: 200,
      headers: {
        "content-length": String(object.byteLength),
        etag: `"${oid}"`,
      },
    }));
    const failed = await getPublicMedia(request(tupleUrl(PUBLIC_MEDIA_URL, path)));
    expect(failed.status).toBe(502);
    expect(errorCode(await failed.json())).toBe("UPSTREAM_UNVERIFIED");
    expect(await spoolDirectories()).toEqual(originalDirectories);
  });

  it("cleans its isolated spool directory when the response body is cancelled", async () => {
    const path = "media/cancelled.mp4";
    const object = textBytes("small object for deterministic spool tests");
    const oid = sha256(object);
    const pointer = textBytes(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${object.byteLength}\n`,
    );
    installIndexes([{ path, bytes: pointer }]);
    const originalDirectories = await spoolDirectories();
    mockLfsUpstream(pointer, () => upstreamResponse(object, { etag: `"${oid}"` }));
    const pending = await getPublicMedia(request(tupleUrl(PUBLIC_MEDIA_URL, path)));
    expect(await spoolDirectories()).toHaveLength(originalDirectories.length + 1);
    await pending.body?.cancel();
    expect(await spoolDirectories()).toEqual(originalDirectories);
  });

  it("cleans its isolated spool directory after a complete response is read", async () => {
    const path = "media/completed.mp4";
    const object = textBytes("small object for deterministic spool tests");
    const oid = sha256(object);
    const pointer = textBytes(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${object.byteLength}\n`,
    );
    installIndexes([{ path, bytes: pointer }]);
    const originalDirectories = await spoolDirectories();
    mockLfsUpstream(pointer, () => upstreamResponse(object, { etag: `"${oid}"` }));
    const completed = await getPublicMedia(request(tupleUrl(PUBLIC_MEDIA_URL, path)));
    expect(new Uint8Array(await completed.arrayBuffer())).toEqual(object);
    expect(await spoolDirectories()).toEqual(originalDirectories);
  });

  it("allows Range and If-Range in CORS preflight while rejecting unapproved headers", async () => {
    vi.stubEnv("CORS_ALLOWED_ORIGINS", "https://reader.test");
    const response = await publicMediaOptions(request(PUBLIC_MEDIA_URL, {
      method: "OPTIONS",
      headers: {
        Origin: "https://reader.test",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "range, if-range",
      },
    }));
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://reader.test");
    expect(response.headers.get("access-control-allow-headers")).toContain("range");
    expect(response.headers.get("access-control-allow-headers")).toContain("if-range");

    const forbidden = await publicContentOptions(request(PUBLIC_CONTENT_URL, {
      method: "OPTIONS",
      headers: {
        Origin: "https://reader.test",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "x-not-allowed",
      },
    }));
    expect(forbidden.status).toBe(403);
  });
});

describe("POST /api/v1/telemetry/page-view", () => {
  function pageView(body: string, headers: HeadersInit = {}): Promise<Response> {
    return postPageView(request("https://backend.test/api/v1/telemetry/page-view", {
      method: "POST",
      headers: { "content-type": "application/json", ...Object.fromEntries(new Headers(headers)) },
      body,
    }));
  }

  it("records only an exact allowlisted route and returns an empty 204", async () => {
    const response = await pageView(JSON.stringify({ route: "/developers" }));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(state.rpc).toHaveBeenCalledExactlyOnceWith(
      "record_website_page_view",
      { p_route: "/developers" },
    );
    expect(state.scopeCalls.at(-1)).toEqual([]);
  });

  it("rejects oversized, non-JSON, open-schema, unallowlisted and query-bearing requests before RPC", async () => {
    const tooLarge = await pageView(JSON.stringify({ route: "/", note: "x".repeat(1024) }));
    expect(tooLarge.status).toBe(413);
    expect(errorCode(await tooLarge.json())).toBe("PAYLOAD_TOO_LARGE");

    const wrongType = await pageView(JSON.stringify({ route: "/" }), {
      "content-type": "text/plain",
    });
    expect(wrongType.status).toBe(415);

    const extraProperty = await pageView(JSON.stringify({ route: "/", extra: true }));
    expect(extraProperty.status).toBe(400);
    expect(errorCode(await extraProperty.json())).toBe("BAD_REQUEST");

    const invalidRoute = await pageView(JSON.stringify({ route: "/science/private" }));
    expect(invalidRoute.status).toBe(400);

    const query = await postPageView(request(
      "https://backend.test/api/v1/telemetry/page-view?route=/",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ route: "/" }),
      },
    ));
    expect(query.status).toBe(400);
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it("returns a sanitized service error when the page-view RPC fails", async () => {
    state.rpc.mockResolvedValueOnce({ data: null, error: new Error("synthetic database detail") });
    const response = await pageView(JSON.stringify({ route: "/science" }));
    expect(response.status).toBe(503);
    expect(errorCode(await response.json())).toBe("SERVICE_UNAVAILABLE");
  });
});
