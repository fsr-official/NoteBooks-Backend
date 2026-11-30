import { getMedia } from "@/lib/api-v1/routes";
import { ApiFailure, withApiErrors } from "@/lib/api-v1/errors";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { withPublicClient } from "@/lib/auth/public-route";

export const runtime = "nodejs";

function getRawPathname(requestUrl: string): string | null {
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

function validateRawMediaPath(requestUrl: string): void {
  const pathname = getRawPathname(requestUrl);
  const prefix = "/api/v1/media/";
  if (!pathname?.startsWith(prefix)) {
    throw new ApiFailure(400, "BAD_REQUEST", "The media path is invalid.");
  }

  const rawPath = pathname.slice(prefix.length);
  if (/%(?:2f|5c)/i.test(rawPath)) {
    throw new ApiFailure(400, "BAD_REQUEST", "Encoded path separators are not allowed.");
  }

  for (const segment of rawPath.split("/")) {
    let decodedSegment: string;
    try {
      decodedSegment = decodeURIComponent(segment);
    } catch {
      throw new ApiFailure(400, "BAD_REQUEST", "The media path encoding is invalid.");
    }
    if (decodedSegment === "." || decodedSegment === "..") {
      throw new ApiFailure(400, "BAD_REQUEST", "Dot segments are not allowed.");
    }
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return withPublicClient(request, ["read:media"], () => withApiErrors(async () => {
    validateRawMediaPath(request.url);
    const { path } = await context.params;
    return getMedia(request, path.join("/"));
  }));
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
