import { handleCorsPreflight } from "@/lib/auth/cors";
import { ApiFailure, readJsonBody } from "@/lib/api-v1/errors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { requireUserBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";
import { addGitHubRepo, listUserGitHubRepos } from "@/lib/api-v1/auth-ops";

export const runtime = "nodejs";

function repoBody(value: unknown): { repoFullName: string; repoOwner: string; repoName: string } {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || typeof (value as Record<string, unknown>).repoFullName !== "string"
    || !(value as Record<string, unknown>).repoFullName
    || typeof (value as Record<string, unknown>).repoOwner !== "string"
    || !(value as Record<string, unknown>).repoOwner
    || typeof (value as Record<string, unknown>).repoName !== "string"
    || !(value as Record<string, unknown>).repoName
  ) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "repoFullName, repoOwner, and repoName are required.");
  }
  const body = value as { repoFullName: string; repoOwner: string; repoName: string };
  return {
    repoFullName: body.repoFullName.trim(),
    repoOwner: body.repoOwner.trim(),
    repoName: body.repoName.trim(),
  };
}

export async function GET(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async (client) => {
    const { id: authUserId } = await requireUserBearer(request, client);
    const repos = await listUserGitHubRepos(authUserId);
    return jsonRepresentation(request, { repos }, "no-store");
  });
}

export async function POST(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async (client) => {
    const { id: authUserId } = await requireUserBearer(request, client);
    const body = repoBody(await readJsonBody(request, 4096));
    await addGitHubRepo(authUserId, body.repoFullName, body.repoOwner, body.repoName);
    return jsonRepresentation(
      request,
      { ok: true, repoFullName: body.repoFullName },
      "no-store",
    );
  });
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET", "POST"]);
}
