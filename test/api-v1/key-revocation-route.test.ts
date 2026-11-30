import { beforeEach, describe, expect, it, vi } from "vitest";
import { OPTIONS, POST } from "@/app/api/v1/admin/clients/[clientId]/keys/[keyId]/revoke/route";
import type { ApiClientRecord, ClientScope } from "@/lib/auth/types";

const routeState = vi.hoisted(() => ({
  operations: [] as string[],
  requiredScopes: [] as ClientScope[],
  preflightMethods: [] as string[],
  revocationArgs: [] as string[][],
  receipt: {
    clientId: "server-client",
    keyId: "server-key-1",
    status: "revoked" as const,
    revokedAt: "2026-11-30T12:00:00.000Z",
    denylistApplied: true as const,
  },
  client: {
    id: "admin-server",
    name: "Admin server",
    type: "first-party-server" as const,
    scopes: ["admin:*"] as ClientScope[],
    rateLimit: { requests: 40, windowSeconds: 30, burst: 8 },
    enabled: true,
  },
}));

vi.mock("@/lib/auth/public-route", () => ({
  withClientAuthentication: vi.fn(async (
    _request: Request,
    requiredScopes: ClientScope[],
    operation: (client: ApiClientRecord) => Promise<Response>,
  ) => {
    routeState.operations.push("client-auth");
    routeState.requiredScopes = requiredScopes;
    return operation(routeState.client);
  }),
}));

vi.mock("@/lib/auth/authorization", () => ({
  requireAdminBearer: vi.fn(async (request: Request, client: ApiClientRecord) => {
    expect(request.method).toBe("POST");
    expect(client.id).toBe("admin-server");
    routeState.operations.push("admin-auth");
    return { id: "admin-user" };
  }),
}));

vi.mock("@/lib/auth/key-revocation", () => ({
  revokeSigningKey: vi.fn(async (clientId: string, keyId: string, actorId: string) => {
    routeState.operations.push("revoke-key");
    routeState.revocationArgs.push([clientId, keyId, actorId]);
    return routeState.receipt;
  }),
}));

vi.mock("@/lib/auth/cors", () => ({
  handleCorsPreflight: vi.fn(async (_request: Request, methods: string[]) => {
    routeState.preflightMethods = methods;
    return new Response(null, { status: 204 });
  }),
}));

beforeEach(() => {
  routeState.operations.length = 0;
  routeState.requiredScopes.length = 0;
  routeState.preflightMethods.length = 0;
  routeState.revocationArgs.length = 0;
});

describe("signing-key revocation route", () => {
  it("requires client and administrator authentication before revoking the requested key", async () => {
    const request = new Request("https://backend.test/api/v1/admin/clients/server-client/keys/server-key-1/revoke", {
      method: "POST",
    });
    const response = await POST(request, {
      params: Promise.resolve({ clientId: "server-client", keyId: "server-key-1" }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual(routeState.receipt);
    expect(routeState.requiredScopes).toEqual(["admin:*"]);
    expect(routeState.operations).toEqual(["client-auth", "admin-auth", "revoke-key"]);
    expect(routeState.revocationArgs).toEqual([
      ["server-client", "server-key-1", "admin-user"],
    ]);
  });

  it("allows only POST in CORS preflight", async () => {
    const response = await OPTIONS(new Request("https://backend.test/api/v1/admin/clients/server-client/keys/server-key-1/revoke", {
      method: "OPTIONS",
    }));

    expect(response.status).toBe(204);
    expect(routeState.preflightMethods).toEqual(["POST"]);
  });
});
