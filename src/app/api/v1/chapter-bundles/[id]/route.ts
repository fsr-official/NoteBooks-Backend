import { getChapterBundleV3 } from "@/lib/api-v1/routes";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { withPublicClient } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withPublicClient(request, ["read:notes"], () => getChapterBundleV3(request, id));
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
