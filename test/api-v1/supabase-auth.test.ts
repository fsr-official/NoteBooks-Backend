import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifySupabaseJwt } from "@/lib/auth/supabase-auth";

const supabaseAuth = vi.hoisted(() => ({
  getClaims: vi.fn(),
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({
    auth: { getClaims: supabaseAuth.getClaims },
  })),
}));

const USER_ID = "2eb1df06-4b79-4b66-a240-826f73fda8a9";
const validClaims = {
  sub: USER_ID,
  iss: "https://project.supabase.co/auth/v1",
  aud: "authenticated",
  exp: Math.floor(Date.now() / 1_000) + 600,
  role: "authenticated",
  user_metadata: { role: "admin" },
};

beforeEach(() => {
  vi.stubEnv("SUPABASE_URL", "https://project.supabase.co");
  vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test_key");
  supabaseAuth.getClaims.mockResolvedValue({
    data: { claims: validClaims },
    error: null,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("Supabase JWT verification", () => {
  it("uses Supabase getClaims and checks issuer, audience, expiry, subject, and role", async () => {
    await expect(verifySupabaseJwt("synthetic.jwt.token")).resolves.toMatchObject({
      sub: USER_ID,
      iss: "https://project.supabase.co/auth/v1",
      aud: "authenticated",
      role: "authenticated",
    });
    expect(supabaseAuth.getClaims).toHaveBeenCalledWith("synthetic.jwt.token");
  });

  it.each([
    ["issuer", { iss: "https://attacker.test/auth/v1" }],
    ["audience", { aud: "service_role" }],
    ["expiry", { exp: Math.floor(Date.now() / 1_000) - 1 }],
    ["subject", { sub: "not-a-uuid" }],
    ["role", { role: "service_role" }],
  ])("rejects invalid %s claims", async (_label, overrides) => {
    supabaseAuth.getClaims.mockResolvedValueOnce({
      data: { claims: { ...validClaims, ...overrides } },
      error: null,
    });
    await expect(verifySupabaseJwt("synthetic.jwt.token"))
      .rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
  });

  it("fails closed on unavailable Auth verification", async () => {
    supabaseAuth.getClaims.mockResolvedValueOnce({
      data: null,
      error: { status: 503 },
    });
    await expect(verifySupabaseJwt("synthetic.jwt.token"))
      .rejects.toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });
  });
});
