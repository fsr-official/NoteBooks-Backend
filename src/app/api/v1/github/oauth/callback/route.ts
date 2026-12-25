import { handleCorsPreflight } from "@/lib/auth/cors";
import { ApiFailure } from "@/lib/api-v1/errors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { exchangeGitHubCode } from "@/lib/api-v1/github-token";
import { storeGitHubToken } from "@/lib/api-v1/auth-ops";

export const runtime = "nodejs";

const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET?.trim();
const APP_BASE_URL = process.env.APP_BASE_URL?.trim();

function requireGitHubAppConfig(): { appBaseUrl: string } {
  if (!GITHUB_CLIENT_SECRET || !APP_BASE_URL) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub OAuth is not configured on this server.");
  }
  return { appBaseUrl: APP_BASE_URL };
}

export async function GET(request: Request): Promise<Response> {
  const { appBaseUrl } = requireGitHubAppConfig();

  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  const stateRaw = searchParams.get("state");
  const error = searchParams.get("error");

  if (error) {
    const redirectUrl = new URL(appBaseUrl);
    redirectUrl.pathname = "/auth/github/callback";
    redirectUrl.searchParams.set("error", error);
    redirectUrl.searchParams.set("next", "/");
    return Response.redirect(redirectUrl.toString());
  }

  if (!code) {
    throw new ApiFailure(400, "BAD_REQUEST", "GitHub OAuth callback is missing the authorization code.");
  }

  let state: { next: string; userId: string; ts: number } | null = null;
  if (stateRaw) {
    try {
      state = JSON.parse(Buffer.from(stateRaw, "base64url").toString("utf8"));
    } catch {
      state = null;
    }
  }
  if (!state || !state.userId || typeof state.next !== "string") {
    throw new ApiFailure(400, "BAD_REQUEST", "Invalid OAuth state parameter.");
  }

  // Exchange the code for a GitHub access token.
  const { accessToken } = await exchangeGitHubCode(code);

  // Fetch GitHub user identity.
  let ghResponse: Response;
  try {
    ghResponse = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "NoteBooks-Backend-v1",
      },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
  } catch {
    const redirectUrl = new URL(appBaseUrl);
    redirectUrl.pathname = "/auth/github/callback";
    redirectUrl.searchParams.set("error", "github_fetch_failed");
    redirectUrl.searchParams.set("next", state.next);
    return Response.redirect(redirectUrl.toString());
  }
  if (!ghResponse.ok) {
    const redirectUrl = new URL(appBaseUrl);
    redirectUrl.pathname = "/auth/github/callback";
    redirectUrl.searchParams.set("error", "github_fetch_failed");
    redirectUrl.searchParams.set("next", state.next);
    return Response.redirect(redirectUrl.toString());
  }
  let ghUser: unknown;
  try {
    ghUser = await ghResponse.json();
  } catch {
    const redirectUrl = new URL(appBaseUrl);
    redirectUrl.pathname = "/auth/github/callback";
    redirectUrl.searchParams.set("error", "github_fetch_failed");
    redirectUrl.searchParams.set("next", state.next);
    return Response.redirect(redirectUrl.toString());
  }
  if (
    typeof ghUser !== "object"
    || ghUser === null
    || Array.isArray(ghUser)
    || typeof (ghUser as Record<string, unknown>).id !== "number"
    || typeof (ghUser as Record<string, unknown>).login !== "string"
  ) {
    const redirectUrl = new URL(appBaseUrl);
    redirectUrl.pathname = "/auth/github/callback";
    redirectUrl.searchParams.set("error", "github_invalid_response");
    redirectUrl.searchParams.set("next", state.next);
    return Response.redirect(redirectUrl.toString());
  }

  const user = ghUser as Record<string, unknown>;
  await storeGitHubToken(
    state.userId,
    accessToken,
    String(user.id),
    user.login as string,
  );

  const redirectUrl = new URL(appBaseUrl);
  redirectUrl.pathname = "/auth/github/callback";
  redirectUrl.searchParams.set("linked", "github");
  redirectUrl.searchParams.set("next", state.next);
  return Response.redirect(redirectUrl.toString());
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
