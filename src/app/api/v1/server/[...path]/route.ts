import { getServerPointer, normalizePointerSubjectPath, pointerCacheControl } from "@/lib/api-v2/pointer";
import { withApiErrors } from "@/lib/api-v1/errors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { withPublicClient } from "@/lib/auth/public-route";

export const runtime = "nodejs";

/**
 * The manifest pointer for a published subject.
 *
 * The caller is a registered first-party client with the `read:catalog` scope. The response is
 * a pointer to the pinned manifest, never the manifest itself, and it carries an ETag and the
 * shared-cache directive for a first-party caller.
 */
export async function GET(request: Request): Promise<Response> {
  return withPublicClient(request, ["read:catalog"], () => withApiErrors(async () => {
    const subjectPath = normalizePointerSubjectPath(request.url);
    const pointer = await getServerPointer(subjectPath);
    return jsonRepresentation(request, pointer, pointerCacheControl("first-party"));
  }));
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET"]);
}
