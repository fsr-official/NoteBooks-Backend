import { handleCorsPreflight } from "@/lib/auth/cors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { withPublicClient } from "@/lib/auth/public-route";

export const runtime = "nodejs";

/** Serve the public Turnstile site key at runtime so the client needs no env var. */
export async function GET(request: Request): Promise<Response> {
  return withPublicClient(request, [], async () => {
    const siteKey = process.env.TURNSTILE_SITE_KEY?.trim() ?? "";
    const isProduction = process.env.NODE_ENV === "production";
    return jsonRepresentation(request, { siteKey, isProduction }, "no-store");
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
