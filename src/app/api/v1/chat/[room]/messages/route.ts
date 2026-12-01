import { getChatMessages, postChatMessage } from "@/lib/api-v1/chat";
import { getAccountIdentity } from "@/lib/api-v1/user-data";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { requireUserBearer } from "@/lib/auth/authorization";
import { withClientAuthentication, withPublicClient } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ room: string }> },
): Promise<Response> {
  const { room } = await context.params;
  return withPublicClient(request, ["read:notes"], () => getChatMessages(request, room));
}

export async function POST(
  request: Request,
  context: { params: Promise<{ room: string }> },
): Promise<Response> {
  const { room } = await context.params;
  return withClientAuthentication(request, ["user:data"], async (client) => {
    const user = await requireUserBearer(request, client);
    const account = await getAccountIdentity(user.id);
    return postChatMessage(request, room, account);
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET", "POST"]);
}
