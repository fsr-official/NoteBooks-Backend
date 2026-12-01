import { setClientControls } from "@/lib/api-v1/admin";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { requireAdminBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ clientId: string }> };

export function PUT(request: Request, context: RouteContext): Promise<Response> {
  return withClientAuthentication(request, ["admin:*"], async (client) => {
    const actor = await requireAdminBearer(request, client);
    const { clientId } = await context.params;
    return setClientControls(request, clientId, actor.id);
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["PUT"]);
}
