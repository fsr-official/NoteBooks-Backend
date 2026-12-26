import "server-only";

import { getRedisClient } from "@/lib/api-v1/redis";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";
import type { PublicFileRecord, PublicRepositoryRecord } from "./api-v1/public-indexes";
import { ApiFailure } from "./api-v1/errors";

export const MANIFEST_GROUPS = [
  "commerce",
  "developer",
  "humanities",
  "lowersecondary",
  "science",
] as const;

export type ManifestGroup = (typeof MANIFEST_GROUPS)[number];

export interface ManifestRebuildReport {
  ok: boolean;
  groups: Partial<Record<ManifestGroup, "rebuilt" | "skipped" | "failed">>;
  repositoriesIndex: "rebuilt" | "failed";
  errors: string[];
}

const KEY_PREFIX = "notebooks:public-index:v1";
const JSON_SUFFIX = ":json";
const JSONL_SUFFIX = ":jsonl";
const SHA1_PATTERN = /^[0-9a-f]{40}$/i;
const MAX_FILES_JSON_BYTES = 32 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;

function registryKey(owner: string, repo: string, branch: string): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}@${branch.toLowerCase()}`;
}

function normalizeManifestPath(value: string): string | null {
  const normalized = value.replace(/\\/g, "/").replace(/\/+/g, "/");
  const segments = normalized.split("/").filter((segment) => {
    if (segment === "" || segment === ".") return false;
    return segment !== ".." ? true : (() => { throw new Error(`Path escapes repository root: ${value}`); })();
  });
  if (segments.length === 0) return null;
  return segments.join("/");
}

function fetchWithTimeout(input: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  return fetch(input, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer));
}

function githubTokenHeader(): HeadersInit {
  const token = process.env.GITHUB_APP_TOKEN?.trim();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function fetchJsonText(url: string): Promise<string> {
  const response = await fetchWithTimeout(url, {
    headers: { ...githubTokenHeader(), Accept: "application/vnd.github+json" },
  });
  if (!response.ok) {
    throw new Error(`GitHub fetch failed: ${url} (HTTP ${response.status})`);
  }
  const text = await response.text();
  if (text.length > MAX_FILES_JSON_BYTES) {
    throw new Error(`GitHub payload too large: ${url}`);
  }
  return text;
}

interface ManifestFile {
  path: string;
  sha: string | null;
}

function parseFilesManifest(value: unknown): ManifestFile[] {
  const files: ManifestFile[] = [];

  function visit(node: unknown, parentPath = ""): void {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    const record = node as Record<string, unknown>;
    const children = Array.isArray(record.children) ? record.children : null;
    const rawPath =
      typeof record.path === "string"
        ? record.path
        : [parentPath, typeof record.name === "string" ? record.name : ""]
            .filter(Boolean)
            .join("/");

    if (children) {
      for (const child of children) visit(child, rawPath);
      return;
    }

    const isFile =
      record.type === "file" || record.type === "blob" || typeof record.path === "string";
    if (!isFile) return;

    const path = normalizeManifestPath(rawPath);
    if (!path) return;
    const rawSha = typeof record.sha === "string" ? record.sha : null;
    files.push({ path, sha: rawSha !== null && SHA1_PATTERN.test(rawSha) ? rawSha : null });
  }

  if (Array.isArray(value)) {
    for (const item of value) visit(item);
  } else {
    visit(value);
  }

  return files;
}

async function backfillMissingShas(
  files: ManifestFile[],
  owner: string,
  repo: string,
  ref: string,
): Promise<void> {
  if (files.every((file) => file.sha !== null)) return;

  const text = await fetchJsonText(
    `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
  );
  const parsed = JSON.parse(text) as { tree?: unknown[]; truncated?: boolean };
  if (parsed.truncated === true) {
    throw new Error(`GitHub tree is truncated for ${owner}/${repo}@${ref}`);
  }
  const treeShas = new Map<string, string>();
  for (const entry of parsed.tree ?? []) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (
      e.type !== "blob" ||
      typeof e.path !== "string" ||
      typeof e.sha !== "string"
    )
      continue;
    const path = normalizeManifestPath(e.path);
    if (path && SHA1_PATTERN.test(e.sha)) treeShas.set(path, e.sha.toLowerCase());
  }

  for (const file of files) {
    if (file.sha === null) {
      const sha = treeShas.get(file.path);
      if (!sha) {
        throw new Error(
          `No Git blob SHA for ${owner}/${repo}@${ref}/${file.path}`,
        );
      }
      file.sha = sha;
    }
  }
}

async function fetchRepoFiles(repo: {
  owner: string;
  repo: string;
  branch: string;
  last_synced_commit_sha: string | null;
}): Promise<ManifestFile[]> {
  const ref = repo.last_synced_commit_sha ?? repo.branch;
  const text = await fetchJsonText(
    `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/${encodeURIComponent(ref)}/files.json`,
  );
  const parsed = JSON.parse(text);
  const files = parseFilesManifest(parsed);
  await backfillMissingShas(files, repo.owner, repo.repo, ref);
  return files;
}

function buildRepositoryRecord(
  repo: { id: string; owner: string; repo: string; class_or_stream: string; lfs: boolean; mdx_styled_rendering: boolean; branch: string; last_synced_commit_sha: string | null },
): PublicRepositoryRecord {
  return {
    branch: repo.branch,
    classOrStream: repo.class_or_stream as ManifestGroup,
    commitSha: repo.last_synced_commit_sha ?? null,
    id: repo.id,
    lfs: repo.lfs,
    mdxStyledRendering: repo.mdx_styled_rendering,
    name: repo.repo,
    owner: repo.owner,
    pages: false,
    priority: null,
    repoName: repo.repo,
    root: "",
  };
}

async function buildGroupIndex(
  repos: Array<{
    id: string;
    owner: string;
    repo: string;
    branch: string;
    class_or_stream: string;
    lfs: boolean;
    mdx_styled_rendering: boolean;
    last_synced_commit_sha: string | null;
  }>,
): Promise<Record<string, PublicFileRecord>> {
  const entries: Record<string, PublicFileRecord> = {};

  for (const repo of repos) {
    let files: ManifestFile[];
    try {
      files = await fetchRepoFiles(repo);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${repo.owner}/${repo.repo}: ${reason}`);
    }

    for (const file of files) {
      const key = `${repo.owner}/${repo.repo}/${file.path}`;
      if (entries[key]) {
        throw new Error(`Duplicate public file index key: ${key}`);
      }
      if (/\.html$/i.test(file.path) && !repo.mdx_styled_rendering) continue;

      entries[key] = {
        branch: repo.branch,
        commitSha: file.sha === null ? null : repo.last_synced_commit_sha ?? null,
        fileName: file.path.split("/").pop()!,
        filePath: file.path,
        fileSha: file.sha ?? "",
        repository: `${repo.owner}/${repo.repo}`,
        repositoryId: repo.id,
        root: "",
      };
    }
  }

  return entries;
}

function buildDocument(entries: Record<string, unknown>): { json: string; jsonl: string } {
  const ordered = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
  const document = { schemaVersion: 1, entries: ordered } as const;
  const json = JSON.stringify(document);
  const jsonl =
    Object.values(ordered)
      .map((entry) => JSON.stringify(entry))
      .join("\n") + (Object.values(ordered).length > 0 ? "\n" : "");
  return { json, jsonl };
}

export async function rebuildManifests(): Promise<ManifestRebuildReport> {
  const supabase = getSupabaseServiceClient();
  const { data, error } = await supabase
    .from("github_repositories")
    .select(
      "id, owner, repo, branch, class_or_stream, lfs, mdx_styled_rendering, last_synced_commit_sha",
    )
    .eq("is_enabled", true);

  if (error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Failed to load enabled repositories.");
  }

  const rows = data ?? [];
  const seen = new Set<string>();
  const byGroup: Partial<Record<ManifestGroup, typeof rows>> = {};
  for (const row of rows) {
    const key = registryKey(row.owner, row.repo, row.branch);
    if (seen.has(key)) continue;
    seen.add(key);
    const group = row.class_or_stream as ManifestGroup;
    (byGroup[group] ??= []).push(row);
  }

  const report: ManifestRebuildReport = {
    ok: true,
    groups: {},
    repositoriesIndex: "rebuilt",
    errors: [],
  };

  const redis = getRedisClient();

  for (const group of MANIFEST_GROUPS) {
    const groupRows = byGroup[group] ?? [];
    let entries: Record<string, PublicFileRecord>;
    try {
      entries = await buildGroupIndex(groupRows);
    } catch (error) {
      // Keep the last good manifest for this group; never publish a partial index.
      report.groups[group] = "failed";
      report.errors.push(
        `manifest group ${group}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    const { json, jsonl } = buildDocument(entries as Record<string, unknown>);
    await redis.set(`${KEY_PREFIX}:${group}-tree${JSON_SUFFIX}`, json);
    await redis.set(`${KEY_PREFIX}:${group}-tree${JSONL_SUFFIX}`, jsonl);
    report.groups[group] = "rebuilt";
  }

  const repositoryRecords = rows.map(buildRepositoryRecord);
  try {
    const { json, jsonl } = buildDocument(
      Object.fromEntries(
        repositoryRecords.map((record) => [`${record.owner}/${record.repoName}`, record]),
      ) as Record<string, unknown>,
    );
    await redis.set(`${KEY_PREFIX}:github_repositories${JSON_SUFFIX}`, json);
    await redis.set(`${KEY_PREFIX}:github_repositories${JSONL_SUFFIX}`, jsonl);
  } catch (error) {
    report.repositoriesIndex = "failed";
    report.errors.push(
      `repository index: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  report.ok =
    Object.values(report.groups).every((status) => status === "rebuilt") &&
    report.repositoriesIndex === "rebuilt";
  return report;
}
