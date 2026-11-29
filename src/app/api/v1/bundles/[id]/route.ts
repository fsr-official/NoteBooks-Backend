import { getBundle } from "@/lib/api-v1/routes";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return getBundle(request, id);
}
