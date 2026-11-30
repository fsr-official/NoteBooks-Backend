import { requireAdminBearer } from "@/lib/auth/authorization";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { revokeSigningKey } from "@/lib/auth/key-revocation";
import { withClientAuthentication } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export async function POST(
  request: Request,
  context: { params: Promise<{ clientId: string; keyId: string }> },
): Promise<Response> {
  return withClientAuthentication(request, ["admin:*"], async (client) => {
    const actor = await requireAdminBearer(request, client);
    const { clientId, keyId } = await context.params;
    const receipt = await revokeSigningKey(clientId, keyId, actor.id);
    return Response.json(receipt, {
      headers: { "Cache-Control": "private, no-store" },
    });
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["POST"]);
}
