import { handleCorsPreflight } from "@/lib/auth/cors";
import { readJsonBody, ApiFailure } from "@/lib/api-v1/errors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { requireUserBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";
import { getCurrentUser } from "@/lib/api-v1/auth-ops";

export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async (client) => {
    const { id: userId } = await requireUserBearer(request, client);
    const authorization = request.headers.get("authorization");
    const match = authorization && /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(authorization);
    if (!match) {
      throw new ApiFailure(401, "UNAUTHORIZED", "A valid bearer token is required.");
    }
    const user = await getCurrentUser(match[1]);
    return jsonRepresentation(
      request,
      {
        id: user.id,
        email: user.email,
        user_metadata: user.userMetadata,
        app_metadata: user.appMetadata,
        needs_setup: false,
      },
      "no-store",
    );
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
