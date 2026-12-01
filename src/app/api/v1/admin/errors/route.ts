import { listErrors } from "@/lib/api-v1/admin";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { requireAdminBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export function GET(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["admin:*"], async (client) => {
    await requireAdminBearer(request, client);
    return listErrors(request);
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
