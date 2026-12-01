import { postAiChat } from "@/lib/api-v1/ai-chat";
import { getAccountIdentity } from "@/lib/api-v1/user-data";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { requireUserBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export function POST(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["read:notes"], async (client) => {
    const account = request.headers.get("authorization") === null
      ? null
      : await (async () => {
        const user = await requireUserBearer(request, client);
        return getAccountIdentity(user.id);
      })();
    return postAiChat(request, account);
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["POST"]);
}
