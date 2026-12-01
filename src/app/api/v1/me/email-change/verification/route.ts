import { postEmailChangeVerification } from "@/lib/api-v1/account-security";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { requireUserBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export function POST(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async (client) => {
    const user = await requireUserBearer(request, client);
    return postEmailChangeVerification(request, { authUserId: user.id });
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["POST"]);
}
