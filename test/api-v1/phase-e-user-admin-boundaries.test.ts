import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMe, getProgress, getSettings, putProgress, putSettings } from "@/lib/api-v1/user-data";
import {
  createClient,
  listAudit,
  listErrors,
  listUsage,
  putAdminFeatureFlags,
  setClientControls,
} from "@/lib/api-v1/admin";
import { recordApiTelemetry } from "@/lib/api-v1/telemetry";
import { requireAdminBearer } from "@/lib/auth/authorization";
import type { ApiClientRecord } from "@/lib/auth/types";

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
  verifiedUserId: "2eb1df06-4b79-4b66-a240-826f73fda8a9",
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
  recordAuthFailure: vi.fn(async () => undefined),
}));

vi.mock("@/lib/auth/supabase-auth", () => ({
  verifySupabaseJwt: vi.fn(async () => ({ sub: state.verifiedUserId })),
}));

vi.mock("@/lib/auth/rate-limit", () => ({
  enforceUserRateLimit: vi.fn(async () => undefined),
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
  state.verifiedUserId = USER_A;
  state.tables.set("api_admin_users", new Map([[USER_A, { user_id: USER_A }]]));
});

afterEach(() => {
  vi.unstubAllEnvs();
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
  it("requires admin scope and a verified subject with Supabase admin membership", async () => {
    const request = new Request("https://backend.test/api/v1/admin/clients", {
      headers: { authorization: "Bearer synthetic.jwt.token" },
    });
    const adminClient: ApiClientRecord = {
      id: "server-admin",
      name: "Synthetic admin",
      type: "first-party-server",
      scopes: ["admin:*"],
      rateLimit: { requests: 120, windowSeconds: 60, burst: 30 },
      enabled: true,
    };

    await expect(requireAdminBearer(request, {
      ...adminClient,
      scopes: ["user:data"],
    })).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

    state.verifiedUserId = USER_B;
    await expect(requireAdminBearer(request, adminClient))
      .rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

    state.verifiedUserId = USER_A;
    await expect(requireAdminBearer(request, adminClient)).resolves.toEqual({ id: USER_A });
  });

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

  it("audits client disable, rate-limit changes, and explicit re-enable without restoring revoked keys", async () => {
    state.tables.set("api_clients", new Map([["singleton", {
      id: "desktop-client",
      name: "Desktop client",
      type: "first-party-server",
      scopes: ["read:catalog"],
      rate_limit_requests: 120,
      rate_limit_window_seconds: 60,
      rate_limit_burst: 30,
      enabled: true,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      last_seen_at: null,
    }]]));
    state.tables.set("api_client_keys", new Map([["key-1", {
      key_id: "key-1",
      status: "revoked",
    }]]));
    state.rpc.mockResolvedValue({ data: [], error: null });
    const disabled = await setClientControls(jsonRequest({
      enabled: false,
      rateLimit: { requests: 80, windowSeconds: 60, burst: 20 },
    }), "desktop-client", USER_A);

    expect(disabled.status).toBe(200);
    await expect(disabled.json()).resolves.toMatchObject({
      status: "disabled",
      rateLimit: { requests: 80, windowSeconds: 60, burst: 20 },
    });
    expect(state.audit.mock.calls.map(([event]) => event.eventType)).toEqual([
      "client.disabled",
      "rate-limit.updated",
    ]);

    const enabled = await setClientControls(jsonRequest({
      enabled: true,
      rateLimit: { requests: 80, windowSeconds: 60, burst: 20 },
    }), "desktop-client", USER_A);
    expect(enabled.status).toBe(200);
    await expect(enabled.json()).resolves.toMatchObject({ status: "active" });
    expect(state.audit.mock.calls.map(([event]) => event.eventType)).toEqual([
      "client.disabled",
      "rate-limit.updated",
      "client.enabled",
    ]);
    expect(state.tables.get("api_client_keys")?.get("key-1")?.status).toBe("revoked");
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

  it("paginates bounded usage telemetry from stored client aggregates", async () => {
    const from = new Date(Date.now() - 60 * 60 * 1_000).toISOString();
    const to = new Date(Date.now() - 1_000).toISOString();
    state.rpc
      .mockResolvedValueOnce({
        data: [
          { client_id: "client-alpha", request_count: 7, error_count: 2, status_counts: { "200": 5, "422": 2 } },
          { client_id: "client-bravo", request_count: 3, error_count: 0, status_counts: { "200": 3 } },
        ],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [
          { client_id: "client-bravo", request_count: 3, error_count: 0, status_counts: { "200": 3 } },
        ],
        error: null,
      });

    const first = await listUsage(new Request(
      `https://backend.test/api/v1/admin/usage?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&limit=1`,
    ));
    const firstPayload = await first.json();
    expect(firstPayload.items).toEqual([{
      clientId: "client-alpha",
      windowStart: from,
      windowEnd: to,
      requestCount: 7,
      errorCount: 2,
      statusCounts: { "200": 5, "422": 2 },
    }]);
    expect(firstPayload.page.nextCursor).toEqual(expect.any(String));

    const second = await listUsage(new Request(
      `https://backend.test/api/v1/admin/usage?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&limit=1&cursor=${encodeURIComponent(firstPayload.page.nextCursor)}`,
    ));
    await expect(second.json()).resolves.toMatchObject({
      items: [{ clientId: "client-bravo", requestCount: 3, errorCount: 0 }],
      page: { nextCursor: null, limit: 1 },
    });
    expect(state.rpc).toHaveBeenNthCalledWith(1, "get_api_usage_page", {
      p_from: from,
      p_to: to,
      p_after_client_id: null,
      p_limit: 2,
    });
    expect(state.rpc).toHaveBeenNthCalledWith(2, "get_api_usage_page", {
      p_from: from,
      p_to: to,
      p_after_client_id: "client-alpha",
      p_limit: 2,
    });
  });

  it("uses timestamp plus identifier cursors for newest-first error pages", async () => {
    const occurredAt = "2026-12-01T04:00:00.000Z";
    const newest = {
      request_id: "ffffffff-ffff-4fff-bfff-fffffffffff3",
      occurred_at: occurredAt,
      code: "VALIDATION_FAILED",
      status: 422,
      operation_id: "putMySettings",
      client_id: "desktop-client",
    };
    const next = {
      ...newest,
      request_id: "ffffffff-ffff-4fff-bfff-fffffffffff2",
    };
    const older = {
      ...newest,
      request_id: "ffffffff-ffff-4fff-bfff-fffffffffff1",
      occurred_at: "2026-12-01T03:59:59.000Z",
    };
    state.rpc
      .mockResolvedValueOnce({ data: [newest, next], error: null })
      .mockResolvedValueOnce({ data: [next, older], error: null });

    const first = await listErrors(new Request(
      "https://backend.test/api/v1/admin/errors?limit=1",
    ));
    const firstPayload = await first.json();
    expect(firstPayload.items).toMatchObject([{ requestId: newest.request_id }]);
    const cursor = firstPayload.page.nextCursor as string;
    const second = await listErrors(new Request(
      `https://backend.test/api/v1/admin/errors?limit=1&cursor=${cursor}`,
    ));

    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toMatchObject({
      items: [{ requestId: next.request_id }],
    });
    expect(state.rpc).toHaveBeenNthCalledWith(2, "get_api_error_page", {
      p_after_occurred_at: occurredAt,
      p_after_request_id: newest.request_id,
      p_limit: 2,
    });
  });

  it("uses timestamp plus identifier cursors for append-only audit pages", async () => {
    const createdAt = "2026-12-01T04:00:00.000Z";
    const newest = {
      id: "ffffffff-ffff-4fff-bfff-fffffffffff3",
      event_type: "client.created",
      actor_id: USER_A,
      client_id: "desktop-client",
      target_id: "desktop-client",
      outcome: "success",
      request_id: null,
      created_at: createdAt,
    };
    const next = {
      ...newest,
      id: "ffffffff-ffff-4fff-bfff-fffffffffff2",
    };
    const older = {
      ...newest,
      id: "ffffffff-ffff-4fff-bfff-fffffffffff1",
      created_at: "2026-12-01T03:59:59.000Z",
    };
    state.rpc
      .mockResolvedValueOnce({ data: [newest, next], error: null })
      .mockResolvedValueOnce({ data: [next, older], error: null });

    const first = await listAudit(new Request(
      "https://backend.test/api/v1/admin/audit?limit=1",
    ));
    const firstPayload = await first.json();
    expect(firstPayload.items).toMatchObject([{ id: newest.id }]);
    const cursor = firstPayload.page.nextCursor as string;
    const second = await listAudit(new Request(
      `https://backend.test/api/v1/admin/audit?limit=1&cursor=${cursor}`,
    ));

    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toMatchObject({
      items: [{ id: next.id }],
    });
    expect(state.rpc).toHaveBeenNthCalledWith(2, "get_api_audit_page", {
      p_after_created_at: createdAt,
      p_after_id: newest.id,
      p_limit: 2,
    });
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

  it("accepts SemVer prereleases through the contract's 64-character maximum", async () => {
    state.tables.set("api_feature_flags", new Map([["singleton", {
      singleton: true,
      mdx_enabled: true,
      mdx_styled_rendering: false,
      minimum_client_version: "2.6.0",
      updated_at: "2026-01-01T00:00:00.000Z",
      updated_by: "system",
    }]]));
    const validBody = {
      mdxEnabled: true,
      mdxStyledRendering: false,
      updatedAt: "2026-01-15T12:00:00Z",
      updatedBy: "caller-controlled",
    };

    const prerelease = await putAdminFeatureFlags(jsonRequest({
      ...validBody,
      minimumClientVersion: "3.1.0-rc.1",
    }), USER_A);
    expect(prerelease.status).toBe(200);
    await expect(prerelease.json()).resolves.toMatchObject({
      minimumClientVersion: "3.1.0-rc.1",
    });

    const maximumLength = `1.2.3-${"a".repeat(58)}`;
    expect(maximumLength).toHaveLength(64);
    const maximum = await putAdminFeatureFlags(jsonRequest({
      ...validBody,
      minimumClientVersion: maximumLength,
    }), USER_A);
    expect(maximum.status).toBe(200);

    await expect(putAdminFeatureFlags(jsonRequest({
      ...validBody,
      minimumClientVersion: `1.2.3-${"a".repeat(59)}`,
    }), USER_A)).rejects.toMatchObject({
      status: 422,
      code: "VALIDATION_FAILED",
    });
  });
});
