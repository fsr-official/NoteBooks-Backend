import "server-only";

import { handleCorsPreflight } from "@/lib/auth/cors";
import { ApiFailure } from "@/lib/api-v1/errors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { requireUserBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";
import { Client } from "@upstash/qstash";
import { createHash, randomUUID } from "node:crypto";
import { findEnabledRepositories } from "@/lib/repository-sync";
import { isRepositoryUpdateJob } from "@/lib/repository-update-job";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ owner: string; repo: string }> };

const QUEUE_SHARD_COUNT = 5;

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

function repositoryUpdateDeduplicationId(repository: string, branch: string, requestId: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([repository.toLowerCase(), branch, "admin", requestId]))
    .digest("hex");
  return `repo-update-${digest}`;
}

function validateOwnerRepo(owner: string, repo: string): { owner: string; repo: string } {
  const pattern = /^[\w.-]+$/;
  if (!owner || !pattern.test(owner)) throw new ApiFailure(422, "VALIDATION_FAILED", "Invalid owner.");
  if (!repo || !pattern.test(repo)) throw new ApiFailure(422, "VALIDATION_FAILED", "Invalid repo.");
  return { owner, repo };
}

export async function POST(
  request: Request,
  context: RouteContext,
): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async (client) => {
    const { id: authUserId } = await requireUserBearer(request, client);
    const { owner: ownerParam, repo: repoParam } = await context.params;
    const { searchParams } = new URL(request.url);
    const branchParam = searchParams.get("branch") ?? "main";

    const { owner, repo } = validateOwnerRepo(ownerParam, repoParam);
    const repository = `${owner}/${repo}`;

    // Only the repository's owner may enqueue an update for it.
    const serviceClient = getSupabaseServiceClient();
    const { data: enabledRows, error } = await serviceClient
      .from("api_github_repos")
      .select("repo_full_name")
      .eq("auth_user_id", authUserId)
      .eq("repo_owner", owner)
      .eq("repo_name", repo)
      .eq("is_enabled", true)
      .maybeSingle();

    if (error || !enabledRows) {
      throw new ApiFailure(
        403,
        "FORBIDDEN",
        "You have not enabled this repository for notes access.",
      );
    }

    // Confirm the repository exists in the global sync catalog for this branch.
    const targets = await findEnabledRepositories(owner, repo, branchParam);
    if (targets.length === 0) {
      throw new ApiFailure(
        404,
        "NOT_FOUND",
        "Repository is not enabled in the sync catalog for this branch.",
      );
    }

    const requestId = randomUUID();
    const job = {
      repository,
      branch: branchParam,
      identity: { source: "admin" as const, requestId },
      requestedBy: authUserId,
    };

    if (!isRepositoryUpdateJob(job)) {
      throw new ApiFailure(422, "VALIDATION_FAILED", "Invalid repository update job.");
    }

    const token = qstashToken();
    const url = workerUrl();
    const qstash = new Client({ token, enableTelemetry: false });

    const { messageId } = await qstash
      .queue({ queueName: repositoryUpdateQueueName(repository) })
      .enqueueJSON({
        url,
        body: job,
        retries: 5,
        deduplicationId: repositoryUpdateDeduplicationId(repository, branchParam, requestId),
      });

    return jsonRepresentation(
      request,
      { ok: true, queued: true, repository, branch: branchParam, messageId },
      "no-store",
    );
  });
}

export async function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["POST"]);
}
