import "server-only";

import { ApiFailure } from "@/lib/api-v1/errors";
import { rotateRepository } from "@/lib/api-v1/admin-repositories";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { requireAdminBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return withClientAuthentication(request, ["admin:*"], async (client) => {
    const actor = await requireAdminBearer(request, client);
    const { id } = await context.params;
    const updated = await rotateRepository(id);
    return Response.json(updated, { status: 200, headers: { "Cache-Control": "no-store" } });
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["POST"]);
}
