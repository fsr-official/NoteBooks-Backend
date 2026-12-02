import "server-only";

import { getPublicMdx } from "@/lib/api-v1/public-mdx";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { withPublicClient } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export function GET(request: Request): Promise<Response> {
  return withPublicClient(request, ["read:notes"], () => getPublicMdx(request));
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
