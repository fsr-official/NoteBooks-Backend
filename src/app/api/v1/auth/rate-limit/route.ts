import { postAuthRateLimit } from "@/lib/api-v1/account-security";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { withPublicClient } from "@/lib/auth/public-route";

export const runtime = "nodejs";

export function POST(request: Request): Promise<Response> {
  return withPublicClient(request, [], () => postAuthRateLimit(request));
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["POST"]);
}
