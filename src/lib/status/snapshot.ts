import "server-only";

import packageInfo from "../../../package.json";
import { checkRedisReady } from "@/lib/api-v1/redis";
import { getCatalogIndex } from "@/lib/api-v1/read-models";
import { getFeatureFlags, type FeatureFlags } from "@/lib/api-v1/feature-flags";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";
import { getEnvRequirements, allRequiredEnvPresent, type EnvRequirement } from "./env";
import type { CatalogEntry, CatalogKind } from "@/lib/api-v1/types";

export type ResourceStatusKind = "up" | "down" | "not-configured";

export type ResourceStatus = {
  name: string;
  status: ResourceStatusKind;
  detail: string;
};

export type PublishedSummary = {
  available: boolean;
  revision: string | null;
  total: number;
  counts: Record<CatalogKind, number>;
  latest: Array<Pick<CatalogEntry, "id" | "title" | "kind" | "updatedAt">>;
};

export type HealthStatus = "healthy" | "degraded" | "unhealthy" | "not-configured";

export type StatusSnapshot = {
  checkedAt: string;
  serverVersion: string;
  env: EnvRequirement[];
  envReady: boolean;
  resources: ResourceStatus[];
  published: PublishedSummary;
  flags: FeatureFlags | null;
  health: HealthStatus;
};

const KIND_LABELS: Record<CatalogKind, string> = {
  subject: "Subjects",
  chapter: "Chapters",
  note: "Notes",
  media: "Media",
  bundle: "Bundles",
};

export { KIND_LABELS };

async function probeRedis(): Promise<ResourceStatus> {
  try {
    await checkRedisReady();
    return { name: "Redis content index", status: "up", detail: "Connected and responding" };
  } catch {
    return { name: "Redis content index", status: "down", detail: "Connection failed" };
  }
}

async function probeSupabase(): Promise<ResourceStatus> {
  try {
    const result = await getSupabaseServiceClient()
      .from("api_feature_flags")
      .select("singleton")
      .eq("singleton", true)
      .single();
    if (result.error || result.data === null) throw new Error("unavailable");
    return { name: "Supabase registry", status: "up", detail: "Connected and responding" };
  } catch {
    return { name: "Supabase registry", status: "down", detail: "Connection failed" };
  }
}

async function probeCatalog(): Promise<{ status: ResourceStatus; published: PublishedSummary }> {
  const empty: PublishedSummary = {
    available: false,
    revision: null,
    total: 0,
    counts: { subject: 0, chapter: 0, note: 0, media: 0, bundle: 0 },
    latest: [],
  };
  try {
    const index = await getCatalogIndex();
    const counts: Record<CatalogKind, number> = { subject: 0, chapter: 0, note: 0, media: 0, bundle: 0 };
    for (const item of index.items) counts[item.kind] += 1;
    const latest = [...index.items]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, 10)
      .map((item) => ({
        id: item.id,
        title: item.title,
        kind: item.kind,
        updatedAt: item.updatedAt,
      }));
    const published: PublishedSummary = {
      available: true,
      revision: index.revision,
      total: index.items.length,
      counts,
      latest,
    };
    return {
      status: { name: "Published content index", status: "up", detail: `${index.items.length} items in ${index.revision.slice(0, 8)}…` },
      published,
    };
  } catch {
    return {
      status: { name: "Published content index", status: "down", detail: "Index unavailable" },
      published: empty,
    };
  }
}

async function probeFlags(): Promise<{ status: ResourceStatus; flags: FeatureFlags | null }> {
  try {
    const flags = await getFeatureFlags();
    return {
      status: { name: "Feature flags", status: "up", detail: "Current flags loaded" },
      flags,
    };
  } catch {
    return {
      status: { name: "Feature flags", status: "down", detail: "Flags unavailable" },
      flags: null,
    };
  }
}

export async function buildStatusSnapshot(): Promise<StatusSnapshot> {
  const env = getEnvRequirements();
  const envReady = allRequiredEnvPresent(env);

  if (!envReady) {
    return {
      checkedAt: new Date().toISOString(),
      serverVersion: packageInfo.version,
      env,
      envReady: false,
      resources: [],
      published: {
        available: false,
        revision: null,
        total: 0,
        counts: { subject: 0, chapter: 0, note: 0, media: 0, bundle: 0 },
        latest: [],
      },
      flags: null,
      health: "not-configured",
    };
  }

  const [redisStatus, supabaseStatus, catalogProbe, flagsProbe] = await Promise.all([
    probeRedis(),
    probeSupabase(),
    probeCatalog(),
    probeFlags(),
  ]);

  const resources = [redisStatus, supabaseStatus, catalogProbe.status, flagsProbe.status];
  const upCount = resources.filter((r) => r.status === "up").length;

  const health: HealthStatus =
    upCount === resources.length ? "healthy"
      : upCount === 0 ? "unhealthy"
        : "degraded";

  return {
    checkedAt: new Date().toISOString(),
    serverVersion: packageInfo.version,
    env,
    envReady: true,
    resources,
    published: catalogProbe.published,
    flags: flagsProbe.flags,
    health,
  };
}
