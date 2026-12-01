import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMe, getProgress, getSettings, putProgress, putSettings } from "@/lib/api-v1/user-data";
import { createClient, putAdminFeatureFlags } from "@/lib/api-v1/admin";
import { recordApiTelemetry } from "@/lib/api-v1/telemetry";

const state = vi.hoisted(() => ({
  tables: new Map<string, Map<string, Record<string, unknown>>>(),
  queries: [] as Array<{
    table: string;
    filters: Record<string, unknown>;
    mode: string;
    values: Record<string, unknown>;
  }>,
  failures: new Set<string>(),
  audit: vi.fn(),
  rpc: vi.fn(),
  authError: null as { status: number } | null,
  missingAuthUser: false,
}));

vi.mock("@/lib/auth/supabase-clients", () => ({
  getSupabaseServiceClient: () => ({
    auth: {
      admin: {
        getUserById: vi.fn(async (id: string) => ({
          data: state.missingAuthUser
            ? { user: null }
            : { user: { id, created_at: "2026-01-01T00:00:00.000Z", user_metadata: {} } },
          error: state.authError,
        })),
      },
    },
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      let mode = "select";
      let values: Record<string, unknown> = {};
      const rows = state.tables.get(table) ?? new Map<string, Record<string, unknown>>();
      state.tables.set(table, rows);
      const builder: Record<string, (...args: unknown[]) => unknown> = {};

      builder.select = () => builder;
      builder.eq = (column: unknown, value: unknown) => {
        if (typeof column === "string") filters[column] = value;
        return builder;
      };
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
      const execute = async () => {
        state.queries.push({ table, filters: { ...filters }, mode, values: { ...values } });
        if (state.failures.has(table)) return { data: null, error: { code: "XX000" } };
        const key = String(filters.user_id ?? values.user_id ?? "singleton");
        const current = rows.get(key);
        if (mode === "select") return { data: current ?? null, error: null };
        if (mode === "insert") {
          if (current) return { data: null, error: { code: "23505" } };
          rows.set(key, values);
          return { data: values, error: null };
        }
        if (mode === "update") {
          if (!current || (filters.revision && current.revision !== filters.revision)) {
            return { data: null, error: null };
          }
          const updated = { ...current, ...values };
          rows.set(key, updated);
          return { data: updated, error: null };
        }
        return { data: null, error: null };
      };
      builder.maybeSingle = execute;
      builder.single = execute;
      return builder;
    },
    rpc: state.rpc,
  }),
}));

vi.mock("@/lib/auth/audit", () => ({
  writeAuditEvent: state.audit,
}));

const USER_A = "2eb1df06-4b79-4b66-a240-826f73fda8a9";
const USER_B = "98bd5833-6edf-4b54-a1b0-cf9d1c4463a7";

function jsonRequest(
  value: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request("https://backend.test/api/v1/me/settings", {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(value),
  });
}

beforeEach(() => {
  state.tables.clear();
  state.queries.length = 0;
  state.failures.clear();
  state.audit.mockResolvedValue(undefined);
  state.rpc.mockResolvedValue({ data: null, error: null });
  state.authError = null;
  state.missingAuthUser = false;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("Phase E user-data ownership and preconditions", () => {
  it("distinguishes a missing account from Auth service failures", async () => {
    state.authError = { status: 404 };
    await expect(getMe(USER_A))
      .rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED" });

    state.authError = { status: 503 };
    await expect(getMe(USER_A))
      .rejects.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });

    state.authError = null;
    state.missingAuthUser = true;
    await expect(getMe(USER_A))
      .rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
  });

  it("initializes and reads progress only for the verified token subject", async () => {
    state.tables.set("api_user_progress", new Map([[USER_B, {
      user_id: USER_B,
      value: { resume: null, bookmarks: [], glossary: [] },
      revision: "user-b-revision",
    }]]));

    const response = await getProgress(
      new Request("https://backend.test/api/v1/me/progress"),
      USER_A,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("ETag")).toMatch(/^".+"$/);
    await expect(response.json()).resolves.toEqual({
      resume: null,
      bookmarks: [],
      glossary: [],
    });

    expect(state.queries.filter((query) => query.mode !== "insert")
      .every((query) => query.filters.user_id === USER_A)).toBe(true);
    expect(state.queries.find((query) => query.mode === "insert")?.values.user_id).toBe(USER_A);
    expect(state.tables.get("api_user_progress")?.has(USER_A)).toBe(true);
  });

  it("rejects a missing precondition and stale ETags without changing another user", async () => {
    state.tables.set("api_user_progress", new Map([[USER_B, {
      user_id: USER_B,
      value: { resume: null, bookmarks: [], glossary: [] },
      revision: "revision-b",
    }]]));

    await expect(putProgress(
      jsonRequest({ resume: null, bookmarks: [], glossary: [] }),
      USER_A,
    )).rejects.toMatchObject({ status: 428, code: "PRECONDITION_REQUIRED" });

    state.tables.get("api_user_progress")?.set(USER_A, {
      user_id: USER_A,
      value: { resume: null, bookmarks: [], glossary: [] },
      revision: "current-revision",
    });
    await expect(putProgress(
      jsonRequest(
        { resume: null, bookmarks: [], glossary: [] },
        { "if-match": '"stale-revision"' },
      ),
      USER_A,
    )).rejects.toMatchObject({ status: 412, code: "PRECONDITION_FAILED" });

    expect(state.tables.get("api_user_progress")?.get(USER_B)?.revision).toBe("revision-b");
    expect(state.queries.filter((query) => query.mode !== "insert")
      .every((query) => query.filters.user_id === USER_A)).toBe(true);
  });

  it("enforces progress body limits and strict schema validation", async () => {
    const oversized = new Request("https://backend.test/api/v1/me/progress", {
      method: "PUT",
      headers: { "content-type": "application/json", "if-none-match": "*" },
      body: `"${"x".repeat(64 * 1024)}"`,
    });
    await expect(putProgress(oversized, USER_A))
      .rejects.toMatchObject({ status: 413, code: "PAYLOAD_TOO_LARGE" });

    await expect(putProgress(
      jsonRequest(
        { resume: null, bookmarks: [], glossary: [], userId: USER_B },
        { "if-none-match": "*" },
      ),
      USER_A,
    )).rejects.toMatchObject({ status: 422, code: "VALIDATION_FAILED" });
    expect(state.tables.get("api_user_progress")).toBeUndefined();
  });

  it("does not turn a storage failure into a default state", async () => {
    state.failures.add("api_user_settings");
    await expect(getSettings(
      new Request("https://backend.test/api/v1/me/settings"),
      USER_A,
    )).rejects.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });
    expect(state.tables.get("api_user_settings")?.size).toBe(0);
  });

  it("replaces settings metadata with server time and ignores the required read-only timestamp", async () => {
    const response = await putSettings(jsonRequest({
      theme: "dark",
      fontScale: 1.25,
      reader: { lineWidth: "wide", showGlossary: false },
      updatedAt: "2026-01-15T12:00:00Z",
    }, { "if-none-match": "*" }), USER_A);

    expect(response.status).toBe(200);
    const saved = await response.json();
    expect(saved).toMatchObject({
      theme: "dark",
      fontScale: 1.25,
      reader: { lineWidth: "wide", showGlossary: false },
    });
    expect(saved.updatedAt).not.toBe("2026-01-15T12:00:00Z");
    expect(Number.isFinite(Date.parse(saved.updatedAt))).toBe(true);
    expect(state.tables.get("api_user_settings")?.get(USER_A)?.user_id).toBe(USER_A);
  });
});

describe("Phase E admin and telemetry boundaries", () => {
  it("rejects admin scope on public clients before calling the registry RPC", async () => {
    const request = new Request("https://backend.test/api/v1/admin/clients", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Public app",
        type: "first-party-public",
        scopes: ["admin:*"],
      }),
    });

    await expect(createClient(request, USER_A))
      .rejects.toMatchObject({ status: 422, code: "VALIDATION_FAILED" });
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it("records only bounded telemetry fields, never request bodies or IP headers", async () => {
    const request = new Request("https://backend.test/api/v1/me/settings", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.42",
      },
      body: JSON.stringify({ privateNote: "do not persist this" }),
    });
    const response = Response.json({
      error: {
        requestId: "2eb1df06-4b79-4b66-a240-826f73fda8a9",
        code: "VALIDATION_FAILED",
        message: "Invalid input",
      },
    }, { status: 422 });

    await recordApiTelemetry(request, response, "desktop-client");

    expect(state.rpc).toHaveBeenCalledWith("record_api_telemetry", expect.objectContaining({
      p_request_id: "2eb1df06-4b79-4b66-a240-826f73fda8a9",
      p_client_id: "desktop-client",
      p_operation_id: "putMySettings",
      p_status: 422,
      p_error_code: "VALIDATION_FAILED",
    }));
    const storedArguments = JSON.stringify(state.rpc.mock.calls[0]?.[1]);
    expect(storedArguments).not.toContain("do not persist this");
    expect(storedArguments).not.toContain("203.0.113.42");
    expect(storedArguments).not.toContain("Invalid input");
  });
});

describe("Phase E server-owned admin metadata", () => {
  it("requires published feature-flag metadata but stores verified admin and server time", async () => {
    state.tables.set("api_feature_flags", new Map([["singleton", {
      singleton: true,
      mdx_enabled: true,
      mdx_styled_rendering: false,
      minimum_client_version: "2.6.0",
      updated_at: "2026-01-01T00:00:00.000Z",
      updated_by: "system",
    }]]));

    const response = await putAdminFeatureFlags(
      jsonRequest({
        mdxEnabled: false,
        mdxStyledRendering: true,
        minimumClientVersion: "2.7.0",
        updatedAt: "2026-01-15T12:00:00Z",
        updatedBy: "caller-controlled",
      }),
      USER_A,
    );

    expect(response.status).toBe(200);
    const saved = await response.json();
    expect(saved.updatedBy).toBe(USER_A);
    expect(saved.updatedAt).not.toBe("2026-01-15T12:00:00Z");
    expect(saved.updatedAt).not.toBe("2026-01-01T00:00:00.000Z");
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({
      eventType: "feature-flags.updated",
      actorId: USER_A,
    }));
  });
});
