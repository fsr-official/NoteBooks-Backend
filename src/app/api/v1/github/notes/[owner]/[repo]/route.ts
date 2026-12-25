import { handleCorsPreflight } from "@/lib/auth/cors";
import { ApiFailure } from "@/lib/api-v1/errors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { requireUserBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";
import { getGitHubToken, fetchGitHubContent } from "@/lib/api-v1/auth-ops";

export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async (client) => {
    const { id: authUserId } = await requireUserBearer(request, client);
    const { searchParams } = new URL(request.url);
    const owner = searchParams.get("owner");
    const repo = searchParams.get("repo");
    const path = searchParams.get("path");
    if (!owner || !repo || !path) {
      throw new ApiFailure(422, "VALIDATION_FAILED", "owner, repo, and path query parameters are required.");
    }

    const token = await getGitHubToken(authUserId);
    if (!token) {
      throw new ApiFailure(401, "UNAUTHORIZED", "No GitHub account is linked. Link your GitHub account first.");
    }

    const result = await fetchGitHubContent(token, owner, repo, path);
    return jsonRepresentation(
      request,
      {
        content: result.content,
        sha: result.sha,
        size: result.size,
        downloadUrl: result.downloadUrl,
      },
      "no-store",
    );
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
