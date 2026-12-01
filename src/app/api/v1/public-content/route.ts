import "server-only";

import { getIndexedPublicText } from "@/lib/api-v1/public-reader";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { withPublicClient } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export function GET(request: Request): Promise<Response> {
  return withPublicClient(request, ["read:notes"], () => getIndexedPublicText(request));
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
