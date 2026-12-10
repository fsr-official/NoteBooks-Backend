import "server-only";
import { COMMIT_SHA_PATTERN as CENTRAL_COMMIT_SHA_PATTERN } from "@/lib/patterns";

import { ApiFailure } from "./errors";
import { isSemVer } from "./semver";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";
export { isSemVer } from "./semver";

export type FeatureFlags = {
  mdxEnabled: boolean;
  mdxStyledRendering: boolean;
  minimumClientVersion: string;
  updatedAt: string;
  updatedBy: string;
};

type MdxRuntimeConfig = {
  mdxEnabled: boolean;
  mdxCommitSha: string | null;
  trustedMdxRepositories: string[];
};

const COMMIT_SHA_PATTERN = CENTRAL_COMMIT_SHA_PATTERN;
const REPOSITORY_PATTERN = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;

function parseFlags(value: unknown): FeatureFlags {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Feature flags are unavailable.");
  }
  const row = value as Record<string, unknown>;
  if (
    row.singleton !== true
    || typeof row.mdx_enabled !== "boolean"
    || typeof row.mdx_styled_rendering !== "boolean"
    || !isSemVer(row.minimum_client_version)
    || typeof row.updated_at !== "string"
    || !Number.isFinite(Date.parse(row.updated_at))
    || typeof row.updated_by !== "string"
    || row.updated_by.length < 1
    || row.updated_by.length > 128
  ) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Feature flags are unavailable.");
  }

  return {
    mdxEnabled: row.mdx_enabled,
    mdxStyledRendering: row.mdx_styled_rendering,
    minimumClientVersion: row.minimum_client_version,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

function parseMdxRuntimeConfig(value: unknown): MdxRuntimeConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "MDX runtime configuration is unavailable.");
  }
  const row = value as Record<string, unknown>;
  if (
    row.singleton !== true
    || typeof row.mdx_enabled !== "boolean"
    || (row.mdx_commit_sha !== null
      && (typeof row.mdx_commit_sha !== "string" || !COMMIT_SHA_PATTERN.test(row.mdx_commit_sha)))
    || !Array.isArray(row.trusted_mdx_repositories)
    || row.trusted_mdx_repositories.some(
      (repository) => typeof repository !== "string" || !REPOSITORY_PATTERN.test(repository),
    )
  ) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "MDX runtime configuration is unavailable.");
  }
  return {
    mdxEnabled: row.mdx_enabled,
    mdxCommitSha: row.mdx_commit_sha,
    trustedMdxRepositories: [...new Set(
      (row.trusted_mdx_repositories as string[]).map((repository) => repository.toLowerCase()),
    )],
  };
}

export async function getFeatureFlags(): Promise<FeatureFlags> {
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("api_feature_flags")
      .select("singleton,mdx_enabled,mdx_styled_rendering,minimum_client_version,updated_at,updated_by")
      .eq("singleton", true)
      .single();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Feature flags are unavailable.");
  }
  if (result.error || result.data === null) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Feature flags are unavailable.");
  }
  return parseFlags(result.data);
}

export async function getMdxRuntimeConfig(): Promise<MdxRuntimeConfig> {
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("api_feature_flags")
      .select("singleton,mdx_enabled,mdx_commit_sha,trusted_mdx_repositories")
      .eq("singleton", true)
      .single();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "MDX runtime configuration is unavailable.");
  }
  if (result.error || result.data === null) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "MDX runtime configuration is unavailable.");
  }
  return parseMdxRuntimeConfig(result.data);
}

export async function replaceFeatureFlags(
  value: Pick<FeatureFlags, "mdxEnabled" | "mdxStyledRendering" | "minimumClientVersion">,
  actorId: string,
): Promise<FeatureFlags> {
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("api_feature_flags")
      .update({
        mdx_enabled: value.mdxEnabled,
        mdx_styled_rendering: value.mdxStyledRendering,
        minimum_client_version: value.minimumClientVersion,
        updated_at: new Date().toISOString(),
        updated_by: actorId,
      })
      .eq("singleton", true)
      .select("singleton,mdx_enabled,mdx_styled_rendering,minimum_client_version,updated_at,updated_by")
      .single();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Feature flags are unavailable.");
  }
  if (result.error || result.data === null) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Feature flags are unavailable.");
  }
  return parseFlags(result.data);
}

export async function getPublicFeatureFlags(): Promise<Pick<
FeatureFlags,
"mdxEnabled" | "mdxStyledRendering" | "minimumClientVersion"
>> {
  const flags = await getFeatureFlags();
  return {
    mdxEnabled: flags.mdxEnabled,
    mdxStyledRendering: flags.mdxStyledRendering,
    minimumClientVersion: flags.minimumClientVersion,
  };
}
