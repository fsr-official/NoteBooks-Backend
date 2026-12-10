import packageInfo from "../../../package.json";
import { CACHE_CONTROL, PAGINATION } from "@/lib/limits";
import { ApiFailure, withApiErrors } from "./errors";
import { getChapterBundleDocument } from "./chapter-bundles";
import { getDesmosScriptDocument } from "./desmos";
import { CONTENT_LIMITS, decodeUtf8, fetchVerifiedContent, sha256 } from "./content";
import { getPublicFeatureFlags } from "./feature-flags";
import { checkRedisReady } from "./redis";
import {
  getBundleSource,
  getCatalogIndex,
  getMediaSource,
  getNoteSource,
  mediaContentType,
  PUBLIC_ID_PATTERN,
} from "./read-models";
import {
  IMMUTABLE_CACHE_CONTROL,
  jsonRepresentation,
  mediaRepresentation,
  validateConditionalHeader,
} from "./responses";
import type { BundleSource } from "./types";

const MAX_CURSOR_LENGTH = PAGINATION.maxCursorLength;
const DEFAULT_PAGE_LIMIT = PAGINATION.defaultLimit;
const MAX_PAGE_LIMIT = PAGINATION.maxLimit;
function parseLimit(url: URL): number {
  const values = url.searchParams.getAll("limit");
  if (values.length > 1) throw new ApiFailure(400, "BAD_REQUEST", "The page limit is invalid.");
  if (values.length === 0) return DEFAULT_PAGE_LIMIT;
  if (!/^[0-9]{1,3}$/.test(values[0])) {
    throw new ApiFailure(400, "BAD_REQUEST", "The page limit is invalid.");
  }
  const limit = Number(values[0]);
  if (limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new ApiFailure(400, "BAD_REQUEST", "The page limit is outside the supported range.");
  }
  return limit;
}

function parseCursor(url: URL, revision: string): number {
  const values = url.searchParams.getAll("cursor");
  if (values.length > 1) throw new ApiFailure(400, "BAD_REQUEST", "The page cursor is invalid.");
  if (values.length === 0) return 0;
  const encoded = values[0];
  if (!encoded || encoded.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new ApiFailure(400, "BAD_REQUEST", "The page cursor is invalid.");
  }
  let parsed: unknown;
  try {
    const decoded = Buffer.from(encoded, "base64url");
    if (decoded.toString("base64url") !== encoded) {
      throw new Error("Non-canonical cursor");
    }
    parsed = JSON.parse(decoded.toString("utf8")) as unknown;
  } catch {
    throw new ApiFailure(400, "BAD_REQUEST", "The page cursor is invalid.");
  }
  if (
    typeof parsed !== "object"
    || parsed === null
    || !("revision" in parsed)
    || parsed.revision !== revision
    || !("offset" in parsed)
    || typeof parsed.offset !== "number"
    || !Number.isSafeInteger(parsed.offset)
    || parsed.offset < 0
  ) throw new ApiFailure(400, "BAD_REQUEST", "The page cursor is invalid or stale.");
  return parsed.offset;
}

function createCursor(revision: string, offset: number): string {
  return Buffer.from(JSON.stringify({ revision, offset }), "utf8").toString("base64url");
}

export async function getCatalog(request: Request): Promise<Response> {
  return withApiErrors(async () => {
    validateConditionalHeader(request);
    const url = new URL(request.url);
    if ([...url.searchParams.keys()].some((key) => key !== "limit" && key !== "cursor")) {
      throw new ApiFailure(400, "BAD_REQUEST", "The catalog query contains an unsupported parameter.");
    }
    const limit = parseLimit(url);
    const index = await getCatalogIndex();
    const offset = parseCursor(url, index.revision);
    if (offset > index.items.length) {
      throw new ApiFailure(400, "BAD_REQUEST", "The page cursor is invalid.");
    }
    const items = index.items.slice(offset, offset + limit);
    const nextOffset = offset + items.length;
    const nextCursor = nextOffset < index.items.length
      ? createCursor(index.revision, nextOffset)
      : null;
    const flags = await getPublicFeatureFlags();
    return jsonRepresentation(request, {
      revision: index.revision,
      items,
      page: { nextCursor, limit },
      flags,
    });
  });
}

export async function getNote(request: Request, id: string): Promise<Response> {
  return withApiErrors(async () => {
    validateConditionalHeader(request);
    if (!PUBLIC_ID_PATTERN.test(id)) {
      throw new ApiFailure(400, "BAD_REQUEST", "The note identifier is invalid.");
    }
    const source = await getNoteSource(id);
    const bytes = await fetchVerifiedContent(source, source.sha256, CONTENT_LIMITS.note);
    const content = decodeUtf8(bytes);
    if (sha256(bytes) !== source.sha256) {
      throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The note did not match its catalog digest.");
    }
    return jsonRepresentation(request, {
      id,
      contentType: "text/markdown; charset=utf-8",
      content,
      contentSha256: source.sha256,
      updatedAt: source.updatedAt,
    });
  });
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The bundle manifest is invalid.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The bundle manifest is invalid.");
}

function verifyBundleManifest(source: BundleSource): void {
  const manifestHash = sha256(new TextEncoder().encode(canonicalJson(source.manifestEntry)));
  if (manifestHash !== source.manifestSha256) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The bundle manifest digest is invalid.");
  }
}

export async function getBundle(request: Request, id: string): Promise<Response> {
  return withApiErrors(async () => {
    validateConditionalHeader(request);
    if (!PUBLIC_ID_PATTERN.test(id)) {
      throw new ApiFailure(400, "BAD_REQUEST", "The bundle identifier is invalid.");
    }
    const source = await getBundleSource(id);
    verifyBundleManifest(source);
    const bytes = await fetchVerifiedContent(source, source.bundleSha256, CONTENT_LIMITS.bundle);
    const bundle = decodeUtf8(bytes);
    const document = {
      id,
      sourceRevision: source.sourceRevision,
      manifestSha256: source.manifestSha256,
      manifestEntry: source.manifestEntry,
      bundleSha256: source.bundleSha256,
      bundle,
    };
    return jsonRepresentation(request, document, IMMUTABLE_CACHE_CONTROL);
  });
}

export async function getChapterBundleV3(request: Request, id: string): Promise<Response> {
  return withApiErrors(async () => {
    validateConditionalHeader(request);
    const document = await getChapterBundleDocument(id);
    return jsonRepresentation(request, document, IMMUTABLE_CACHE_CONTROL);
  });
}

export async function getDesmos(request: Request, kind: string): Promise<Response> {
  return withApiErrors(async () => {
    validateConditionalHeader(request);
    const document = await getDesmosScriptDocument(kind);
    return jsonRepresentation(request, document, "public, max-age=300, must-revalidate");
  });
}

export async function getMedia(request: Request, path: string): Promise<Response> {
  return withApiErrors(async () => {
    validateConditionalHeader(request);
    const source = await getMediaSource(path);
    const contentType = mediaContentType(path);
    if (!contentType) throw new ApiFailure(404, "NOT_FOUND", "The requested media was not found.");
    const bytes = await fetchVerifiedContent(source, source.sha256, CONTENT_LIMITS.media);
    return mediaRepresentation(request, bytes, contentType);
  });
}

export async function getHealth(): Promise<Response> {
  return withApiErrors(async () => {
    await checkRedisReady();
    return Response.json({ status: "ok", checkedAt: new Date().toISOString() }, {
      headers: {
        "Cache-Control": CACHE_CONTROL.noStore,
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
}

export async function getVersion(request: Request): Promise<Response> {
  return withApiErrors(async () => {
    const flags = await getPublicFeatureFlags();
    return jsonRepresentation(request, {
      apiVersion: "1",
      minimumClientVersion: flags.minimumClientVersion,
      serverVersion: packageInfo.version,
    });
  });
}
