import "server-only";

import { ApiFailure } from "@/lib/api-v1/errors";
import { getPublicTreeIndex } from "@/lib/api-v1/public-indexes";
import { jsonRepresentation, validateConditionalHeader } from "@/lib/api-v1/responses";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { withPublicClient } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export function GET(
  request: Request,
  context: { params: Promise<{ group: string }> },
): Promise<Response> {
  return withPublicClient(request, ["read:catalog"], async () => {
    validateConditionalHeader(request);
    const url = new URL(request.url);
    if ([...url.searchParams.keys()].length > 0) {
      throw new ApiFailure(400, "BAD_REQUEST", "The tree query must be empty.");
    }
    const { group } = await context.params;
    const index = await getPublicTreeIndex(group);
    return jsonRepresentation(request, index);
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
