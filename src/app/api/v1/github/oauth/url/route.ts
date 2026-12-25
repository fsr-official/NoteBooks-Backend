import { handleCorsPreflight } from "@/lib/auth/cors";
import { ApiFailure } from "@/lib/api-v1/errors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { requireUserBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";

export const runtime = "nodejs";

const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID?.trim();
const GITHUB_REDIRECT_URI = process.env.GITHUB_REDIRECT_URI?.trim();

function requireGitHubAppConfig(): { clientId: string; redirectUri: string } {
  if (!GITHUB_CLIENT_ID || !GITHUB_REDIRECT_URI) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub OAuth is not configured on this server.");
  }
  return { clientId: GITHUB_CLIENT_ID, redirectUri: GITHUB_REDIRECT_URI };
}

function safeNext(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/";
  return value;
}

export async function GET(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async (client) => {
    const { id: authUserId } = await requireUserBearer(request, client);
    const { clientId, redirectUri } = requireGitHubAppConfig();

    const { searchParams } = new URL(request.url);
    const next = safeNext(searchParams.get("next"));
    const state = Buffer.from(JSON.stringify({ next, userId: authUserId, ts: Date.now() })).toString("base64url");

    const url = new URL("https://github.com/login/oauth/authorize");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", "repo user:email");
    url.searchParams.set("state", state);

    return jsonRepresentation(request, { url: url.toString(), state }, "no-store");
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
