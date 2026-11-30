import { ApiFailure } from "./errors";
import { readJson } from "./redis";
import type {
  BundleManifestEntry,
  BundleSource,
  CatalogEntry,
  CatalogIndex,
  CatalogKind,
  MediaSource,
  NoteSource,
  PublicFeatureFlags,
} from "./types";

const CATALOG_KEY = "notebooks:backend:api:v1:catalog";
const NOTES_KEY = "notebooks:backend:api:v1:notes";
const BUNDLES_KEY = "notebooks:backend:api:v1:bundles";
const MEDIA_KEY = "notebooks:backend:api:v1:media";
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const COMMIT_PATTERN = /^[a-f0-9]{40,64}$/;
export const PUBLIC_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const OWNER_REPOSITORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const KINDS = new Set<CatalogKind>(["subject", "chapter", "note", "media", "bundle"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function validDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 1024) return false;
  if (value.includes("\\") || value.includes("\0") || /[\u0000-\u001f\u007f]/.test(value)) return false;
  const segments = value.split("/");
  return !value.startsWith("/")
    && segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function validGitHubSource(value: Record<string, unknown>): boolean {
  return typeof value.owner === "string"
    && OWNER_REPOSITORY_PATTERN.test(value.owner)
    && value.owner !== "."
    && value.owner !== ".."
    && typeof value.repository === "string"
    && OWNER_REPOSITORY_PATTERN.test(value.repository)
    && value.repository !== "."
    && value.repository !== ".."
    && typeof value.commitSha === "string"
    && COMMIT_PATTERN.test(value.commitSha)
    && validPath(value.path);
}

function parseCatalogEntry(value: unknown): CatalogEntry | null {
  const entry = asRecord(value);
  if (
    !entry
    || typeof entry.id !== "string"
    || typeof entry.title !== "string"
    || entry.title.length < 1
    || entry.title.length > 256
    || typeof entry.kind !== "string"
    || !KINDS.has(entry.kind as CatalogKind)
    || (entry.kind === "media"
      ? normalizeMediaPath(entry.id) === null
      : !PUBLIC_ID_PATTERN.test(entry.id))
    || !validDate(entry.updatedAt)
    || typeof entry.contentSha256 !== "string"
    || !SHA256_PATTERN.test(entry.contentSha256)
  ) return null;
  if (entry.parentId !== undefined && entry.parentId !== null
      && (typeof entry.parentId !== "string" || !PUBLIC_ID_PATTERN.test(entry.parentId))) return null;
  if (entry.bundleId !== undefined && entry.bundleId !== null
      && (typeof entry.bundleId !== "string" || !PUBLIC_ID_PATTERN.test(entry.bundleId))) return null;
  return {
    id: entry.id,
    title: entry.title,
    kind: entry.kind as CatalogKind,
    ...(entry.parentId !== undefined ? { parentId: entry.parentId as string | null } : {}),
    updatedAt: entry.updatedAt,
    contentSha256: entry.contentSha256,
    ...(entry.bundleId !== undefined ? { bundleId: entry.bundleId as string | null } : {}),
  };
}

function parseCatalogIndex(value: unknown): CatalogIndex | null {
  const index = asRecord(value);
  if (
    !index
    || typeof index.revision !== "string"
    || index.revision.length < 1
    || index.revision.length > 128
    || !Array.isArray(index.items)
    || index.items.length > 20_000
  ) return null;
  const items = index.items.map(parseCatalogEntry);
  if (items.some((entry) => entry === null)) return null;
  const ids = new Set(items.map((entry) => (entry as CatalogEntry).id));
  if (ids.size !== items.length) return null;

  const flags = asRecord(index.flags);
  if (
    !flags
    || typeof flags.mdxEnabled !== "boolean"
    || typeof flags.mdxStyledRendering !== "boolean"
    || typeof flags.minimumClientVersion !== "string"
    || !/^\d+\.\d+\.\d+$/.test(flags.minimumClientVersion)
  ) return null;

  return {
    revision: index.revision,
    items: items as CatalogEntry[],
    flags: flags as unknown as PublicFeatureFlags,
  };
}

function parseNoteSource(value: unknown): NoteSource | null {
  const source = asRecord(value);
  if (
    !source
    || !validGitHubSource(source)
    || typeof source.sha256 !== "string"
    || !SHA256_PATTERN.test(source.sha256)
    || !validDate(source.updatedAt)
  ) return null;
  return source as unknown as NoteSource;
}

function parseBundleSource(value: unknown): BundleSource | null {
  const source = asRecord(value);
  if (
    !source
    || !validGitHubSource(source)
    || typeof source.sourceRevision !== "string"
    || !COMMIT_PATTERN.test(source.sourceRevision)
    || source.sourceRevision !== source.commitSha
    || typeof source.manifestSha256 !== "string"
    || !SHA256_PATTERN.test(source.manifestSha256)
    || typeof source.bundleSha256 !== "string"
    || !SHA256_PATTERN.test(source.bundleSha256)
  ) return null;

  const entry = asRecord(source.manifestEntry);
  if (
    !entry
    || !validPath(entry.entryPath)
    || typeof entry.sourceSha256 !== "string"
    || !SHA256_PATTERN.test(entry.sourceSha256)
    || entry.bundleSha256 !== source.bundleSha256
    || !Array.isArray(entry.assets)
    || entry.assets.length > 100
  ) return null;
  const assets = entry.assets.map((assetValue) => {
    const asset = asRecord(assetValue);
    if (
      !asset
      || !validPath(asset.path)
      || typeof asset.sha256 !== "string"
      || !SHA256_PATTERN.test(asset.sha256)
      || typeof asset.mediaType !== "string"
      || !/^(?:application\/pdf|image\/(?:jpeg|png|webp))$/.test(asset.mediaType)
    ) return null;
    return asset;
  });
  if (assets.some((asset) => asset === null)) return null;
  return {
    ...source,
    manifestEntry: entry as unknown as BundleManifestEntry,
  } as unknown as BundleSource;
}

function mediaTypeForPath(path: string): string | null {
  const extension = path.split(".").at(-1)?.toLowerCase();
  switch (extension) {
    case "pdf": return "application/pdf";
    case "jpg":
    case "jpeg": return "image/jpeg";
    case "png": return "image/png";
    case "webp": return "image/webp";
    default: return null;
  }
}

function parseMediaSource(value: unknown, requestedPath: string): MediaSource | null {
  const source = asRecord(value);
  if (
    !source
    || !validGitHubSource(source)
    || source.path !== requestedPath
    || typeof source.sha256 !== "string"
    || !SHA256_PATTERN.test(source.sha256)
    || !mediaTypeForPath(requestedPath)
  ) return null;
  return source as unknown as MediaSource;
}

async function readRequired(key: string): Promise<unknown> {
  const value = await readJson(key);
  if (value === null) throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The content index is unavailable.");
  return value;
}

export async function getCatalogIndex(): Promise<CatalogIndex> {
  const index = parseCatalogIndex(await readRequired(CATALOG_KEY));
  if (!index) throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The catalog index is invalid.");
  return index;
}

export async function getNoteSource(id: string): Promise<NoteSource> {
  if (!PUBLIC_ID_PATTERN.test(id)) throw new ApiFailure(400, "BAD_REQUEST", "The note identifier is invalid.");
  const catalogEntry = (await getCatalogIndex()).items.find((entry) => entry.id === id);
  if (!catalogEntry || (catalogEntry.kind !== "note" && catalogEntry.kind !== "chapter")) {
    throw new ApiFailure(404, "NOT_FOUND", "The requested note was not found.");
  }
  const index = asRecord(await readRequired(NOTES_KEY));
  if (!index) throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The note index is invalid.");
  const value = index[id];
  if (value === undefined) throw new ApiFailure(404, "NOT_FOUND", "The requested note was not found.");
  const source = parseNoteSource(value);
  if (!source) throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The note metadata could not be verified.");
  if (source.sha256 !== catalogEntry.contentSha256) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The note metadata does not match the catalog.");
  }
  return source;
}

export async function getBundleSource(id: string): Promise<BundleSource> {
  if (!PUBLIC_ID_PATTERN.test(id)) throw new ApiFailure(400, "BAD_REQUEST", "The bundle identifier is invalid.");
  const catalogEntries = (await getCatalogIndex()).items;
  const catalogEntry = catalogEntries.find((entry) => entry.kind === "bundle" && entry.id === id);
  const linkedEntry = catalogEntries.find((entry) => entry.bundleId === id);
  if (!catalogEntry && !linkedEntry) {
    throw new ApiFailure(404, "NOT_FOUND", "The requested bundle was not found.");
  }
  const index = asRecord(await readRequired(BUNDLES_KEY));
  if (!index) throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The bundle index is invalid.");
  const value = index[id];
  if (value === undefined) throw new ApiFailure(404, "NOT_FOUND", "The requested bundle was not found.");
  const source = parseBundleSource(value);
  if (!source) throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The bundle metadata could not be verified.");
  if (catalogEntry && source.bundleSha256 !== catalogEntry.contentSha256) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The bundle metadata does not match the catalog.");
  }
  return source;
}

export function normalizeMediaPath(path: string): string | null {
  if (
    !path
    || Buffer.byteLength(path, "utf8") > 1024
    || path.split("/").length > 16
    || path.startsWith("/")
    || path.includes("\\")
    || path.includes("\0")
    || /[\u0000-\u001f\u007f]/.test(path)
  ) return null;
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return path;
}

export async function getMediaSource(path: string): Promise<MediaSource> {
  const normalized = normalizeMediaPath(path);
  if (!normalized) throw new ApiFailure(400, "BAD_REQUEST", "The media path is invalid.");
  const catalogEntry = (await getCatalogIndex()).items.find(
    (entry) => entry.kind === "media" && entry.id === normalized,
  );
  if (!catalogEntry) throw new ApiFailure(404, "NOT_FOUND", "The requested media was not found.");
  const index = asRecord(await readRequired(MEDIA_KEY));
  if (!index) throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The media index is invalid.");
  const value = index[normalized];
  if (value === undefined) throw new ApiFailure(404, "NOT_FOUND", "The requested media was not found.");
  const source = parseMediaSource(value, normalized);
  if (!source) throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The media metadata could not be verified.");
  if (source.sha256 !== catalogEntry.contentSha256) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The media metadata does not match the catalog.");
  }
  return source;
}

export function mediaContentType(path: string): string | null {
  return mediaTypeForPath(path);
}
