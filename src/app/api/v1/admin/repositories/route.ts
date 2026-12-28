import "server-only";

import { listRepositories, parseRepositoryCreate, createRepository } from "@/lib/api-v1/admin-repositories";
import { readJsonBody } from "@/lib/api-v1/errors";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { requireAdminBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export function GET(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["admin:*"], async (client) => {
    await requireAdminBearer(request, client);
    const items = await listRepositories();
    return Response.json({ items, page: { nextCursor: null, limit: items.length } }, {
      headers: { "Cache-Control": "no-store" },
    });
  });
}

export function POST(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["admin:*"], async (client) => {
    const actor = await requireAdminBearer(request, client);
    const input = parseRepositoryCreate(await readJsonBody(request, 16 * 1024));
    const { repo, secret } = await createRepository(input, actor.id);
    return Response.json({ repo, secret }, { status: 201, headers: { "Cache-Control": "no-store" } });
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET", "POST"]);
}
