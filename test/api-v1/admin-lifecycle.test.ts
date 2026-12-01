import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiFailure } from "@/lib/api-v1/errors";
import { rotateClientKey } from "@/lib/api-v1/admin";

const state = vi.hoisted(() => ({
  clients: new Map<string, Record<string, unknown>>(),
  keys: [] as Array<Record<string, unknown>>,
  operations: [] as string[],
  rotate: vi.fn(),
  denylist: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/lib/auth/supabase-clients", () => ({
  getSupabaseServiceClient: () => ({
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      const builder: Record<string, (...args: unknown[]) => unknown> = {};
      builder.select = () => builder;
      builder.eq = (column: unknown, value: unknown) => {
        if (typeof column === "string") filters[column] = value;
        return builder;
      };
      builder.order = () => builder;
      const rows = () => table === "api_clients"
        ? [...state.clients.values()]
        : state.keys;
      const selectRows = () => rows().filter((row) => (
        Object.entries(filters).every(([column, value]) => row[column] === value)
      ));
      const execute = async () => ({ data: selectRows()[0] ?? null, error: null });
      builder.maybeSingle = execute;
      builder.then = (...args: unknown[]) => {
        const resolve = args[0] as (value: unknown) => unknown;
        const reject = args[1] as ((error: unknown) => unknown) | undefined;
        return Promise.resolve({ data: selectRows(), error: null }).then(resolve, reject);
      };
      return builder;
    },
    rpc: state.rotate,
  }),
}));

vi.mock("@/lib/api-v1/redis", () => ({
  addSigningKeyToRevocationDenylist: state.denylist,
}));

vi.mock("@/lib/auth/audit", () => ({
  writeAuditEvent: state.audit,
}));

const CLIENT_ID = "server-client";
const ADMIN_ID = "2eb1df06-4b79-4b66-a240-826f73fda8a9";

function publicKey(seed: number): string {
  return Buffer.alloc(32, seed).toString("base64");
}

function fingerprint(key: string): string {
  return `sha256:${createHash("sha256").update(Buffer.from(key, "base64")).digest("hex")}`;
}

function keyRow(keyId: string, key: string, status: "active" | "superseded" = "active") {
  return {
    client_id: CLIENT_ID,
    key_id: keyId,
    public_key: key,
    public_key_fingerprint: fingerprint(key),
    status,
    created_at: "2026-01-01T00:00:00.000Z",
    revoked_at: status === "active" ? null : "2026-01-01T00:00:00.000Z",
  };
}

function request(key: string): Request {
  return new Request(`https://backend.test/api/v1/admin/clients/${CLIENT_ID}/keys/rotate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ publicKey: key }),
  });
}

beforeEach(() => {
  state.clients.clear();
  state.keys.length = 0;
  state.operations.length = 0;
  state.rotate.mockReset();
  state.denylist.mockReset();
  state.audit.mockReset();
  state.audit.mockResolvedValue(undefined);
  state.denylist.mockImplementation(async () => {
    state.operations.push("denylist");
  });
  state.rotate.mockImplementation(async (_name: string, args: Record<string, unknown>) => {
    state.operations.push("database-rotation");
    const previousKeyId = args.p_expected_key_id;
    if (typeof previousKeyId === "string") {
      const previous = state.keys.find((key) => key.key_id === previousKeyId);
      if (previous) {
        previous.status = "superseded";
        previous.revoked_at = args.p_rotated_at;
      }
    }
    state.keys.push({
      client_id: args.p_client_id,
      key_id: args.p_key_id,
      public_key: args.p_public_key,
      public_key_fingerprint: args.p_public_key_fingerprint,
      status: "active",
      created_at: args.p_rotated_at,
      revoked_at: null,
    });
    return { data: null, error: null };
  });
  state.audit.mockImplementation(async () => {
    state.operations.push("audit");
  });
  state.clients.set(CLIENT_ID, {
    id: CLIENT_ID,
    name: "Backend client",
    type: "first-party-server",
    scopes: ["read:catalog"],
    rate_limit_requests: 120,
    rate_limit_window_seconds: 60,
    rate_limit_burst: 30,
    enabled: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    last_seen_at: null,
  });
  state.keys.push(keyRow("key-previous", publicKey(7)));
});

describe("admin signing-key lifecycle", () => {
  it("deny-lists the prior key before atomic rotation and audits the new key", async () => {
    const replacement = publicKey(8);
    const response = await rotateClientKey(request(replacement), CLIENT_ID, ADMIN_ID);

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      algorithm: "Ed25519",
      publicKey: replacement,
      publicKeyFingerprint: fingerprint(replacement),
      status: "active",
    });
    expect(state.keys.find((key) => key.key_id === "key-previous"))
      .toMatchObject({ status: "superseded", revoked_at: expect.any(String) });
    expect(state.operations).toEqual(["denylist", "database-rotation", "audit"]);
    expect(state.rotate).toHaveBeenCalledWith("rotate_api_client_key", expect.objectContaining({
      p_client_id: CLIENT_ID,
      p_expected_key_id: "key-previous",
      p_public_key: replacement,
    }));
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({
      eventType: "key.rotated",
      actorId: ADMIN_ID,
      clientId: CLIENT_ID,
    }));
  });

  it("does not rotate when the revocation denylist cannot be updated", async () => {
    state.denylist.mockRejectedValueOnce(
      new ApiFailure(503, "SERVICE_UNAVAILABLE", "Signing-key revocation is unavailable."),
    );

    await expect(rotateClientKey(request(publicKey(9)), CLIENT_ID, ADMIN_ID))
      .rejects.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });
    expect(state.rotate).not.toHaveBeenCalled();
    expect(state.keys[0]).toMatchObject({ status: "active" });
  });
});
