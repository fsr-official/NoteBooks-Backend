import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { revokeSigningKey } from "@/lib/auth/key-revocation";

const revocationState = vi.hoisted(() => ({
  lookupResult: {
    data: null as {
      client_id: string;
      key_id: string;
      status: string;
      revoked_at: string | null;
    } | null,
    error: null as unknown,
  },
  updateResult: {
    data: {
      client_id: "server-client",
      key_id: "server-key-1",
      status: "revoked",
      revoked_at: "2026-11-30T12:00:00.000Z",
    } as {
      client_id: string;
      key_id: string;
      status: string;
      revoked_at: string | null;
    } | null,
    error: null as unknown,
  },
  lookupError: null as unknown,
  updateError: null as unknown,
  denylistError: null as unknown,
  auditError: null as unknown,
  operations: [] as string[],
  updateValues: null as Record<string, unknown> | null,
  queryFilters: [] as Array<[string, string]>,
  auditEvents: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/auth/supabase-clients", () => ({
  getSupabaseServiceClient: () => ({
    from: (table: string) => {
      let isUpdate = false;
      const builder = {
        select: vi.fn(() => builder),
        update: vi.fn((values: Record<string, unknown>) => {
          expect(table).toBe("api_client_keys");
          isUpdate = true;
          revocationState.operations.push("database-update");
          revocationState.updateValues = values;
          return builder;
        }),
        eq: vi.fn((column: string, value: string) => {
          revocationState.queryFilters.push([column, value]);
          return builder;
        }),
        maybeSingle: vi.fn(async () => {
          expect(table).toBe("api_client_keys");
          if (isUpdate) {
            revocationState.operations.push("database-update-result");
            return revocationState.updateError
              ? { data: null, error: revocationState.updateError }
              : revocationState.updateResult;
          }
          revocationState.operations.push("database-read");
          return revocationState.lookupError
            ? { data: null, error: revocationState.lookupError }
            : revocationState.lookupResult;
        }),
      };
      return builder;
    },
  }),
}));

vi.mock("@/lib/api-v1/redis", () => ({
  addSigningKeyToRevocationDenylist: vi.fn(async () => {
    revocationState.operations.push("redis-denylist");
    if (revocationState.denylistError) throw revocationState.denylistError;
  }),
}));

vi.mock("@/lib/auth/audit", () => ({
  writeAuditEvent: vi.fn(async (event: Record<string, unknown>) => {
    revocationState.operations.push("audit");
    revocationState.auditEvents.push(event);
    if (revocationState.auditError) throw revocationState.auditError;
  }),
}));

beforeEach(() => {
  revocationState.lookupResult = {
    data: {
      client_id: "server-client",
      key_id: "server-key-1",
      status: "active",
      revoked_at: null,
    },
    error: null,
  };
  revocationState.updateResult = {
    data: {
      client_id: "server-client",
      key_id: "server-key-1",
      status: "revoked",
      revoked_at: "2026-11-30T12:00:00.000Z",
    },
    error: null,
  };
  revocationState.lookupError = null;
  revocationState.updateError = null;
  revocationState.denylistError = null;
  revocationState.auditError = null;
  revocationState.operations.length = 0;
  revocationState.updateValues = null;
  revocationState.queryFilters.length = 0;
  revocationState.auditEvents.length = 0;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("signing-key revocation", () => {
  it("denylists the key before marking it revoked and auditing the actor", async () => {
    await expect(revokeSigningKey("server-client", "server-key-1", "admin-user"))
      .resolves.toMatchObject({
        clientId: "server-client",
        keyId: "server-key-1",
        status: "revoked",
        revokedAt: "2026-11-30T12:00:00.000Z",
        denylistApplied: true,
      });

    expect(revocationState.operations).toEqual([
      "database-read",
      "redis-denylist",
      "database-update",
      "database-update-result",
      "audit",
    ]);
    expect(revocationState.updateValues).toMatchObject({ status: "revoked" });
    expect(revocationState.updateValues?.revoked_at).toEqual(expect.any(String));
    expect(revocationState.queryFilters).toEqual(
      expect.arrayContaining([["status", "active"]]),
    );
    expect(revocationState.auditEvents).toEqual([{
      eventType: "key.revoked",
      actorId: "admin-user",
      clientId: "server-client",
      targetId: "server-key-1",
      outcome: "success",
    }]);
  });

  it("reinstates the denylist for an already-revoked key without changing its timestamp", async () => {
    revocationState.lookupResult = {
      data: {
        client_id: "server-client",
        key_id: "server-key-1",
        status: "revoked",
        revoked_at: "2026-11-29T12:00:00.000Z",
      },
      error: null,
    };

    await expect(revokeSigningKey("server-client", "server-key-1", "admin-user"))
      .resolves.toMatchObject({
        revokedAt: "2026-11-29T12:00:00.000Z",
        denylistApplied: true,
      });

    expect(revocationState.operations).toEqual(["database-read", "redis-denylist", "audit"]);
    expect(revocationState.updateValues).toBeNull();
  });

  it("revokes a superseded key only after restoring its Redis denylist entry", async () => {
    revocationState.lookupResult = {
      data: {
        client_id: "server-client",
        key_id: "server-key-1",
        status: "superseded",
        revoked_at: "2026-11-29T12:00:00.000Z",
      },
      error: null,
    };
    revocationState.updateResult = {
      data: {
        client_id: "server-client",
        key_id: "server-key-1",
        status: "revoked",
        revoked_at: "2026-11-29T12:00:00.000Z",
      },
      error: null,
    };

    await expect(revokeSigningKey("server-client", "server-key-1", "admin-user"))
      .resolves.toMatchObject({
        status: "revoked",
        revokedAt: "2026-11-29T12:00:00.000Z",
        denylistApplied: true,
      });

    expect(revocationState.operations).toEqual([
      "database-read",
      "redis-denylist",
      "database-update",
      "database-update-result",
      "audit",
    ]);
    expect(revocationState.queryFilters).toContainEqual(["status", "superseded"]);
    expect(revocationState.updateValues).toEqual({
      status: "revoked",
      revoked_at: "2026-11-29T12:00:00.000Z",
    });
  });

  it("does not mutate the registry when the denylist cannot be written", async () => {
    revocationState.denylistError = new Error("synthetic Redis failure");

    await expect(revokeSigningKey("server-client", "server-key-1", "admin-user"))
      .rejects.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });

    expect(revocationState.operations).toEqual(["database-read", "redis-denylist"]);
    expect(revocationState.updateValues).toBeNull();
  });

  it("leaves the key denylisted if the registry update fails", async () => {
    revocationState.updateError = new Error("synthetic registry failure");

    await expect(revokeSigningKey("server-client", "server-key-1", "admin-user"))
      .rejects.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });

    expect(revocationState.operations).toEqual([
      "database-read",
      "redis-denylist",
      "database-update",
      "database-update-result",
    ]);
  });

  it("does not acknowledge a registry update that matched no key", async () => {
    revocationState.updateResult = { data: null, error: null };

    await expect(revokeSigningKey("server-client", "server-key-1", "admin-user"))
      .rejects.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });

    expect(revocationState.operations).toEqual([
      "database-read",
      "redis-denylist",
      "database-update",
      "database-update-result",
    ]);
  });

  it("rejects malformed identifiers and reports a missing key", async () => {
    await expect(revokeSigningKey("bad!", "server-key-1", "admin-user"))
      .rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
    await expect(revokeSigningKey("server-client", "server-key-1", ""))
      .rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });

    revocationState.lookupResult = { data: null, error: null };
    await expect(revokeSigningKey("server-client", "server-key-1", "admin-user"))
      .rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(revocationState.operations).toEqual(["database-read"]);
  });
});
