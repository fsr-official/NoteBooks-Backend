import { getMedia } from "@/lib/api-v1/routes";
import { ApiFailure, withApiErrors } from "@/lib/api-v1/errors";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { withPublicClient } from "@/lib/auth/public-route";
import { getRawPathname, inspectRawPath } from "@/lib/raw-path";

export const runtime = "nodejs";

function validateRawMediaPath(requestUrl: string): void {
  const pathname = getRawPathname(requestUrl);
  const prefix = "/api/v1/media/";
  if (!pathname?.startsWith(prefix)) {
    throw new ApiFailure(400, "BAD_REQUEST", "The media path is invalid.");
  }

  const inspection = inspectRawPath(pathname.slice(prefix.length));
  if (inspection.ok) return;

  if (inspection.problem === "encoded-separator") {
    throw new ApiFailure(400, "BAD_REQUEST", "Encoded path separators are not allowed.");
  }
  if (inspection.problem === "invalid-encoding") {
    throw new ApiFailure(400, "BAD_REQUEST", "The media path encoding is invalid.");
  }
  throw new ApiFailure(400, "BAD_REQUEST", "Dot segments are not allowed.");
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
