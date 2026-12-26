import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const supabaseState = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  error: null as unknown,
  callCount: 0,
}));

const redisState = vi.hoisted(() => ({
  store: new Map<string, string>(),
  setCalls: [] as Array<{ key: string; value: string }>,
}));

const upstreamBodies = new Map<string, unknown>();

vi.mock("@/lib/auth/supabase-clients", () => ({
  getSupabaseServiceClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => {
          supabaseState.callCount += 1;
          return Promise.resolve({ data: supabaseState.rows, error: supabaseState.error });
        },
      }),
    }),
  }),
}));

vi.mock("@/lib/api-v1/redis", () => ({
  getRedisClient: () => ({
    async get(key: string): Promise<string | null> {
      return redisState.store.get(key) ?? null;
    },
    async set(key: string, value: string): Promise<"OK"> {
      redisState.setCalls.push({ key, value });
      redisState.store.set(key, value);
      return "OK";
    },
  }),
}));

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const body = upstreamBodies.get(String(input));
    if (body === undefined) {
      return new Response(null, { status: 404 });
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  upstreamBodies.clear();
  supabaseState.rows = [];
  supabaseState.error = null;
  supabaseState.callCount = 0;
  redisState.store.clear();
  redisState.setCalls = [];
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
  process.env.KV_REST_API_URL = "https://example.upstash.io";
  process.env.KV_REST_API_TOKEN = "redis-token";
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const enabledRepo = {
  id: "r1",
  owner: "acme",
  repo: "repo",
  branch: "main",
  class_or_stream: "science",
  lfs: false,
  mdx_styled_rendering: false,
  last_synced_commit_sha: null,
};

function filesJson(files: Array<{ path: string; sha?: string | null }>) {
  return {
    type: "folder",
    name: "repo",
    children: files.map(({ path, sha }) => ({
      type: "file",
      path,
      name: path.split("/").at(-1)!,
      sha: sha ?? null,
    })),
  };
}

function upstream(url: string, body: unknown) {
  upstreamBodies.set(url, body);
}

describe("rebuildManifests", () => {
  it("rebuilds a single group manifest and the repository index", async () => {
    supabaseState.rows = [enabledRepo];
    upstream(
      "https://raw.githubusercontent.com/acme/repo/main/files.json",
      filesJson([{ path: "notes/one.md", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]),
    );

    const { rebuildManifests } = await import("@/lib/manifest-rebuild");
    const report = await rebuildManifests();

    expect(report.ok).toBe(true);
    expect(report.groups.science).toBe("rebuilt");
    expect(report.repositoriesIndex).toBe("rebuilt");
    expect(report.errors).toEqual([]);
    expect(
      redisState.store.get("notebooks:public-index:v1:science-tree:json"),
    ).toBeTruthy();
    expect(
      redisState.store.get("notebooks:public-index:v1:science-tree:jsonl"),
    ).toBeTruthy();
    expect(
      redisState.store.get("notebooks:public-index:v1:github_repositories:json"),
    ).toBeTruthy();
    expect(supabaseState.callCount).toBe(1);
  });

  it("skips html files when mdx_styled_rendering is false", async () => {
    supabaseState.rows = [{ ...enabledRepo, mdx_styled_rendering: false }];
    upstream(
      "https://raw.githubusercontent.com/acme/repo/main/files.json",
      filesJson([{ path: "index.html", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]),
    );

    const { rebuildManifests } = await import("@/lib/manifest-rebuild");
    const report = await rebuildManifests();

    expect(report.ok).toBe(true);
    expect(report.groups.science).toBe("rebuilt");
    const json = redisState.store.get("notebooks:public-index:v1:science-tree:json")!;
    const parsed = JSON.parse(json);
    expect(Object.keys(parsed.entries)).toEqual([]);
  });

  it("keeps html files when mdx_styled_rendering is true", async () => {
    supabaseState.rows = [{ ...enabledRepo, mdx_styled_rendering: true }];
    upstream(
      "https://raw.githubusercontent.com/acme/repo/main/files.json",
      filesJson([{ path: "index.html", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]),
    );

    const { rebuildManifests } = await import("@/lib/manifest-rebuild");
    const report = await rebuildManifests();

    expect(report.ok).toBe(true);
    const json = redisState.store.get("notebooks:public-index:v1:science-tree:json")!;
    const parsed = JSON.parse(json);
    expect(Object.keys(parsed.entries)).toHaveLength(1);
  });

  it("marks a group failed and keeps the last-good manifest when GitHub fetch fails", async () => {
    supabaseState.rows = [enabledRepo];
    // No upstream registered for files.json -> fetch returns 404.

    const { rebuildManifests } = await import("@/lib/manifest-rebuild");
    const report = await rebuildManifests();

    expect(report.ok).toBe(false);
    expect(report.groups.science).toBe("failed");
    expect(report.errors.some((e) => e.includes("acme/repo"))).toBe(true);
    expect(redisState.store.get("notebooks:public-index:v1:science-tree:json")).toBeUndefined();
  });

  it("builds the repository index even when groups have no files", async () => {
    supabaseState.rows = [enabledRepo];
    upstream(
      "https://raw.githubusercontent.com/acme/repo/main/files.json",
      filesJson([]),
    );

    const { rebuildManifests } = await import("@/lib/manifest-rebuild");
    const report = await rebuildManifests();

    expect(report.ok).toBe(true);
    expect(report.repositoriesIndex).toBe("rebuilt");
  });

  it("backfills missing shas from the git tree", async () => {
    supabaseState.rows = [{ ...enabledRepo, last_synced_commit_sha: "abc123" }];
    upstream(
      "https://raw.githubusercontent.com/acme/repo/abc123/files.json",
      filesJson([{ path: "notes/one.md", sha: null }]),
    );
    upstream(
      "https://api.github.com/repos/acme/repo/git/trees/abc123?recursive=1",
      { tree: [{ path: "notes/one.md", type: "blob", sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }] },
    );

    const { rebuildManifests } = await import("@/lib/manifest-rebuild");
    const report = await rebuildManifests();

    expect(report.ok).toBe(true);
    const json = JSON.parse(redisState.store.get("notebooks:public-index:v1:science-tree:json")!);
    const entries = Object.values(json.entries);
    expect(entries).toHaveLength(1);
    expect((entries[0] as Record<string, unknown>).fileSha).toBe(
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    );
  });

  it("fails when the git tree is truncated", async () => {
    supabaseState.rows = [enabledRepo];
    upstream(
      "https://raw.githubusercontent.com/acme/repo/main/files.json",
      filesJson([{ path: "notes/one.md", sha: null }]),
    );
    upstream(
      "https://api.github.com/repos/acme/repo/git/trees/main?recursive=1",
      { tree: [], truncated: true },
    );

    const { rebuildManifests } = await import("@/lib/manifest-rebuild");
    const report = await rebuildManifests();

    expect(report.ok).toBe(false);
    expect(report.groups.science).toBe("failed");
    expect(report.errors.some((e) => e.includes("truncated"))).toBe(true);
  });

  it("rejects paths that escape the repository root", async () => {
    supabaseState.rows = [enabledRepo];
    upstream(
      "https://raw.githubusercontent.com/acme/repo/main/files.json",
      filesJson([{ path: "../../etc/passwd", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]),
    );

    const { rebuildManifests } = await import("@/lib/manifest-rebuild");
    const report = await rebuildManifests();

    expect(report.ok).toBe(false);
    expect(report.groups.science).toBe("failed");
    expect(report.errors.some((e) => e.includes("escapes repository root"))).toBe(true);
  });

  it("handles supabase failure", async () => {
    supabaseState.error = new Error("db down");
    upstream(
      "https://raw.githubusercontent.com/acme/repo/main/files.json",
      filesJson([]),
    );

    const { rebuildManifests } = await import("@/lib/manifest-rebuild");
    await expect(rebuildManifests()).rejects.toThrow(
      /Failed to load enabled repositories/,
    );
  });

  it("deduplicates the same repo/branch across groups", async () => {
    supabaseState.rows = [
      { ...enabledRepo, class_or_stream: "science" },
      { ...enabledRepo, id: "r2", class_or_stream: "humanities" },
    ];
    upstream(
      "https://raw.githubusercontent.com/acme/repo/main/files.json",
      filesJson([{ path: "notes/one.md", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]),
    );

    const { rebuildManifests } = await import("@/lib/manifest-rebuild");
    const report = await rebuildManifests();

    expect(report.ok).toBe(true);
    expect(report.groups.science).toBe("rebuilt");
    expect(report.groups.humanities).toBe("rebuilt");
    const science = JSON.parse(redisState.store.get("notebooks:public-index:v1:science-tree:json")!);
    const humanities = JSON.parse(redisState.store.get("notebooks:public-index:v1:humanities-tree:json")!);
    expect(Object.keys(science.entries)).toHaveLength(1);
    expect(Object.keys(humanities.entries)).toHaveLength(0);
  });
});
