import "server-only";

import { getPublicFeatureFlags } from "@/lib/api-v1/feature-flags";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { withPublicClient } from "@/lib/auth/public-route";
import { jsonRepresentation } from "@/lib/api-v1/responses";

export const runtime = "nodejs";

/** Public client feature flags. */
export async function GET(request: Request): Promise<Response> {
  return withPublicClient(request, ["read:catalog"], async () => {
    const flags = await getPublicFeatureFlags();
    return jsonRepresentation(request, flags, "no-store");
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
