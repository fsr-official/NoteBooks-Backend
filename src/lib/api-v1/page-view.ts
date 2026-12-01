import "server-only";

import { ApiFailure, readJsonBody } from "./errors";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";

const PUBLIC_ROUTES = new Set([
  "/",
  "/lowersecondary",
  "/science",
  "/commerce",
  "/humanities",
  "/developers",
]);

export async function recordPublicPageView(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if ([...url.searchParams.keys()].length > 0) {
    throw new ApiFailure(400, "BAD_REQUEST", "The page-view request cannot contain a query string.");
  }
  const payload = await readJsonBody(request, 1024);
  if (
    typeof payload !== "object"
    || payload === null
    || Array.isArray(payload)
    || Object.keys(payload).length !== 1
    || !("route" in payload)
  ) throw new ApiFailure(400, "BAD_REQUEST", "The page-view body is invalid.");
  const route = (payload as Record<string, unknown>).route;
  if (typeof route !== "string" || !PUBLIC_ROUTES.has(route)) {
    throw new ApiFailure(400, "BAD_REQUEST", "The page route is invalid.");
  }
  const result = await getSupabaseServiceClient().rpc("record_website_page_view", { p_route: route });
  if (result.error) throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The page view could not be recorded.");
  return new Response(null, { status: 204 });
}
