import { postMySession } from "@/lib/api-v1/user-data";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { requireUserBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export function POST(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async (client) => {
    const user = await requireUserBearer(request, client);
    return postMySession(request, user.id);
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["POST"]);
}
