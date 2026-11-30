import "server-only";

import { ApiFailure } from "@/lib/api-v1/errors";
import { recordAuthFailure } from "./audit";
import { enforceUserRateLimit } from "./rate-limit";
import { verifySupabaseJwt } from "./supabase-auth";
import type { ApiClientRecord, VerifiedUser } from "./types";

const BEARER_PATTERN = /^Bearer ([A-Za-z0-9._~-]+)$/i;
const USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function forbidden(): ApiFailure {
  return new ApiFailure(403, "FORBIDDEN", "The caller is not authorized.");
}

function bearerToken(request: Request): string {
  const authorization = request.headers.get("authorization");
  const match = authorization && BEARER_PATTERN.exec(authorization);
  if (!match) {
    throw new ApiFailure(401, "UNAUTHORIZED", "A valid bearer token is required.");
  }
  return match[1];
}

function adminUserIds(): Set<string> {
  const configured = process.env.ADMIN_USER_IDS?.split(",").map((value) => value.trim())
    .filter(Boolean) ?? [];
  if (configured.some((id) => !USER_ID_PATTERN.test(id))) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Administrator access is unavailable.");
  }
  return new Set(configured);
}

async function verifyBearer(
  request: Request,
  getActorId: () => string,
  operation: () => Promise<VerifiedUser>,
): Promise<VerifiedUser> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ApiFailure && (error.status === 401 || error.status === 403)) {
      await recordAuthFailure(request, error, getActorId());
    }
    throw error;
  }
}

export async function requireUserBearer(
  request: Request,
  client: ApiClientRecord,
): Promise<VerifiedUser> {
  let actorId = "anonymous";
  return verifyBearer(request, () => actorId, async () => {
    if (!client.scopes.includes("user:data")) throw forbidden();
    const claims = await verifySupabaseJwt(bearerToken(request));
    actorId = claims.sub;
    await enforceUserRateLimit(claims.sub);
    return { id: claims.sub };
  });
}

export async function requireAdminBearer(
  request: Request,
  client: ApiClientRecord,
): Promise<VerifiedUser> {
  let actorId = "anonymous";
  return verifyBearer(request, () => actorId, async () => {
    if (!client.scopes.includes("admin:*")) throw forbidden();
    const claims = await verifySupabaseJwt(bearerToken(request));
    actorId = claims.sub;
    if (!adminUserIds().has(claims.sub)) throw forbidden();
    await enforceUserRateLimit(claims.sub);
    return { id: claims.sub };
  });
}
