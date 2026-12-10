import "server-only";

import { ApiFailure } from "@/lib/api-v1/errors";
import { CACHE_CONTROL, PUBLICATION_LIMITS } from "@/lib/limits";
import { getRawPathname, getRawQuery, inspectRawPath } from "@/lib/raw-path";
import {
  CALLBACK_COMMIT_SHA_PATTERN,
  CALLBACK_REPOSITORY_PATTERN,
  POINTER_PATH_PATTERN,
  buildPointerResponse,
  type PointerResponse,
} from "./contracts";
import { getRepositoryBySubjectPath, getRepositoryHead } from "./publication-store";

/**
 * The manifest pointer lane: `GET /api/v1/server/{path...}`.
 *
 * The endpoint answers with a pointer to the published manifest and never with the manifest
 * body or any file bytes. The caller is a registered first-party client with the
 * `read:catalog` scope; the API-key lane, which is served privately, is not implemented yet.
 */

const POINTER_ROUTE_PREFIX = "/api/v1/server/";

/** A path segment of the configured manifest path. */
const MANIFEST_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

/** The callers the cache split distinguishes. */
export type PointerCallerKind = "first-party" | "api-key";

/**
 * The cache directive for a pointer response.
 *
 * A registered first-party caller may be served by a shared cache; an API-key caller may not,
 * because the response is private to that caller.
 */
export function pointerCacheControl(kind: PointerCallerKind): string {
  return kind === "api-key" ? CACHE_CONTROL.pointerApiKey : CACHE_CONTROL.pointerFirstParty;
}

function pathProblemMessage(problem: "encoded-separator" | "invalid-encoding" | "dot-segment"): string {
  if (problem === "encoded-separator") return "Encoded path separators are not allowed.";
  if (problem === "invalid-encoding") return "The subject path encoding is invalid.";
  return "Dot segments are not allowed.";
}

/**
 * Resolve the subject path a pointer request asks for.
 *
 * The requested path is read from the raw request target, so an encoded separator or a dot
 * segment is rejected before it can be normalised or looked up. The subject path itself is a
 * single normalised segment: anything else names no registered subject.
 */
export function normalizePointerSubjectPath(requestUrl: string): string {
  const pathname = getRawPathname(requestUrl);
  if (!pathname?.startsWith(POINTER_ROUTE_PREFIX)) {
    throw new ApiFailure(400, "BAD_REQUEST", "The subject path is invalid.");
  }

  const query = getRawQuery(requestUrl);
  if (query !== null && query.length > 0) {
    throw new ApiFailure(400, "BAD_REQUEST", "The pointer endpoint does not accept query parameters.");
  }

  const inspection = inspectRawPath(pathname.slice(POINTER_ROUTE_PREFIX.length));
  if (!inspection.ok) {
    throw new ApiFailure(400, "BAD_REQUEST", pathProblemMessage(inspection.problem));
  }

  const segments = inspection.segments.filter((segment) => segment.length > 0);
  if (segments.length !== 1) {
    throw new ApiFailure(404, "NOT_FOUND", "The requested subject does not exist.");
  }

  const subjectPath = segments[0].toLowerCase();
  if (!POINTER_PATH_PATTERN.test(subjectPath)) {
    throw new ApiFailure(404, "NOT_FOUND", "The requested subject does not exist.");
  }
  return subjectPath;
}

/** Reject a configured manifest path that could not be published safely. */
function isSafeManifestPath(value: string): boolean {
  if (value.length === 0 || value.length > PUBLICATION_LIMITS.manifestPathLength) return false;
  return value.split("/").every((segment) => (
    segment !== "."
    && segment !== ".."
    && MANIFEST_PATH_SEGMENT_PATTERN.test(segment)
  ));
}

/**
 * Reject registry values that do not belong in a published pointer.
 *
 * A registry row is server configuration, but it still has to be safe to publish: a value that
 * does not match its contract is a configuration failure, not a client error.
 */
function assertSafeRegistryValues(repository: {
  subjectPath: string;
  repository: string;
  manifestPath: string;
}): void {
  const safe = POINTER_PATH_PATTERN.test(repository.subjectPath)
    && CALLBACK_REPOSITORY_PATTERN.test(repository.repository)
    && isSafeManifestPath(repository.manifestPath);
  if (!safe) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The publication pointer is unavailable.");
  }
}

/**
 * Read the pointer for a subject path.
 *
 * A subject that is not registered answers `404`. A subject that is registered but has not
 * published a head yet answers `503 REPOSITORY_NOT_READY`, so the caller can retry.
 */
export async function getServerPointer(subjectPath: string): Promise<PointerResponse> {
  const repository = await getRepositoryBySubjectPath(subjectPath);
  if (!repository) {
    throw new ApiFailure(404, "NOT_FOUND", "The requested subject does not exist.");
  }
  if (!repository.active) {
    throw new ApiFailure(503, "REPOSITORY_NOT_READY", "The repository is not ready.");
  }
  assertSafeRegistryValues(repository);

  const head = await getRepositoryHead(repository.id);
  if (!head) {
    throw new ApiFailure(503, "REPOSITORY_NOT_READY", "The repository is not ready.");
  }
  if (!CALLBACK_COMMIT_SHA_PATTERN.test(head.commitSha)) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The publication pointer is unavailable.");
  }

  return buildPointerResponse({
    path: repository.subjectPath,
    repository: repository.repository,
    revision: head.commitSha,
    manifestPath: repository.manifestPath,
  });
}
