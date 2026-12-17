import { handleCorsPreflight } from "@/lib/auth/cors";
import { readJsonBody, ApiFailure } from "@/lib/api-v1/errors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { withPublicClient } from "@/lib/auth/public-route";
import { consumeAuthRateLimit } from "@/lib/api-v1/account-security";
import { proxySignup } from "@/lib/api-v1/auth-ops";

export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return withPublicClient(request, [], async () => {
    const identifier = `signup:${request.headers.get("x-forwarded-for") ?? "unknown"}`;
    const result = await consumeAuthRateLimit("email-signup", identifier);
    if (!result.allowed) {
      const headers: Record<string, string> = {
        "RateLimit-Limit": String(result.limit),
        "RateLimit-Remaining": String(result.remaining),
      };
      if (result.retryAfterSeconds) headers["Retry-After"] = String(result.retryAfterSeconds);
      throw new ApiFailure(429, "RATE_LIMITED", "Too many signup attempts.", headers);
    }
    const body = await readJsonBody(request, 64 * 1024);
    const session = await proxySignup(body);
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
