import "server-only";

import { ApiFailure } from "@/lib/api-v1/errors";
import { getSupabaseAuthClient, getSupabaseBaseUrl } from "./supabase-clients";

const USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type VerifiedJwtClaims = {
  sub: string;
  iss: string;
  aud: string | string[];
  exp: number;
  role: "authenticated";
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unauthorized(): ApiFailure {
  return new ApiFailure(401, "UNAUTHORIZED", "The bearer token is invalid or expired.");
}

function isValidAudience(value: unknown): value is string | string[] {
  return typeof value === "string"
    ? value === "authenticated"
    : Array.isArray(value)
      && value.every((entry) => typeof entry === "string")
      && value.includes("authenticated");
}

export async function verifySupabaseJwt(token: string): Promise<VerifiedJwtClaims> {
  let result;
  try {
    result = await getSupabaseAuthClient().auth.getClaims(token);
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Authentication is unavailable.");
  }
  if (result.error) {
    const status = result.error.status;
    if (status === 400 || status === 401 || status === 403) throw unauthorized();
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Authentication is unavailable.");
  }
  if (!result.data || !isRecord(result.data.claims)) throw unauthorized();

  const claims = result.data.claims;
  const expectedIssuer = `${getSupabaseBaseUrl()}/auth/v1`;
  const audience = claims.aud;
  const expiry = claims.exp;
  const subject = claims.sub;
  if (
    claims.iss !== expectedIssuer
    || !isValidAudience(audience)
    || typeof expiry !== "number"
    || !Number.isFinite(expiry)
    || expiry <= Date.now() / 1_000
    || typeof subject !== "string"
    || !USER_ID_PATTERN.test(subject)
    || claims.role !== "authenticated"
  ) {
    throw unauthorized();
  }

  return {
    sub: subject,
    iss: expectedIssuer,
    aud: audience,
    exp: expiry,
    role: "authenticated",
  };
}
