import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getPublicLinks } from "@/app/api/v1/public-indexes/[group]/links/route";

const state = vi.hoisted(() => ({
  cache: new Map<string, unknown>(),
  readJson: vi.fn(),
  scopeCalls: [] as string[][],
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

const REPOSITORY = "acme/repo";
const OWNER = "acme";
const REPO = "repo";
const GROUP = "science";
const TREE_INDEX_KEY = `notebooks:public-index:v1:${GROUP}-tree:json`;

const repositoryRecord = {
  branch: "main",
  classOrStream: GROUP,
  commitSha: null,
  id: "acme-repo",
  lfs: false,
  mdxStyledRendering: true,
  name: "Synthetic Repository",
  owner: OWNER,
  pages: true,
  priority: null,
  repoName: REPO,
  root: "",
};

function fileRecord(path: string, commitSha: string | null = null): Record<string, unknown> {
  const sha = commitSha ?? "0123456789abcdef0123456789abcdef01234567";
  return {
    branch: "main",
    commitSha,
    fileName: path.split("/").at(-1),
    filePath: path,
    fileSha: sha,
    repository: REPOSITORY,
    repositoryId: "acme-repo",
    root: "",
  };
}

function installIndexes(files: Array<{ path: string; commitSha?: string | null }> = []): void {
  state.cache.set(TREE_INDEX_KEY, {
    schemaVersion: 1,
    entries: Object.fromEntries(
      files.map(({ path, commitSha }) => [
        `${REPOSITORY}/${path}`,
        fileRecord(path, commitSha),
      ]),
    ),
  });
}

function request(url: string): Request {
  return new Request(url, { headers: { accept: "application/json" } });
}

describe("public-file-links v1", () => {
  beforeEach(() => {
    state.cache.clear();
    state.scopeCalls.length = 0;
    state.readJson.mockReset().mockImplementation(
      async (key: string) => state.cache.get(key) ?? null,
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("serves indexed file entries decorated with GitHub URLs", async () => {
    installIndexes([
      { path: "notes/guide.md", commitSha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2" },
      { path: "notes/glossary.mdx", commitSha: null },
    ]);

    const response = await getPublicLinks(
      request(`https://backend.test/api/v1/public-indexes/${GROUP}/links`),
      { params: Promise.resolve({ group: GROUP }) },
    );

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.schemaVersion).toBe(1);
    expect(payload.entries[`${REPOSITORY}/notes/guide.md`]).toMatchObject({
      repository: REPOSITORY,
      filePath: "notes/guide.md",
      ref: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      rawUrl: `https://raw.githubusercontent.com/${OWNER}/${REPO}/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2/notes/guide.md`,
      blobUrl: `https://github.com/${OWNER}/${REPO}/blob/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2/notes/guide.md`,
    });
    expect(payload.entries[`${REPOSITORY}/notes/glossary.mdx`]).toMatchObject({
      ref: "main",
      rawUrl: `https://raw.githubusercontent.com/${OWNER}/${REPO}/main/notes/glossary.mdx`,
      blobUrl: `https://github.com/${OWNER}/${REPO}/blob/main/notes/glossary.mdx`,
    });
    expect(state.scopeCalls.at(-1)).toEqual(["read:catalog"]);
    expect(state.readJson).toHaveBeenLastCalledWith(TREE_INDEX_KEY);
  });

  it("returns an empty index for a valid group with no entries", async () => {
    state.cache.set(TREE_INDEX_KEY, { schemaVersion: 1, entries: {} });

    const response = await getPublicLinks(
      request(`https://backend.test/api/v1/public-indexes/${GROUP}/links`),
      { params: Promise.resolve({ group: GROUP }) },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ schemaVersion: 1, entries: {} });
  });

  it("rejects unknown tree groups", async () => {
    const response = await getPublicLinks(
      request("https://backend.test/api/v1/public-indexes/unknown/links"),
      { params: Promise.resolve({ group: "unknown" }) },
    );

    expect(response.status).toBe(400);
    const payload = await response.json();
    expect((payload as Record<string, unknown>).error).toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(state.readJson).not.toHaveBeenCalledWith(
      "notebooks:public-index:v1:unknown-tree:json",
    );
  });

  it("rejects malformed tree indexes instead of returning bad links", async () => {
    state.cache.set(TREE_INDEX_KEY, { schemaVersion: 2, entries: {} });

    const response = await getPublicLinks(
      request(`https://backend.test/api/v1/public-indexes/${GROUP}/links`),
      { params: Promise.resolve({ group: GROUP }) },
    );

    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("fails closed when the index is unavailable", async () => {
    state.cache.set(TREE_INDEX_KEY, null);

    const response = await getPublicLinks(
      request(`https://backend.test/api/v1/public-indexes/${GROUP}/links`),
      { params: Promise.resolve({ group: GROUP }) },
    );

    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("SERVICE_UNAVAILABLE");
  });
});
