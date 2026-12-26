import "server-only";

import { Receiver } from "@upstash/qstash";
import type { Redis } from "@upstash/redis";
import { ApiFailure, withApiErrors } from "@/lib/api-v1/errors";
import { getRedisClient } from "@/lib/api-v1/redis";
import { findEnabledRepositories, syncRepositoryCommits } from "@/lib/repository-sync";
import { rebuildManifests } from "@/lib/manifest-rebuild";
import { isRepositoryUpdateJob } from "@/lib/repository-update-job";
import { randomUUID } from "node:crypto";

export const runtime = "nodejs";

const MAX_BODY_BYTES = 16 * 1024;
const SLOT_COUNT = 5;
const SLOT_TTL_SECONDS = 300;
const DEDUP_TTL_SECONDS = 330;
const SLOT_KEY = (index: number) => `notebooks:repo-sync:slot:${index}`;
const DEDUP_KEY = (messageId: string) => `notebooks:repo-sync:msg:${messageId}`;

function jsonNoStore(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function workerVerificationUrl(request: Request): string | undefined {
  const configured = process.env.REPOSITORY_UPDATE_WORKER_URL?.trim();
  if (configured) return configured;
  const base = process.env.APP_BASE_URL?.trim();
  if (base) return `${base.replace(/\/+$/, "")}/api/workflows/repository-update`;
  if (process.env.NODE_ENV !== "production") return request.url; // local dev convenience
  return undefined;
}

async function acquireSyncSlot(redis: Redis): Promise<{ index: number; token: string } | null> {
  for (let index = 0; index < SLOT_COUNT; index += 1) {
    const token = randomUUID();
    const result = await redis.set(SLOT_KEY(index), token, { nx: true, ex: SLOT_TTL_SECONDS });
    if (result === "OK") return { index, token };
  }
  return null;
}

async function releaseSyncSlot(redis: Redis, slot: { index: number; token: string }): Promise<void> {
  // Compare-and-delete: never delete a slot re-acquired by another worker after our TTL expired.
  const key = SLOT_KEY(slot.index);
  try {
    await redis.eval(
      `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`,
      [key],
      [slot.token],
    );
  } catch {
    // best effort; TTL backstops stale slots.
  }
}

export async function POST(request: Request): Promise<Response> {
  return withApiErrors(async () => {
    // 1. Read the raw body (QStash signatures cover the raw body). Cap size.
    const contentLength = Number(request.headers.get("content-length") ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The request body is too large.");
    }
    const body = await request.text();
    if (body.length > MAX_BODY_BYTES) {
      throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The request body is too large.");
    }

    // 2. Verify the QStash signature before touching anything else.
    const signature = request.headers.get("upstash-signature");
    if (!signature) {
      throw new ApiFailure(401, "UNAUTHORIZED", "Missing QStash signature.");
    }
    const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY?.trim();
    const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY?.trim();
    if (!currentSigningKey || !nextSigningKey) {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "QStash signing keys are not configured.");
    }
    if (process.env.NODE_ENV === "production"
      && !process.env.REPOSITORY_UPDATE_WORKER_URL?.trim()
      && !process.env.APP_BASE_URL?.trim()) {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "REPOSITORY_UPDATE_WORKER_URL is not configured.");
    }
    const receiver = new Receiver({ currentSigningKey, nextSigningKey });
    try {
      await receiver.verify({ signature, body, url: workerVerificationUrl(request) });
    } catch {
      throw new ApiFailure(401, "UNAUTHORIZED", "Invalid QStash signature.");
    }

    // 3. Replay window (5 minutes): deduplicate verified redeliveries by message id.
    const messageId = request.headers.get("upstash-message-id")?.trim();
    const redis = getRedisClient();
    if (messageId) {
      const seen = await redis.get(DEDUP_KEY(messageId));
      if (seen) {
        return jsonNoStore({ ok: true, deduplicated: true });
      }
    }

    // 4. Parse and validate the job body.
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new ApiFailure(400, "BAD_REQUEST", "The request body must be JSON.");
    }
    if (!isRepositoryUpdateJob(parsed)) {
      throw new ApiFailure(422, "VALIDATION_FAILED", "Not a valid repository update job.");
    }
    const job = parsed;

    // 5. Find enabled repository row(s) matching owner/repo/branch.
    const [owner, repo] = job.repository.split("/");
    const targets = await findEnabledRepositories(owner, repo, job.branch);
    if (targets.length === 0) {
      return jsonNoStore({ ok: true, skipped: true, reason: "repository-not-enabled" });
    }

    // 6. Acquire one of 5 sync slots; when saturated, ask QStash to retry later.
    const slot = await acquireSyncSlot(redis);
    if (!slot) {
      throw new ApiFailure(429, "RATE_LIMITED", "Repository sync capacity is exhausted; retry later.", { "Retry-After": "30" });
    }
    try {
      const results = await Promise.allSettled(targets.map((target) => syncRepositoryCommits(target)));
      const failed = results.filter((result) => result.status === "rejected");
      const synced = results.reduce((acc, result) => (result.status === "fulfilled" ? acc + result.value.commitsSynced : acc), 0);
      if (failed.length === results.length) {
        // Every target failed: signal QStash to retry (upserts are idempotent).
        throw new ApiFailure(502, "SERVICE_UNAVAILABLE", "All repository syncs failed.");
      }
      // Refresh the public manifests only when new commits landed; the sync is
      // idempotent, so a rebuild retry is safe. A failed rebuild keeps the
      // last-good manifests per group, so retry rather than serve them as fresh.
      let manifest: "rebuilt" | "skipped" = "skipped";
      if (synced > 0) {
        let report;
        try {
          report = await rebuildManifests();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new ApiFailure(502, "SERVICE_UNAVAILABLE", `Repository sync succeeded but the manifest rebuild failed: ${detail}`);
        }
        if (!report.ok) {
          throw new ApiFailure(502, "SERVICE_UNAVAILABLE", `Repository sync succeeded but the manifest rebuild failed: ${report.errors.join("; ") || "unknown error"}`);
        }
        manifest = "rebuilt";
      }
      if (messageId) {
        await redis.set(DEDUP_KEY(messageId), "1", { ex: DEDUP_TTL_SECONDS }).catch(() => undefined);
      }
      return jsonNoStore({ ok: true, repositories: targets.length, synced, failed: failed.length, manifest });
    } finally {
      await releaseSyncSlot(redis, slot).catch(() => undefined);
    }
  });
}
