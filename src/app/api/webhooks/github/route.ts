import "server-only";

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ApiFailure, withApiErrors } from "@/lib/api-v1/errors";
import { findWebhookSecretState } from "@/lib/api-v1/admin-repositories";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 64 * 1024;

function jsonBody(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

function verifyGitHubSignature(body: string, signature: string | null, secret: string): boolean {
  if (!signature) return false;
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  const match = /^sha256=([0-9a-f]+)$/i.exec(signature.trim());
  if (!match) return false;
  const sigHex = match[1];
  try {
    const expectedBuf = Buffer.from(expected, "hex");
    const sigBuf = Buffer.from(sigHex, "hex");
    if (expectedBuf.length !== sigBuf.length) return false;
    return timingSafeEqual(expectedBuf, sigBuf);
  } catch {
    return false;
  }
}

function extractBranch(ref: string): string | null {
  const prefix = "refs/heads/";
  if (!ref.startsWith(prefix)) return null;
  const branch = ref.slice(prefix.length);
  return branch || null;
}

function parsePushPayload(body: unknown): { repository: string; branch: string } | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  const repo = obj.repository;
  if (typeof repo !== "object" || repo === null || Array.isArray(repo)) return null;
  const fullName = (repo as Record<string, unknown>).full_name;
  if (typeof fullName !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(fullName)) return null;
  const ref = obj.ref;
  if (typeof ref !== "string") return null;
  const branch = extractBranch(ref);
  if (!branch) return null;
  return { repository: fullName, branch };
}

export async function POST(request: Request): Promise<Response> {
  return withApiErrors(async () => {
    // 1. Read the raw body (GitHub signatures cover the raw body). Cap size.
    const body = await request.text();
    if (body.length > MAX_BODY_BYTES) {
      throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The request body is too large.");
    }

    // 2. Only push events trigger reconciliation; acknowledge everything else.
    const event = request.headers.get("x-github-event");
    if (event !== "push") {
      return jsonBody({ ok: true, skipped: true, reason: `event-not-handled:${event ?? "none"}` });
    }

    // 3. Parse the push payload.
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new ApiFailure(400, "BAD_REQUEST", "The request body must be JSON.");
    }
    const push = parsePushPayload(parsed);
    if (!push) {
      throw new ApiFailure(422, "VALIDATION_FAILED", "Not a valid GitHub push event payload.");
    }

    const [owner, repo] = push.repository.split("/");
    const repoPath = `${owner}/${repo}`;

    // 4. Look up the per-repo webhook secret (stored in Supabase). Unknown /
    // disabled repos are silently skipped so no registry details leak.
    const secretState = await findWebhookSecretState(repoPath, push.branch);
    if (!secretState) {
      return jsonBody({ ok: true, skipped: true, reason: "repository-not-enabled" });
    }

    // 5. Verify the per-repo GitHub webhook HMAC signature before trusting anything.
    const signature = request.headers.get("x-hub-signature-256");
    if (!signature || !verifyGitHubSignature(body, signature, secretState.webhook_secret)) {
      throw new ApiFailure(401, "UNAUTHENTICATED", "Invalid GitHub webhook signature.");
    }

    // 6. Compare commit SHAs: the pushed head vs the last synced head in the DB.
    // The webhook is a ping to look; a changed head means a rebuild is due
    // (enqueue/rebuild handled by the reconciliation layer). Matching heads are
    // acknowledged without doing anything redundant.
    const after = typeof (parsed as Record<string, unknown>).after === "string"
      ? ((parsed as Record<string, unknown>).after as string)
      : null;
    const headSha = after && /^[0-9a-f]{40}$/.test(after) ? after : null;
    const lastSynced = secretState.last_synced_commit_sha ?? null;
    const changed = headSha !== null && lastSynced !== null && headSha !== lastSynced;

    return jsonBody({
      ok: true,
      repository: push.repository,
      branch: push.branch,
      commit_sha: headSha ?? null,
      last_synced_commit_sha: lastSynced ?? null,
      changed,
      reason: changed ? "commit-sha-changed" : "commit-sha-unchanged",
    }, changed ? 202 : 200);
  });
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204 });
}
