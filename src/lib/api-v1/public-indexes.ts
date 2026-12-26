import "server-only";

import { ApiFailure } from "./errors";
import { readJson } from "./redis";

const OWNER_REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const OWNER_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
const SHA1_PATTERN = /^[A-Fa-f0-9]{40}$/;
const TREE_GROUPS = new Set(["commerce", "developer", "humanities", "lowersecondary", "science"]);

export interface PublicRepositoryRecord {
  branch: string;
  classOrStream: string;
  commitSha: string | null;
  id: string;
  lfs: boolean;
  mdxStyledRendering: boolean;
  name: string;
  owner: string;
  pages: boolean;
  priority: number | null;
  repoName: string;
  root: string;
}

export interface PublicFileRecord {
  branch: string;
  commitSha: string | null;
  fileName: string;
  filePath: string;
  fileSha: string;
  repository: string;
  repositoryId: string;
  root: string;
}

export interface PublicIndex<T> {
  schemaVersion: 1;
  entries: Record<string, T>;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

function boundedString(value: unknown, maximum: number, minimum = 1): value is string {
  return typeof value === "string" && value.length >= minimum && value.length <= maximum;
}

function parseRepositoryRecord(value: unknown): PublicRepositoryRecord | null {
  const row = record(value);
  if (!row || !exactKeys(row, [
    "branch", "classOrStream", "commitSha", "id", "lfs", "mdxStyledRendering",
    "name", "owner", "pages", "priority", "repoName", "root",
  ])) return null;
  if (
    !boundedString(row.branch, 255)
    || typeof row.classOrStream !== "string"
    || !TREE_GROUPS.has(row.classOrStream)
    || (row.commitSha !== null
      && (typeof row.commitSha !== "string" || !SHA1_PATTERN.test(row.commitSha)))
    || !boundedString(row.id, 128)
    || typeof row.lfs !== "boolean"
    || typeof row.mdxStyledRendering !== "boolean"
    || !boundedString(row.name, 255)
    || !boundedString(row.owner, 100)
    || !OWNER_PATTERN.test(row.owner)
    || typeof row.pages !== "boolean"
    || (row.priority !== null
      && (typeof row.priority !== "number" || !Number.isFinite(row.priority)))
    || !boundedString(row.repoName, 100)
    || !OWNER_PATTERN.test(row.repoName)
    || (typeof row.root !== "string" || row.root.length > 1024)
  ) return null;
  return {
    branch: row.branch,
    classOrStream: row.classOrStream,
    commitSha: row.commitSha as string | null,
    id: row.id,
    lfs: row.lfs,
    mdxStyledRendering: row.mdxStyledRendering,
    name: row.name,
    owner: row.owner,
    pages: row.pages,
    priority: row.priority as number | null,
    repoName: row.repoName,
    root: row.root,
  };
}

function parseFileRecord(value: unknown): PublicFileRecord | null {
  const row = record(value);
  if (!row || !exactKeys(row, [
    "branch", "commitSha", "fileName", "filePath", "fileSha",
    "repository", "repositoryId", "root",
  ])) return null;
  if (
    !boundedString(row.branch, 255)
    || (row.commitSha !== null
      && (typeof row.commitSha !== "string" || !SHA1_PATTERN.test(row.commitSha)))
    || !boundedString(row.fileName, 255)
    || !boundedString(row.filePath, 1024)
    || typeof row.fileSha !== "string"
    || !SHA1_PATTERN.test(row.fileSha)
    || !boundedString(row.repository, 201, 3)
    || !OWNER_REPOSITORY_PATTERN.test(row.repository)
    || !boundedString(row.repositoryId, 128)
    || typeof row.root !== "string"
    || row.root.length > 1024
  ) return null;
  return {
    branch: row.branch,
    commitSha: row.commitSha as string | null,
    fileName: row.fileName,
    filePath: row.filePath,
    fileSha: row.fileSha.toLowerCase(),
    repository: row.repository,
    repositoryId: row.repositoryId,
    root: row.root,
  };
}

async function readIndex<T>(
  name: "github_repositories" | "commerce-tree" | "developer-tree" | "humanities-tree" | "lowersecondary-tree" | "science-tree",
  parseEntry: (value: unknown) => T | null,
  keyPattern: (key: string) => boolean,
  label: string,
): Promise<PublicIndex<T>> {
  const value = await readJson(`notebooks:public-index:v1:${name}:json`);
  if (value === null) throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The content index is unavailable.");
  const document = record(value);
  if (!document || document.schemaVersion !== 1 || !record(document.entries)) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The content index is invalid.");
  }
  const entries = record(document.entries) as Record<string, unknown>;
  if (Object.keys(entries).length > 100_000) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The content index is invalid.");
  }
  const parsed: Record<string, T> = {};
  for (const [key, raw] of Object.entries(entries)) {
    if (!keyPattern(key) || key.length > (name === "github_repositories" ? 201 : 1226)) {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", `The ${label} index is invalid.`);
    }
    const entry = parseEntry(raw);
    if (!entry) throw new ApiFailure(503, "SERVICE_UNAVAILABLE", `The ${label} index is invalid.`);
    parsed[key] = entry;
  }
  return { schemaVersion: 1, entries: parsed };
}

export function getPublicRepositoryIndex(): Promise<PublicIndex<PublicRepositoryRecord>> {
  return readIndex(
    "github_repositories",
    parseRepositoryRecord,
    (key) => OWNER_REPOSITORY_PATTERN.test(key),
    "repository",
  );
}

export function getPublicTreeIndex(group: string): Promise<PublicIndex<PublicFileRecord>> {
  if (!TREE_GROUPS.has(group)) throw new ApiFailure(400, "BAD_REQUEST", "The tree group is invalid.");
  return readIndex(
    `${group}-tree` as "commerce-tree" | "developer-tree" | "humanities-tree" | "lowersecondary-tree" | "science-tree",
    parseFileRecord,
    (key) => {
      const parts = key.split("/");
      return parts.length >= 3
        && OWNER_REPOSITORY_PATTERN.test(`${parts[0]}/${parts[1]}`)
        && parts.slice(2).join("/").length > 0;
    },
    `${group} file tree`,
  );
}

export interface PublicFileLink extends PublicFileRecord {
  /** Ref used for the URLs: the commit sha when the index knows it, otherwise the branch. */
  ref: string;
  /** Direct link the frontend can fetch bytes from (raw.githubusercontent.com). */
  rawUrl: string;
  /** GitHub UI link to the file (github.com/<owner>/<repo>/blob/...). */
  blobUrl: string;
}

export type PublicFileLinksIndex = PublicIndex<PublicFileLink>;

function encodePathSegments(value: string): string {
  return value.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

/** Decorates a validated tree entry with direct GitHub URLs for the Client to load. */
export function linkForPublicFile(file: PublicFileRecord): PublicFileLink {
  const slash = file.repository.indexOf("/");
  const owner = file.repository.slice(0, slash);
  const repo = file.repository.slice(slash + 1);
  const ref = file.commitSha ?? file.branch;
  const encodedRef = encodePathSegments(ref);
  const encodedPath = encodePathSegments(file.filePath);
  return {
    ...file,
    ref,
    rawUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${encodedRef}/${encodedPath}`,
    blobUrl: `https://github.com/${owner}/${repo}/blob/${encodedRef}/${encodedPath}`,
  };
}
