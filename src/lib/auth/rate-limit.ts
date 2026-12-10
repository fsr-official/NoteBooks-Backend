import "server-only";

import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { Ratelimit } from "@upstash/ratelimit";
import { ApiFailure } from "@/lib/api-v1/errors";
import { getRedisClient } from "@/lib/api-v1/redis";
import type { ApiClientRecord, ClientRateLimit } from "./types";
import {
  IP_RATE_LIMIT as IP_RATE_LIMIT_VALUES,
  UPSTREAM_TIMEOUT_MS,
  USER_RATE_LIMIT as USER_RATE_LIMIT_VALUES,
} from "@/lib/limits";

const IP_RATE_LIMIT: ClientRateLimit = IP_RATE_LIMIT_VALUES;
const USER_RATE_LIMIT: ClientRateLimit = USER_RATE_LIMIT_VALUES;

async function enforceLimit(
  kind: "client" | "ip" | "user",
  identifier: string,
  config: ClientRateLimit,
): Promise<void> {
  let result;
  try {
    const limiter = new Ratelimit({
      redis: getRedisClient(),
      limiter: Ratelimit.tokenBucket(
        config.requests,
        `${config.windowSeconds}s`,
        config.burst,
      ),
      prefix: `notebooks:backend:api:v1:rate:${kind}`,
      timeout: UPSTREAM_TIMEOUT_MS.rateLimiter,
      ephemeralCache: false,
    });
    result = await limiter.limit(identifier);
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Rate limiting is unavailable.");
  }

  if (result.reason === "timeout") {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Rate limiting is unavailable.");
  }
  if (!result.success) {
    const retryAfter = Math.max(1, Math.ceil((result.reset - Date.now()) / 1_000));
    throw new ApiFailure(429, "RATE_LIMITED", "Too many requests.", {
      "RateLimit-Limit": String(config.requests),
      "RateLimit-Remaining": String(result.remaining),
      "RateLimit-Reset": String(Math.ceil(result.reset / 1_000)),
      "Retry-After": String(retryAfter),
    });
  }
}

function sourceIpKey(request: Request): string {
  const sourceIp = getTrustedClientIp(request) ?? "unknown";
  return createHash("sha256").update(sourceIp).digest("hex");
}

export function getTrustedClientIp(request: Request): string | null {
  // Outside Vercel's ingress, forwarded IP headers are caller-controlled.
  if (process.env.VERCEL !== "1") return null;
  const vercelClientIp = request.headers.get("x-vercel-forwarded-for")?.trim();
  return vercelClientIp && isIP(vercelClientIp) ? vercelClientIp : null;
}

export async function enforceClientAndIpRateLimits(
  request: Request,
  client: ApiClientRecord,
): Promise<void> {
  await enforceLimit("client", client.id, client.rateLimit);
  await enforceLimit("ip", sourceIpKey(request), IP_RATE_LIMIT);
}

export async function enforceUserRateLimit(userId: string): Promise<void> {
  await enforceLimit("user", userId, USER_RATE_LIMIT);
}
