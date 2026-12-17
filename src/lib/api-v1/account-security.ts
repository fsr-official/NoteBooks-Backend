import "server-only";

import { createHash } from "node:crypto";
import { Ratelimit } from "@upstash/ratelimit";
import { ApiFailure, readJsonBody } from "./errors";
import { getRedisClient } from "./redis";
import { getTrustedClientIp } from "@/lib/auth/rate-limit";

const AUTH_RATE_POLICIES = {
  "email-signup": { limit: 5, window: "1 h" },
  "password-login": { limit: 10, window: "5 m" },
  "signup-code-resend": { limit: 3, window: "1 h" },
  "signup-code-verify": { limit: 10, window: "5 m" },
  "password-reset": { limit: 5, window: "1 h" },
  "email-change": { limit: 3, window: "1 h" },
} as const;

type AuthRateLimitAction = keyof typeof AUTH_RATE_POLICIES;

const rateLimiters = new Map<AuthRateLimitAction, Ratelimit>();
const TEST_TURNSTILE_SECRETS = new Set([
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hashIdentifier(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function actionFor(value: unknown): AuthRateLimitAction | null {
  if (typeof value !== "string" || !Object.hasOwn(AUTH_RATE_POLICIES, value)) return null;
  return value as AuthRateLimitAction;
}

export async function consumeAuthRateLimit(
  action: AuthRateLimitAction,
  identifier: string,
): Promise<{ allowed: boolean; limit: number; remaining: number; retryAfterSeconds: number }> {
  let limiter = rateLimiters.get(action);
  if (!limiter) {
    const policy = AUTH_RATE_POLICIES[action];
    limiter = new Ratelimit({
      redis: getRedisClient(),
      limiter: Ratelimit.slidingWindow(policy.limit, policy.window),
      prefix: `notebooks:auth-rate-limit:v1:${action}`,
    });
    rateLimiters.set(action, limiter);
  }
  let result;
  try {
    result = await limiter.limit(identifier);
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Authentication protection is unavailable.");
  }
  if (result.reason === "timeout") {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Authentication protection is unavailable.");
  }
  return {
    allowed: result.success,
    limit: result.limit,
    remaining: result.remaining,
    retryAfterSeconds: Math.max(1, Math.ceil((result.reset - Date.now()) / 1_000)),
  };
}

async function rateLimitIdentifier(request: Request): Promise<string> {
  const ip = getTrustedClientIp(request);
  if (!ip && process.env.NODE_ENV === "production") {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Authentication protection is unavailable.");
  }
  return hashIdentifier(ip ?? "local-development");
}

export async function postAuthRateLimit(request: Request): Promise<Response> {
  const payload = await readJsonBody(request, 64 * 1024);
  if (!isRecord(payload)
    || Object.keys(payload).length !== 1
    || !Object.hasOwn(payload, "action")) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "The request does not match the required schema.");
  }
  const action = actionFor(payload.action);
  if (!action || action === "email-change") {
    throw new ApiFailure(422, "VALIDATION_FAILED", "The authentication action is invalid.");
  }

  const result = await consumeAuthRateLimit(action, await rateLimitIdentifier(request));
  const headers = {
    "Cache-Control": "no-store",
    "RateLimit-Limit": String(result.limit),
    "RateLimit-Remaining": String(result.remaining),
    ...(!result.allowed ? { "Retry-After": String(result.retryAfterSeconds) } : {}),
  };
  if (!result.allowed) {
    const failureHeaders: Record<string, string> = {
      "RateLimit-Limit": headers["RateLimit-Limit"],
      "RateLimit-Remaining": headers["RateLimit-Remaining"],
    };
    if (headers["Retry-After"]) failureHeaders["Retry-After"] = headers["Retry-After"];
    throw new ApiFailure(429, "RATE_LIMITED", "Too many authentication attempts.", {
      ...failureHeaders,
    });
  }
  return Response.json({ allowed: true }, { headers });
}

export async function verifyTurnstileToken(token: string): Promise<{
  success: boolean;
  action?: string;
  hostname?: string;
}> {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret || (process.env.NODE_ENV === "production" && TEST_TURNSTILE_SECRETS.has(secret))) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Email-change verification is not configured.");
  }

  let response: Response;
  try {
    response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token }),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The security check could not be verified.");
  }
  if (!response.ok) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The security check could not be verified.");
  }

  let payload: unknown;
  try {
    payload = await response.json() as unknown;
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The security check could not be verified.");
  }
  if (!isRecord(payload)) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The security check could not be verified.");
  }
  return {
    success: payload.success === true,
    ...(typeof payload.action === "string" ? { action: payload.action } : {}),
    ...(typeof payload.hostname === "string" ? { hostname: payload.hostname } : {}),
  };
}

export async function postEmailChangeVerification(
  request: Request,
  account: { authUserId: string },
): Promise<Response> {
  const result = await consumeAuthRateLimit("email-change", hashIdentifier(account.authUserId));
  if (!result.allowed) {
    throw new ApiFailure(429, "RATE_LIMITED", "Too many email-change attempts.", {
      "Retry-After": String(result.retryAfterSeconds),
      "RateLimit-Limit": String(result.limit),
      "RateLimit-Remaining": String(result.remaining),
    });
  }

  const payload = await readJsonBody(request, 64 * 1024);
  if (!isRecord(payload)
    || Object.keys(payload).length !== 1
    || !Object.hasOwn(payload, "captchaToken")
    || typeof payload.captchaToken !== "string"
    || payload.captchaToken.length < 1
    || payload.captchaToken.length > 2_048) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "The request does not match the required schema.");
  }

  const appBaseUrl = process.env.APP_BASE_URL?.trim();
  if (!appBaseUrl) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Email-change verification is not configured.");
  }
  let expectedHostname: string;
  try {
    const appUrl = new URL(appBaseUrl);
    const localDevelopmentUrl = appUrl.protocol === "http:"
      && ["localhost", "127.0.0.1", "[::1]"].includes(appUrl.hostname);
    if ((appUrl.protocol !== "https:" && !localDevelopmentUrl)
      || appUrl.username
      || appUrl.password
      || appUrl.search
      || appUrl.hash) {
      throw new Error("Unsupported application URL");
    }
    expectedHostname = appUrl.hostname;
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Email-change verification is not configured.");
  }

  const verification = await verifyTurnstileToken(payload.captchaToken);
  if (!verification.success
    || verification.action !== "email-change"
    || verification.hostname !== expectedHostname) {
    throw new ApiFailure(403, "FORBIDDEN", "The security verification failed.");
  }
  return Response.json({ verified: true }, { headers: { "Cache-Control": "no-store" } });
}
