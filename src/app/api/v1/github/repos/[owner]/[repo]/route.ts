import { handleCorsPreflight } from "@/lib/auth/cors";
import { ApiFailure, readJsonBody } from "@/lib/api-v1/errors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { requireUserBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";
import { removeGitHubRepo, toggleGitHubRepo } from "@/lib/api-v1/auth-ops";

export const runtime = "nodejs";

export async function DELETE(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async () => {
    const authUserId = await requireUserBearer(request);
    const { searchParams } = new URL(request.url);
    const owner = searchParams.get("owner");
    const repo = searchParams.get("repo");
    if (!owner || !repo) {
      throw new ApiFailure(422, "VALIDATION_FAILED", "owner and repo query parameters are required.");
    }
    await removeGitHubRepo(authUserId, owner, repo);
    return jsonRepresentation(request, { ok: true }, "no-store");
  });
}

export async function PATCH(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async () => {
    const authUserId = await requireUserBearer(request);
    const { searchParams } = new URL(request.url);
    const owner = searchParams.get("owner");
    const repo = searchParams.get("repo");
    if (!owner || !repo) {
      throw new ApiFailure(422, "VALIDATION_FAILED", "owner and repo query parameters are required.");
    }
    const body = await readJsonBody(request, 256);
    if (
      typeof body !== "object"
      || body === null
      || Array.isArray(body)
      || typeof (body as Record<string, unknown>).isEnabled !== "boolean"
    ) {
      throw new ApiFailure(422, "VALIDATION_FAILED", "isEnabled (boolean) is required.");
    }
    await toggleGitHubRepo(authUserId, `${owner}/${repo}`, owner, repo, (body as Record<string, unknown>).isEnabled);
    return jsonRepresentation(request, { ok: true }, "no-store");
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["DELETE", "PATCH"]);
}
