import { getAdminFeatureFlags, putAdminFeatureFlags } from "@/lib/api-v1/admin";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { requireAdminBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export function GET(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["admin:*"], async (client) => {
    await requireAdminBearer(request, client);
    return getAdminFeatureFlags();
  });
}

export function PUT(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["admin:*"], async (client) => {
    const actor = await requireAdminBearer(request, client);
    return putAdminFeatureFlags(request, actor.id);
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET", "PUT"]);
}
