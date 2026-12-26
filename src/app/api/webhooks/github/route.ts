import "server-only";

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Client } from "@upstash/qstash";
import { ApiFailure, withApiErrors } from "@/lib/api-v1/errors";
import { findEnabledRepositories } from "@/lib/repository-sync";
import { isRepositoryUpdateJob } from "@/lib/repository-update-job";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 64 * 1024;
const QUEUE_SHARD_COUNT = 5;

function webhookSecret(): string {
  const secret = process.env.GITHUB_WEBHOOK_SECRET?.trim();
  if (!secret) throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub webhook secret is not configured.");
  return secret;
}

function qstashToken(): string {
  const token = process.env.QSTASH_TOKEN?.trim();
  if (!token) throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "QStash token is not configured.");
  return token;
}

function workerUrl(): string {
  const configured = process.env.REPOSITORY_UPDATE_WORKER_URL?.trim();
  if (configured) return configured;
  const base = process.env.APP_BASE_URL?.trim();
  if (base) return base.replace(/\/+$/, "") + "/api/workflows/repository-update";
  throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Repository update worker URL is not configured.");
}

function repositoryUpdateQueueName(repository: string): string {
  const digest = createHash("sha256").update(repository.trim().toLowerCase()).digest();
  const shard = digest.readUInt32BE(0) % QUEUE_SHARD_COUNT;
  return `repo-update-shard-${shard}`;
}

function repositoryUpdateDeduplicationId(repository: string, branch: string, runId: string, runAttempt: number): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([repository.toLowerCase(), branch, "push", runId, runAttempt]))
    .digest("hex");
  return `repo-update-${digest}`;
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

function jsonBody(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request): Promise<Response> {
  return withApiErrors(async () => {
    // 1. Read the raw body (GitHub signatures cover the raw body). Cap size.
    const body = await request.text();
    if (body.length > MAX_BODY_BYTES) {
      throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The request body is too large.");
    }

    // 2. Verify the webhook secret is configured (fail fast before signature check).
    const secret = webhookSecret();

    // 3. Verify the GitHub webhook HMAC signature before touching anything else.
    const signature = request.headers.get("x-hub-signature-256");
    if (!signature || !verifyGitHubSignature(body, signature, secret)) {
      throw new ApiFailure(401, "UNAUTHENTICATED", "Invalid GitHub webhook signature.");
    }

    // 3. Only push events trigger reconciliation; acknowledge everything else.
    const event = request.headers.get("x-github-event");
    if (event !== "push") {
      return jsonBody({ ok: true, skipped: true, reason: `event-not-handled:${event ?? "none"}` });
    }

    // 4. Parse the push payload.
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

    // 5. Find enabled repositories matching the push owner/repo/branch.
    const [owner, repo] = push.repository.split("/");
    const targets = await findEnabledRepositories(owner, repo, push.branch);
    if (targets.length === 0) {
      return jsonBody({ ok: true, skipped: true, reason: "repository-not-enabled" });
    }

    // 6. Enqueue one QStash job per enabled target.
    const token = qstashToken();
    const url = workerUrl();
    const client = new Client({ token, enableTelemetry: false });
    const runId = Date.now().toString();
    const runAttempt = 1;

    const results = await Promise.all(
      targets.map(async () => {
        const job = {
          repository: push.repository,
          branch: push.branch,
          identity: { source: "push" as const, runId, runAttempt },
        };
        if (!isRepositoryUpdateJob(job)) {
          return { repository: push.repository, status: "failed" as const };
        }
        const { messageId } = await client
          .queue({ queueName: repositoryUpdateQueueName(push.repository) })
          .enqueueJSON({ url, body: job, retries: 5, deduplicationId: repositoryUpdateDeduplicationId(push.repository, push.branch, runId, runAttempt) });
        return { repository: push.repository, status: "queued" as const, messageId };
      }),
    );

    const queued = results.filter((result) => result.status === "queued").length;
    return jsonBody({ ok: true, queued, total: targets.length, results }, 202);
  });
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204 });
}
