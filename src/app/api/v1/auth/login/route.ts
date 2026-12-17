import { handleCorsPreflight } from "@/lib/auth/cors";
import { readJsonBody } from "@/lib/api-v1/errors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { withPublicClient } from "@/lib/auth/public-route";
import { proxyLogin } from "@/lib/api-v1/auth-ops";

export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return withPublicClient(request, [], async () => {
    const body = await readJsonBody(request, 64 * 1024);
    const session = await proxyLogin(body);
    return jsonRepresentation(
      request,
      {
        access_token: session.accessToken,
        refresh_token: session.refreshToken,
        user: { id: session.userId, email: session.email },
      },
      "no-store",
    );
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["POST"]);
}
