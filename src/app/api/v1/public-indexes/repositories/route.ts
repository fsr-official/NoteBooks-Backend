import "server-only";

import { ApiFailure } from "@/lib/api-v1/errors";
import { getPublicRepositoryIndex } from "@/lib/api-v1/public-indexes";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { withPublicClient } from "@/lib/auth/public-route";
import { jsonRepresentation, validateConditionalHeader } from "@/lib/api-v1/responses";

export const runtime = "nodejs";

export function GET(request: Request): Promise<Response> {
  return withPublicClient(request, ["read:catalog"], async () => {
    validateConditionalHeader(request);
    const url = new URL(request.url);
    if ([...url.searchParams.keys()].length > 0) {
      throw new ApiFailure(400, "BAD_REQUEST", "The repository index query must be empty.");
    }
    const index = await getPublicRepositoryIndex();
    return jsonRepresentation(request, index);
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
