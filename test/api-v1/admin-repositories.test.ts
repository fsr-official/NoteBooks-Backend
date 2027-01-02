import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { ApiFailure, errorResponse } from "@/lib/api-v1/errors";
import { parseRepositoryCreate } from "@/lib/api-v1/admin-repositories";
import { requireAdminBearer } from "@/lib/auth/authorization";
import { GET as getRepositories, POST as postRepositories } from "@/app/api/v1/admin/repositories/route";
import { POST as rotateRepository } from "@/app/api/v1/admin/repositories/[id]/rotate/route";
import { POST as revokeRepository } from "@/app/api/v1/admin/repositories/[id]/revoke/route";

const state = vi.hoisted(() => ({
  repos: [] as Array<Record<string, unknown>>,
  failSelect: false,
  failInsert: false,
  audit: [] as string[],
}));

const now = "2026-01-01T00:00:00.000Z";

function repoRow(repoId: string, name: string, repoPath: string, branch: string, secret: string): Record<string, unknown> {
  return {
    id: repoId,
    repo_name: name,
    repo_path: repoPath,
    branch,
    webhook_secret: secret,
    enabled: true,
    last_synced_commit_sha: null,
    created_at: now,
    updated_at: now,
  };
}

vi.mock("@/lib/auth/supabase-clients", () => ({
  getSupabaseServiceClient: () => ({
    from: (_table: string) => {
      let mode = "select";
      let values: Record<string, unknown> = {};
      const filters: Record<string, unknown> = {};
      const builder: Record<string, unknown> = {};
      builder.select = () => builder;
      builder.eq = (column: unknown, value: unknown) => {
        filters[String(column)] = value;
        return builder;
      };
      builder.order = () => builder;
      builder.insert = (input: unknown) => {
        mode = "insert";
        values = input as Record<string, unknown>;
        return builder;
      };
      builder.update = (input: unknown) => {
        mode = "update";
        values = input as Record<string, unknown>;
        return builder;
      };
      builder.delete = () => {
        mode = "delete";
        return builder;
      };
      builder.limit = () => builder;
      const rows = () => state.repos.filter((row) => (
        Object.entries(filters).every(([column, value]) => row[column] === value)
      ));
      builder.maybeSingle = async () => {
        if (state.failSelect) return { data: null, error: { message: "db down" } };
        const row = rows()[0] ?? null;
        return { data: row, error: null };
      };
      builder.single = async () => {
        if (state.failSelect && mode !== "insert") return { data: null, error: { message: "db down" } };
        if (mode === "insert") {
          const dupe = state.repos.find((row) => row.repo_path === values.repo_path && row.branch === values.branch);
          if (dupe) return { data: null, error: { code: "23505", message: "unique violation" } };
          if (state.failInsert) return { data: null, error: { code: "55000", message: "insert failed" } };
          const row = repoRow(`id-${state.repos.length + 1}`, values.repo_name as string,
            values.repo_path as string, values.branch as string, values.webhook_secret as string);
          state.repos.push(row);
          return { data: row, error: null };
        }
        if (mode === "update") {
          const current = rows()[0];
          if (!current) return { data: null, error: { code: "PGRST116", message: "0 rows" } };
          Object.assign(current, values);
          return { data: current, error: null };
        }
        if (mode === "delete") {
          const current = rows()[0];
          if (!current) return { data: null, error: { code: "PGRST116", message: "0 rows" } };
          state.repos.splice(state.repos.indexOf(current), 1);
          return { data: { id: current.id }, error: null };
        }
        const row = rows()[0] ?? null;
        return { data: row, error: null };
      };
      builder.then = (...args: unknown[]) => {
        const resolve = args[0] as (value: unknown) => unknown;
        const reject = args[1] as ((reason: unknown) => unknown) | undefined;
        if (state.failSelect) {
          return Promise.resolve({ data: null, error: { message: "db down" } }).then(resolve, reject);
        }
        return Promise.resolve({ data: rows(), error: null }).then(resolve, reject);
      };
      return builder;
    },
  }),
}));

vi.mock("@/lib/auth/authorization", () => ({
  requireAdminBearer: vi.fn(async () => ({ id: ADMIN_ID })),
}));

vi.mock("@/lib/auth/public-route", () => ({
  withClientAuthentication: async (
    _request: Request,
    requiredScopes: unknown[],
    operation: (client: unknown) => Promise<Response>,
  ) => {
    state.audit.push(`client-auth scopes=${JSON.stringify(requiredScopes)}`);
    try {
      return await operation({ id: "server-client", type: "first-party-server", scopes: requiredScopes, enabled: true });
    } catch (error) {
      // Mirror production: withClientAuthentication converts ApiFailure to an error response.
      return errorResponse(error);
    }
  },
}));

const ADMIN_ID = "2eb1df06-4b79-4b66-a240-826f73fda8a9";

function expectInvalidInput(value: unknown) {
  try {
    parseRepositoryCreate(value);
    expect.unreachable("expected parseRepositoryCreate to throw");
  } catch (error) {
    expect(error).toBeInstanceOf(ApiFailure);
    expect((error as ApiFailure).code).toBe("VALIDATION_FAILED");
  }
}

function expectAdminAudit() {
  expect(state.audit).toContain("client-auth scopes=[\"admin:*\"]");
}

describe("parseRepositoryCreate", () => {
  it("accepts owner/name paths and trims inputs", () => {
    expect(parseRepositoryCreate({ name: "  NoteBooks-Backend  ", repo_path: "fsr-official/NoteBooks-Backend", branch: "main" }))
      .toEqual({ name: "NoteBooks-Backend", repo_path: "fsr-official/NoteBooks-Backend", branch: "main" });
  });

  it("defaults branch to main when omitted", () => {
    expect(parseRepositoryCreate({ name: "repo", repo_path: "fsr-official/NoteBooks-Backend" }).branch).toBe("main");
  });

  it.each([
    ["non-object", 42],
    ["empty branch", { name: "repo", repo_path: "fsr-official/NoteBooks-Backend", branch: "   " }],
    ["repo_path without slash", { name: "repo", repo_path: "plainname", branch: "main" }],
    ["trailing slash path", { name: "repo", repo_path: "fsr-official/NoteBooks-Backend/", branch: "main" }],
    ["unknown key", { name: "repo", repo_path: "fsr-official/NoteBooks-Backend", branch: "main", enabled: true }],
  ])("rejects %s", (_, value) => {
    expectInvalidInput(value);
  });
});

function requestRepository(method: "GET" | "POST", body?: unknown): Request {
  return new Request("https://backend.test/api/v1/admin/repositories", {
    method,
    headers: { "content-type": "application/json", "x-client-id": "server-client" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function requestRepoAction(repoId: string): Request {
  return new Request(`https://backend.test/api/v1/admin/repositories/${repoId}/rotate`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-client-id": "server-client" },
  });
}

async function seed(rows: Array<Record<string, unknown>>) {
  state.repos.push(...rows);
}

beforeEach(() => {
  state.repos.length = 0;
  state.failSelect = false;
  state.failInsert = false;
  state.audit.length = 0;
});

describe("/api/v1/admin/repositories", () => {
  afterEach(expectAdminAudit);
  describe("GET", () => {
    it("lists registered repositories without leaking webhook secrets", async () => {
      await seed([
        repoRow("r1", "NoteBooks-Backend", "fsr-official/NoteBooks-Backend", "main", "whsec_aaa"),
        repoRow("r2", "NoteBooks-Client", "fsr-official/NoteBooks-Client", "feature", "whsec_bbb"),
      ]);

      const response = await getRepositories(requestRepository("GET"));
      const payload = await response.json();

      expect(response.status).toBe(200);
      expect(payload.items).toHaveLength(2);
      expect(payload.items.map((item: unknown) => (item as Record<string, unknown>).id)).toEqual(["r1", "r2"]);
      expect(payload.items.some((item: unknown) => "webhook_secret" in (item as Record<string, unknown>))).toBe(false);
      expect(payload.page).toEqual({ nextCursor: null, limit: 2 });
      expect(payload.items[0]).toMatchObject({
        name: "NoteBooks-Backend",
        repo_path: "fsr-official/NoteBooks-Backend",
        branch: "main",
        enabled: true,
      });
    });

    it("returns 503 when the registry is unavailable", async () => {
      state.failSelect = true;
      const response = await getRepositories(requestRepository("GET"));
      expect(response.status).toBe(503);
      expect((await response.json()).error.code).toBe("SERVICE_UNAVAILABLE");
    });
  });

  describe("POST", () => {
    it("creates a registration and returns the webhook secret once", async () => {
      const response = await postRepositories(requestRepository("POST", {
        name: "NoteBooks-Backend",
        repo_path: "fsr-official/NoteBooks-Backend",
        branch: "main",
      }));

      expect(response.status).toBe(201);
      const payload = await response.json();
      expect(payload.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43,}$/);
      expect(payload.repo).toMatchObject({
        id: expect.any(String),
        name: "NoteBooks-Backend",
        repo_path: "fsr-official/NoteBooks-Backend",
        branch: "main",
        enabled: true,
      });
      const [created] = state.repos;
      expect(created.webhook_secret).toBe(payload.secret);
    });

    it("defaults branch to main when omitted", async () => {
      const response = await postRepositories(requestRepository("POST", {
        name: "NoteBooks-Backend",
        repo_path: "fsr-official/NoteBooks-Backend",
      }));

      expect(response.status).toBe(201);
      const [created] = state.repos;
      expect(created.branch).toBe("main");
    });

    it("rejects unknown keys", async () => {
      const response = await postRepositories(requestRepository("POST", {
        name: "NoteBooks-Backend",
        repo_path: "fsr-official/NoteBooks-Backend",
        branch: "main",
        enabled: false,
      }));
      expect(response.status).toBe(422);
      expect((await response.json()).error.code).toBe("VALIDATION_FAILED");
    });

    it.each([
      ["repo_path must be owner/name", { name: "x", repo_path: "plainname", branch: "main" }],
      ["empty name", { name: "", repo_path: "fsr-official/NoteBooks-Backend", branch: "main" }],
      ["long name", { name: "a".repeat(101), repo_path: "fsr-official/NoteBooks-Backend", branch: "main" }],
      ["bad branch", { name: "x", repo_path: "fsr-official/NoteBooks-Backend", branch: "feature/x" }],
      ["too few keys", { name: "x" }],
      ["too many keys", { name: "x", repo_path: "fsr-official/NoteBooks-Backend", branch: "main", extra: 1 }],
    ])("rejects invalid create body: %s", async (_, body) => {
      const response = await postRepositories(requestRepository("POST", body));
      expect(response.status).toBe(422);
      expect((await response.json()).error.code).toBe("VALIDATION_FAILED");
    });

    it("returns 409 when a registration for path+branch already exists", async () => {
      await seed([repoRow("r1", "existing", "fsr-official/NoteBooks-Backend", "main", "whsec_old")]);
      const response = await postRepositories(requestRepository("POST", {
        name: "NoteBooks-Backend",
        repo_path: "fsr-official/NoteBooks-Backend",
        branch: "main",
      }));
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("CONFLICT");
    });

    it("returns 503 on registry failure", async () => {
      state.failInsert = true;
      const response = await postRepositories(requestRepository("POST", {
        name: "NoteBooks-Backend",
        repo_path: "fsr-official/NoteBooks-Backend",
      }));
      expect(response.status).toBe(503);
      expect((await response.json()).error.code).toBe("SERVICE_UNAVAILABLE");
    });
  });
});

describe("/api/v1/admin/repositories/[id]/rotate", () => {
  afterEach(expectAdminAudit);
  it("rotates the webhook secret and returns it", async () => {
    await seed([repoRow("r1", "NoteBooks-Backend", "fsr-official/NoteBooks-Backend", "main", "whsec_old")]);
    const response = await rotateRepository(requestRepoAction("r1"), {
      params: Promise.resolve({ id: "r1" }),
    });

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.secret).toMatch(/^whsec_/);
    expect(payload.secret).not.toBe("whsec_old");
    expect(payload.repo_path).toBe("fsr-official/NoteBooks-Backend");
    const updated = state.repos.find((row) => row.id === "r1");
    expect(updated?.webhook_secret).toBe(payload.secret);
  });

  it("returns 404 for an unknown registration", async () => {
    const response = await rotateRepository(requestRepoAction("nope"), {
      params: Promise.resolve({ id: "nope" }),
    });
    expect(response.status).toBe(404);
    expect((await response.json()).error.code).toBe("NOT_FOUND");
  });

  it("returns 503 on registry failure", async () => {
    state.failSelect = true;
    const response = await rotateRepository(requestRepoAction("r1"), {
      params: Promise.resolve({ id: "r1" }),
    });
    expect(response.status).toBe(503);
  });

  it("requires the admin bearer flow", async () => {
    const mocked = vi.mocked(requireAdminBearer);
    mocked.mockRejectedValueOnce(new ApiFailure(403, "FORBIDDEN", "not an admin"));
    const response = await rotateRepository(requestRepoAction("r1"), {
      params: Promise.resolve({ id: "r1" }),
    });
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("FORBIDDEN");
  });
});

describe("/api/v1/admin/repositories/[id]/revoke", () => {
  afterEach(expectAdminAudit);
  it("revokes a registration", async () => {
    await seed([repoRow("r1", "NoteBooks-Backend", "fsr-official/NoteBooks-Backend", "main", "whsec_aaa")]);
    const response = await revokeRepository(requestRepoAction("r1"), {
      params: Promise.resolve({ id: "r1" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, id: "r1" });
    expect(state.repos).toHaveLength(0);
  });

  it("returns 404 for an unknown registration", async () => {
    const response = await revokeRepository(requestRepoAction("nope"), {
      params: Promise.resolve({ id: "nope" }),
    });
    expect(response.status).toBe(404);
  });

  it("returns 503 on registry failure", async () => {
    state.failSelect = true;
    const response = await revokeRepository(requestRepoAction("r1"), {
      params: Promise.resolve({ id: "r1" }),
    });
    expect(response.status).toBe(503);
  });
});
