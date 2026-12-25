import { exchangeGitHubCode } from "@/lib/api-v1/github-token";
import { ApiFailure, readJsonBody } from "@/lib/api-v1/errors";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { requireUserBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";
import { storeGitHubToken } from "@/lib/api-v1/auth-ops";

export const runtime = "nodejs";

function githubCodeBody(value: unknown): string {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || typeof (value as Record<string, unknown>).code !== "string"
    || !(value as Record<string, unknown>).code
  ) {
    throw new ApiFailure(400, "BAD_REQUEST", "A GitHub OAuth code is required.");
  }
  return (value as Record<string, unknown>).code as string;
}

export async function POST(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async (client) => {
    const { id: authUserId } = await requireUserBearer(request, client);
    const code = githubCodeBody(await readJsonBody(request, 1024));
    const { accessToken } = await exchangeGitHubCode(code);

    // Fetch GitHub user identity to store alongside the token.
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
      throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Unable to reach GitHub.");
    }
    if (!ghResponse.ok) {
      throw new ApiFailure(401, "UNAUTHORIZED", "Unable to verify the GitHub account.");
    }
    let ghUser: unknown;
    try {
      ghUser = await ghResponse.json();
    } catch {
      throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "GitHub returned an invalid response.");
    }
    if (
      typeof ghUser !== "object"
      || ghUser === null
      || Array.isArray(ghUser)
      || typeof (ghUser as Record<string, unknown>).id !== "number"
      || typeof (ghUser as Record<string, unknown>).login !== "string"
    ) {
      throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "GitHub returned an invalid response.");
    }

    const user = ghUser as Record<string, unknown>;
    await storeGitHubToken(
      authUserId,
      accessToken,
      String(user.id),
      user.login as string,
    );

    return jsonRepresentation(
      request,
      {
        access_token: accessToken,
        github_user_id: String(user.id),
        github_username: user.login as string,
      },
      "no-store",
    );
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["POST"]);
}
