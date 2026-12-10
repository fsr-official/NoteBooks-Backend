/**
 * Raw request-target helpers for routes that accept a path.
 *
 * The router hands a route handler a decoded path, which can hide an encoded separator or a
 * dot segment. These helpers read the request target as it arrived so a route can reject an
 * ambiguous encoding before it is decoded, normalised, or looked up.
 */

/** Why a raw path was rejected. */
export type RawPathProblem = "encoded-separator" | "invalid-encoding" | "dot-segment";

export type RawPathInspection =
  | { ok: true; segments: string[] }
  | { ok: false; problem: RawPathProblem };

/**
 * Extract the pathname from a request URL without normalising it.
 *
 * The path is taken verbatim between the authority and the first query or fragment delimiter,
 * so percent-encoding and dot segments are preserved exactly as they were sent.
 */
export function getRawPathname(requestUrl: string): string | null {
  const schemeEnd = requestUrl.indexOf("://");
  if (schemeEnd < 1) return null;
  const authorityStart = schemeEnd + 3;
  const pathStart = requestUrl.indexOf("/", authorityStart);
  const queryStart = requestUrl.indexOf("?", authorityStart);
  const fragmentStart = requestUrl.indexOf("#", authorityStart);
  const delimiters = [queryStart, fragmentStart].filter((index) => index >= 0);
  const firstDelimiter = delimiters.length > 0 ? Math.min(...delimiters) : requestUrl.length;

  if (pathStart < 0 || pathStart >= firstDelimiter) return "/";
  const pathEnd = delimiters.length > 0
    ? Math.min(...delimiters.filter((index) => index > pathStart))
    : requestUrl.length;
  return requestUrl.slice(pathStart, pathEnd);
}

/**
 * Extract the raw query string from a request URL, without the leading `?`.
 *
 * Returns `null` when the request carries no query at all, and an empty string when it carries
 * only a bare `?`.
 */
export function getRawQuery(requestUrl: string): string | null {
  const schemeEnd = requestUrl.indexOf("://");
  if (schemeEnd < 1) return null;
  const authorityStart = schemeEnd + 3;
  const queryStart = requestUrl.indexOf("?", authorityStart);
  if (queryStart < 0) return null;
  const fragmentStart = requestUrl.indexOf("#", authorityStart);
  if (fragmentStart >= 0 && fragmentStart < queryStart) return null;
  return requestUrl.slice(queryStart + 1, fragmentStart >= 0 ? fragmentStart : requestUrl.length);
}

/**
 * Split a raw path into its decoded segments, rejecting ambiguous encodings.
 *
 * An encoded separator is rejected before decoding, because decoding it would silently change
 * the shape of the path. Each segment is then decoded exactly once, and a decoded dot segment
 * is rejected.
 */
export function inspectRawPath(rawPath: string): RawPathInspection {
  if (/%(?:2f|5c)/i.test(rawPath)) {
    return { ok: false, problem: "encoded-separator" };
  }

  const segments: string[] = [];
  for (const segment of rawPath.split("/")) {
    let decodedSegment: string;
    try {
      decodedSegment = decodeURIComponent(segment);
    } catch {
      return { ok: false, problem: "invalid-encoding" };
    }
    if (decodedSegment === "." || decodedSegment === "..") {
      return { ok: false, problem: "dot-segment" };
    }
    segments.push(decodedSegment);
  }

  return { ok: true, segments };
}
