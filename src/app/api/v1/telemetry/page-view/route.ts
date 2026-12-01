import "server-only";

import { recordPublicPageView } from "@/lib/api-v1/page-view";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { withPublicClient } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export function POST(request: Request): Promise<Response> {
  return withPublicClient(request, [], () => recordPublicPageView(request));
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["POST"]);
}
