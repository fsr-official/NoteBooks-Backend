import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/v1/public-mdx/route";
import { gitBlobSha1 } from "@/lib/api-v1/public-reader";
import { assertRenderedHtmlSize } from "@/lib/api-v1/public-mdx";
import { ApiFailure } from "@/lib/api-v1/errors";
import { recordApiTelemetry } from "@/lib/api-v1/telemetry";

const state = vi.hoisted(() => ({
  readJson: vi.fn(),
  getFeatureFlags: vi.fn(),
  getSupabaseServiceClient: vi.fn(),
  rpc: vi.fn(),
  scopeCalls: [] as string[][],
}));

vi.mock("@/lib/api-v1/redis", () => ({
  readJson: state.readJson,
}));

vi.mock("@/lib/api-v1/feature-flags", () => ({
  getFeatureFlags: state.getFeatureFlags,
}));

vi.mock("@/lib/auth/supabase-clients", () => ({
  getSupabaseServiceClient: state.getSupabaseServiceClient,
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

const REPOSITORY = "acme/repo";
const REPOSITORY_INDEX_KEY = "notebooks:public-index:v1:github_repositories:json";
const TREE_INDEX_KEY = "notebooks:public-index:v1:science-tree:json";
const sourceText = "# Hello\n\nA rendered note.";
const repositoryRecord = {
  branch: "main",
  classOrStream: "science",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
  id: "acme-repo",
  lfs: false,
  mdxStyledRendering: true,
  name: "Synthetic Repository",
  owner: "acme",
  pages: true,
  priority: null,
  repoName: "repo",
  root: "",
};

let fetchMock: ReturnType<typeof vi.fn>;
let sourceBytes: Uint8Array;
let originalTrustedRepositories: string | undefined;

function installIndexes(
  path = "notes/guide.mdx",
  indexedSha = gitBlobSha1(sourceBytes),
): void {
  state.readJson.mockImplementation(async (key: string) => {
    if (key === REPOSITORY_INDEX_KEY) {
      return {
        schemaVersion: 1,
        entries: { [REPOSITORY]: repositoryRecord },
      };
    }
    if (key === TREE_INDEX_KEY) {
      return {
        schemaVersion: 1,
        entries: {
          [`${REPOSITORY}/${path}`]: {
            branch: "main",
            commitSha: null,
            fileName: path.split("/").at(-1),
            filePath: path,
            fileSha: indexedSha,
            repository: REPOSITORY,
            repositoryId: "acme-repo",
            root: "",
          },
        },
      };
    }
    throw new Error(`Unexpected index key: ${key}`);
  });
}

function request(path = "notes/guide.mdx", suffix = ""): Request {
  return new Request(
    `https://backend.test/api/v1/public-mdx?owner=acme&repo=repo&path=${encodeURIComponent(path)}${suffix}`,
  );
}

function mockSourceResponse(bytes = sourceBytes): Response {
  const body = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(body).set(bytes);
  return new Response(body, { status: 200 });
}

async function errorPayload(response: Response): Promise<{ error: { code: string } }> {
  return await response.json() as { error: { code: string } };
}

describe("GET /api/v1/public-mdx", () => {
  beforeEach(() => {
    sourceBytes = new TextEncoder().encode(sourceText);
    originalTrustedRepositories = process.env.TRUSTED_MDX_REPOSITORIES;
    process.env.TRUSTED_MDX_REPOSITORIES = "acme/repo";
    state.scopeCalls.length = 0;
    state.readJson.mockReset();
    state.getFeatureFlags.mockReset().mockResolvedValue({ mdxEnabled: true });
    state.rpc.mockReset().mockResolvedValue({ error: null });
    state.getSupabaseServiceClient.mockReset().mockReturnValue({ rpc: state.rpc });
    installIndexes();
    fetchMock = vi.fn().mockResolvedValue(mockSourceResponse());
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalTrustedRepositories === undefined) delete process.env.TRUSTED_MDX_REPOSITORIES;
    else process.env.TRUSTED_MDX_REPOSITORIES = originalTrustedRepositories;
  });

  it("renders an indexed MDX document and returns its verified provenance", async () => {
    const response = await GET(request());
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-file-sha")).toBe(gitBlobSha1(sourceBytes));
    expect(response.headers.get("x-repository")).toBe(REPOSITORY);
    expect(response.headers.get("x-repository-branch")).toBe("main");
    expect(response.headers.get("x-repository-commit-sha")).toBe(repositoryRecord.commitSha);
    expect(payload).toMatchObject({
      schemaVersion: 1,
      owner: "acme",
      repo: "repo",
      path: "notes/guide.mdx",
      branch: "main",
      commitSha: repositoryRecord.commitSha,
      fileSha: gitBlobSha1(sourceBytes),
      source: sourceText,
      tree: [{
        id: "hello",
        number: "1",
        title: "Hello",
        level: 1,
        children: [],
      }],
      searchIndex: [
        { sectionId: "hello", blockId: "hello-heading", text: "Hello" },
        { sectionId: "hello", blockId: "hello-block-1", text: "A rendered note." },
      ],
      figures: [],
    });
    expect(Object.keys(payload).sort()).toEqual([
      "branch",
      "commitSha",
      "figures",
      "fileSha",
      "html",
      "owner",
      "path",
      "repo",
      "schemaVersion",
      "searchIndex",
      "source",
      "tree",
    ]);
    expect(payload.html).toContain('id="hello"');
    expect(payload.html).toContain("A rendered note.");
    expect(payload.searchIndex).toContainEqual({
      sectionId: "hello",
      blockId: "hello-heading",
      text: "Hello",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(state.scopeCalls).toEqual([["read:notes"]]);
  });

  it("records the public MDX route with its OpenAPI telemetry operation ID", async () => {
    await recordApiTelemetry(request(), new Response(null, { status: 204 }), "client-123");

    expect(state.rpc).toHaveBeenCalledWith(
      "record_api_telemetry",
      expect.objectContaining({ p_operation_id: "renderIndexedPublicMdx" }),
    );
  });

  it("returns 204 without fetching when either rendering flag is disabled", async () => {
    state.getFeatureFlags.mockResolvedValue({ mdxEnabled: false });
    const globallyDisabled = await GET(request());
    expect(globallyDisabled.status).toBe(204);
    expect(globallyDisabled.headers.get("cache-control")).toBe("no-store");
    expect(fetchMock).not.toHaveBeenCalled();

    state.getFeatureFlags.mockResolvedValue({ mdxEnabled: true });
    repositoryRecord.mdxStyledRendering = false;
    const repositoryDisabled = await GET(request());
    expect(repositoryDisabled.status).toBe(204);
    expect(state.getFeatureFlags).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    repositoryRecord.mdxStyledRendering = true;
  });

  it("rejects untrusted repositories before fetching or executing their source", async () => {
    process.env.TRUSTED_MDX_REPOSITORIES = "other/repo";
    const response = await GET(request());

    expect(response.status).toBe(403);
    expect(await errorPayload(response)).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires an exact query tuple and an indexed MDX path", async () => {
    const duplicate = await GET(request("notes/guide.mdx", "&owner=acme"));
    expect(duplicate.status).toBe(400);

    const unsupportedParameter = await GET(request("notes/guide.mdx", "&format=html"));
    expect(unsupportedParameter.status).toBe(400);

    const caseMismatch = await GET(new Request(
      "https://backend.test/api/v1/public-mdx?owner=acme&repo=repo&path=notes/Guide.mdx",
    ));
    expect(caseMismatch.status).toBe(404);

    const unsupported = await GET(request("notes/guide.md"));
    expect(unsupported.status).toBe(415);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects upstream bytes that do not match the indexed Git blob SHA-1", async () => {
    installIndexes("notes/guide.mdx", "0".repeat(40));
    const response = await GET(request());

    expect(response.status).toBe(502);
    expect(await errorPayload(response)).toMatchObject({ error: { code: "UPSTREAM_UNVERIFIED" } });
  });

  it("returns a bounded 413 response for oversized source", async () => {
    fetchMock.mockResolvedValue(new Response(null, {
      status: 200,
      headers: { "content-length": String(2 * 1024 * 1024 + 1) },
    }));
    const response = await GET(request());

    expect(response.status).toBe(413);
    expect(await errorPayload(response)).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });

    fetchMock.mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
        controller.close();
      },
    })));
    const streamedResponse = await GET(request());
    expect(streamedResponse.status).toBe(413);
    expect(await errorPayload(streamedResponse)).toMatchObject({
      error: { code: "PAYLOAD_TOO_LARGE" },
    });
  });

  it("rejects rendered HTML beyond the 8 MiB output limit", async () => {
    expect(() => assertRenderedHtmlSize("x".repeat(8 * 1024 * 1024)))
      .not.toThrow();
    try {
      assertRenderedHtmlSize("x".repeat(8 * 1024 * 1024 + 1));
      throw new Error("Oversized rendered HTML was accepted.");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiFailure);
      expect(error).toMatchObject({ status: 413, code: "PAYLOAD_TOO_LARGE" });
    }

    sourceBytes = new TextEncoder().encode(`# Large\n\n${"&".repeat(1_700_000)}`);
    installIndexes();
    fetchMock.mockResolvedValue(mockSourceResponse());
    const response = await GET(request());
    expect(response.status).toBe(413);
    expect(await errorPayload(response)).toMatchObject({
      error: { code: "PAYLOAD_TOO_LARGE" },
    });
  }, 30_000);

  it("rejects MDX imports, exports, compile errors, and oversized reader metadata with 422", async () => {
    const invalidSources = [
      'import Foo from "foo";\n<Foo />',
      "export const example = true;\n\n# Export",
      "# Unclosed component\n\n<Callout>",
    ];
    for (const invalidSource of invalidSources) {
      sourceBytes = new TextEncoder().encode(invalidSource);
      installIndexes();
      fetchMock.mockResolvedValue(mockSourceResponse());
      const response = await GET(request());
      expect(response.status).toBe(422);
      expect(await errorPayload(response)).toMatchObject({
        error: { code: "VALIDATION_FAILED" },
      });
    }

    const longHeading = `# ${"a".repeat(513)}`;
    sourceBytes = new TextEncoder().encode(longHeading);
    installIndexes();
    fetchMock.mockResolvedValue(mockSourceResponse());
    const metadataFailure = await GET(request());
    expect(metadataFailure.status).toBe(422);
  });
});
