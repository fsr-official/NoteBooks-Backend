import { getMedia } from "@/lib/api-v1/routes";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const { path } = await context.params;
  return getMedia(request, path.join("/"));
}
