import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getFeatureFlags,
  getMdxRuntimeConfig,
  getPublicFeatureFlags,
} from "@/lib/api-v1/feature-flags";

const state = vi.hoisted(() => ({
  result: { data: null as unknown, error: null as unknown },
  from: vi.fn(),
  query: {
    select: vi.fn(),
    eq: vi.fn(),
    single: vi.fn(),
  },
}));

vi.mock("@/lib/auth/supabase-clients", () => ({
  getSupabaseServiceClient: () => ({ from: state.from }),
}));

const row = {
  singleton: true,
  mdx_enabled: true,
  mdx_styled_rendering: false,
  mdx_commit_sha: "a".repeat(40),
  trusted_mdx_repositories: ["FSR-OFFICIAL/NoteBooks-Developers", "fsr-official/notebooks-developers"],
  minimum_client_version: "2.6.0",
  updated_at: "2026-12-04T00:00:00.000Z",
  updated_by: "test-admin",
};

beforeEach(() => {
  state.result = { data: row, error: null };
  state.query.select.mockReturnThis();
  state.query.eq.mockReturnThis();
  state.query.single.mockImplementation(async () => state.result);
  state.from.mockReturnValue(state.query);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("Supabase runtime feature flags", () => {
  it("loads the published feature flags", async () => {
    await expect(getFeatureFlags()).resolves.toMatchObject({
      mdxEnabled: true,
      mdxStyledRendering: false,
      minimumClientVersion: "2.6.0",
    });
    expect(state.from).toHaveBeenCalledWith("api_feature_flags");
    expect(state.query.select).toHaveBeenCalledWith(
      "singleton,mdx_enabled,mdx_styled_rendering,minimum_client_version,updated_at,updated_by",
    );
  });

  it("loads private runtime MDX configuration from Supabase", async () => {
    await expect(getMdxRuntimeConfig()).resolves.toEqual({
      mdxEnabled: true,
      mdxCommitSha: "a".repeat(40),
      trustedMdxRepositories: ["fsr-official/notebooks-developers"],
    });
    expect(state.query.select).toHaveBeenLastCalledWith(
      "singleton,mdx_enabled,mdx_commit_sha,trusted_mdx_repositories",
    );
  });

  it("does not expose runtime MDX configuration in public flags", async () => {
    await expect(getPublicFeatureFlags()).resolves.toEqual({
      mdxEnabled: true,
      mdxStyledRendering: false,
      minimumClientVersion: "2.6.0",
    });
  });

  it("fails closed when Supabase contains malformed runtime configuration", async () => {
    state.result = {
      data: { ...row, trusted_mdx_repositories: ["invalid"] },
      error: null,
    };
    await expect(getMdxRuntimeConfig()).rejects.toMatchObject({
      status: 503,
      code: "SERVICE_UNAVAILABLE",
    });
  });
});
