import "server-only";

import { ApiFailure } from "./errors";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";

export type FeatureFlags = {
  mdxEnabled: boolean;
  mdxStyledRendering: boolean;
  minimumClientVersion: string;
  updatedAt: string;
  updatedBy: string;
};

const SEMVER_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$/;

export function isSemVer(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= 64
    && SEMVER_PATTERN.test(value);
}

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
