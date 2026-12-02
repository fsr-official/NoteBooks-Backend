import "server-only";

import { randomUUID } from "node:crypto";
import { ApiFailure } from "./errors";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";

const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ERROR_CODE_PATTERN = /^[A-Z0-9_]{1,64}$/;

const OPERATION_IDS: Array<[string, RegExp, string]> = [
  ["GET", /^\/api\/v1\/catalog$/, "getCatalog"],
  ["GET", /^\/api\/v1\/notes\/[^/]+$/, "getNote"],
  ["GET", /^\/api\/v1\/bundles\/[^/]+$/, "getBundle"],
  ["GET", /^\/api\/v1\/chapter-bundles\/[^/]+$/, "getChapterBundleV3"],
  ["GET", /^\/api\/v1\/desmos\/[^/]+$/, "getDesmosScript"],
  ["GET", /^\/api\/v1\/media\/.+$/, "getMedia"],
  ["GET", /^\/api\/v1\/public-indexes\/repositories$/, "getPublicRepositoryIndex"],
  ["GET", /^\/api\/v1\/public-indexes\/[^/]+\/tree$/, "getPublicTreeIndex"],
  ["GET", /^\/api\/v1\/public-content$/, "getIndexedPublicText"],
  ["GET", /^\/api\/v1\/public-mdx$/, "renderIndexedPublicMdx"],
  ["GET", /^\/api\/v1\/public-media$/, "getIndexedPublicMedia"],
  ["HEAD", /^\/api\/v1\/public-media$/, "headIndexedPublicMedia"],
  ["POST", /^\/api\/v1\/telemetry\/page-view$/, "recordPublicPageView"],
  ["GET", /^\/api\/v1\/health$/, "getHealth"],
  ["GET", /^\/api\/v1\/version$/, "getVersion"],
  ["GET", /^\/api\/v1\/me$/, "getMe"],
  ["PATCH", /^\/api\/v1\/me\/profile$/, "patchMyProfile"],
  ["POST", /^\/api\/v1\/me\/session$/, "postMySession"],
  ["GET", /^\/api\/v1\/me\/ai-usage$/, "getMyAiUsage"],
  ["POST", /^\/api\/v1\/me\/email-change\/verification$/, "postMyEmailChangeVerification"],
  ["GET", /^\/api\/v1\/me\/progress$/, "getMyProgress"],
  ["PUT", /^\/api\/v1\/me\/progress$/, "putMyProgress"],
  ["GET", /^\/api\/v1\/me\/settings$/, "getMySettings"],
  ["PUT", /^\/api\/v1\/me\/settings$/, "putMySettings"],
  ["POST", /^\/api\/v1\/ai\/chat$/, "postAiChat"],
  ["GET", /^\/api\/v1\/chat\/[^/]+\/messages$/, "getChatMessages"],
  ["POST", /^\/api\/v1\/chat\/[^/]+\/messages$/, "postChatMessage"],
  ["POST", /^\/api\/v1\/auth\/rate-limit$/, "postAuthRateLimit"],
  ["GET", /^\/api\/v1\/admin\/clients$/, "listClients"],
  ["POST", /^\/api\/v1\/admin\/clients$/, "createClient"],
  ["GET", /^\/api\/v1\/admin\/clients\/[^/]+$/, "getClient"],
  ["PATCH", /^\/api\/v1\/admin\/clients\/[^/]+$/, "editClient"],
  ["PUT", /^\/api\/v1\/admin\/clients\/[^/]+\/controls$/, "setClientControls"],
  ["POST", /^\/api\/v1\/admin\/clients\/[^/]+\/keys\/rotate$/, "rotateClientKey"],
  ["POST", /^\/api\/v1\/admin\/clients\/[^/]+\/keys\/[^/]+\/revoke$/, "revokeClientKey"],
  ["GET", /^\/api\/v1\/admin\/usage$/, "listClientUsage"],
  ["GET", /^\/api\/v1\/admin\/errors$/, "listSanitizedErrors"],
  ["GET", /^\/api\/v1\/admin\/audit$/, "listAuditEvents"],
  ["GET", /^\/api\/v1\/admin\/feature-flags$/, "getFeatureFlags"],
  ["PUT", /^\/api\/v1\/admin\/feature-flags$/, "putFeatureFlags"],
];

function operationId(request: Request): string {
  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return "unknownOperation";
  }
  const method = request.method.toUpperCase();
  return OPERATION_IDS.find(([candidateMethod, pattern]) => (
    candidateMethod === method && pattern.test(pathname)
  ))?.[2] ?? "unknownOperation";
}

async function readErrorMetadata(response: Response): Promise<{ requestId: string; code: string }> {
  const fallback = { requestId: randomUUID(), code: "INTERNAL_ERROR" };
  if (response.status < 400) return fallback;

  try {
    const payload: unknown = await response.clone().json();
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return fallback;
    const error = (payload as Record<string, unknown>).error;
    if (typeof error !== "object" || error === null || Array.isArray(error)) return fallback;
    const record = error as Record<string, unknown>;
    return {
      requestId: typeof record.requestId === "string" && UUID_PATTERN.test(record.requestId)
        ? record.requestId
        : fallback.requestId,
      code: typeof record.code === "string" && ERROR_CODE_PATTERN.test(record.code)
        ? record.code
        : fallback.code,
    };
  } catch {
    return fallback;
  }
}

export async function recordApiTelemetry(
  request: Request,
  response: Response,
  authenticatedClientId: string | null,
): Promise<void> {
  const clientId = authenticatedClientId && CLIENT_ID_PATTERN.test(authenticatedClientId)
    ? authenticatedClientId
    : null;
  const { requestId, code } = await readErrorMetadata(response);

  let result;
  try {
    result = await getSupabaseServiceClient().rpc("record_api_telemetry", {
      p_request_id: response.status >= 400 ? requestId : null,
      p_client_id: clientId,
      p_operation_id: operationId(request),
      p_status: response.status,
      p_error_code: response.status >= 400 ? code : null,
      p_occurred_at: new Date().toISOString(),
    });
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Request telemetry is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Request telemetry is unavailable.");
  }
}
