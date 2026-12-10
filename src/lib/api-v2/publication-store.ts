import "server-only";

import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";
import { ApiFailure } from "@/lib/api-v1/errors";
import { CALLBACK_REPOSITORY_PATTERN } from "./contracts";
import { decryptCallbackSecret } from "./secret-crypto";

/**
 * Data access for the v2 publication slice: the repository registry, the encrypted callback
 * secrets, the pointer head, and the atomic update RPC.
 *
 * The service role reads these tables; it never writes them directly. Heads and deliveries are
 * written only by `apply_repository_update`, which performs dedupe, ordering, and the head
 * update in one transaction.
 */

export type RepositoryRecord = {
  id: string;
  subjectPath: string;
  repository: string;
  defaultBranch: string;
  manifestPath: string;
  allowedWorkflowId: string | null;
  active: boolean;
};

export type RepositoryHeadRecord = {
  commitSha: string;
  branch: string;
  runId: string;
  runAttempt: number;
  source: string;
  updatedAt: string;
};

export type StoredSecret = {
  role: "current" | "previous";
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  keyVersion: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRepository(value: unknown): RepositoryRecord | null {
  if (!isRecord(value)) return null;
  const {
    id,
    subject_path: subjectPath,
    repository,
    default_branch: defaultBranch,
    manifest_path: manifestPath,
    allowed_workflow_id: allowedWorkflowId,
    active,
  } = value;
  if (
    typeof id !== "string"
    || typeof subjectPath !== "string"
    || typeof repository !== "string"
    || typeof defaultBranch !== "string"
    || typeof manifestPath !== "string"
    || typeof active !== "boolean"
  ) {
    return null;
  }
  if (allowedWorkflowId !== null && typeof allowedWorkflowId !== "string") return null;

  return {
    id,
    subjectPath,
    repository,
    defaultBranch,
    manifestPath,
    allowedWorkflowId,
    active,
  };
}

function parseHead(value: unknown): RepositoryHeadRecord | null {
  if (!isRecord(value)) return null;
  const {
    commit_sha: commitSha,
    branch,
    run_id: runId,
    run_attempt: runAttempt,
    source,
    updated_at: updatedAt,
  } = value;
  if (
    typeof commitSha !== "string"
    || typeof branch !== "string"
    || typeof runId !== "string"
    || typeof runAttempt !== "number"
    || typeof source !== "string"
    || typeof updatedAt !== "string"
  ) {
    return null;
  }

  return { commitSha, branch, runId, runAttempt, source, updatedAt };
}

/**
 * Resolve a repository by its full `owner/name` form.
 *
 * The callback lane resolves the repository before it trusts any repository-supplied value.
 */
export async function getRepositoryByFullName(
  fullName: string,
): Promise<RepositoryRecord | null> {
  if (!CALLBACK_REPOSITORY_PATTERN.test(fullName)) return null;

  const { data, error } = await getSupabaseServiceClient()
    .from("api_content_repositories")
    .select("id,subject_path,repository,default_branch,manifest_path,allowed_workflow_id,active")
    .eq("repository", fullName)
    .maybeSingle();
  if (error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (data === null) return null;

  const repository = parseRepository(data);
  if (!repository) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  return repository;
}

/** Resolve a repository by its normalized public subject path. */
export async function getRepositoryBySubjectPath(
  subjectPath: string,
): Promise<RepositoryRecord | null> {
  const { data, error } = await getSupabaseServiceClient()
    .from("api_content_repositories")
    .select("id,subject_path,repository,default_branch,manifest_path,allowed_workflow_id,active")
    .eq("subject_path", subjectPath)
    .maybeSingle();
  if (error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (data === null) return null;

  const repository = parseRepository(data);
  if (!repository) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  return repository;
}

/** Load the encrypted current and previous callback secrets for a repository. */
export async function getRepositorySecrets(repositoryId: string): Promise<StoredSecret[]> {
  const { data, error } = await getSupabaseServiceClient()
    .from("api_repository_secrets")
    .select("role,ciphertext,iv,auth_tag,key_version")
    .eq("repository_id", repositoryId)
    .order("role", { ascending: true });
  if (error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (!Array.isArray(data)) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }

  return data.map((row) => {
    if (!isRecord(row)) {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
    }
    const { role, ciphertext, iv, auth_tag: authTag, key_version: keyVersion } = row;
    if (
      (role !== "current" && role !== "previous")
      || typeof ciphertext !== "string"
      || typeof iv !== "string"
      || typeof authTag !== "string"
      || typeof keyVersion !== "number"
    ) {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
    }

    return {
      role,
      ciphertext: Buffer.from(ciphertext, "base64"),
      iv: Buffer.from(iv, "base64"),
      authTag: Buffer.from(authTag, "base64"),
      keyVersion,
    };
  });
}

/**
 * The secrets a callback may be verified against.
 *
 * `secrets` holds the current and previous secrets that were encrypted with the configured
 * master key version, so a callback signed with either one is accepted during a rotation
 * window. `otherKeyVersionCount` counts the stored secrets that belong to a different key
 * version: those cannot be decrypted with the configured master key, and their presence means
 * the deployment and the stored secrets disagree.
 */
export type RepositorySecretCandidates = {
  secrets: string[];
  otherKeyVersionCount: number;
};

/**
 * Load the callback secrets for a repository that the configured master key can decrypt.
 *
 * A secret stored under another key version is never used: the master key that would decrypt
 * it is not the one this deployment holds.
 */
export async function getRepositorySecretCandidates(
  repositoryId: string,
  masterKey: Buffer,
  keyVersion: number,
): Promise<RepositorySecretCandidates> {
  const stored = await getRepositorySecrets(repositoryId);
  const usable = stored.filter((secret) => secret.keyVersion === keyVersion);

  const secrets = usable.map((secret) => {
    try {
      return decryptCallbackSecret(secret, masterKey);
    } catch {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The callback secrets are unavailable.");
    }
  });

  return { secrets, otherKeyVersionCount: stored.length - usable.length };
}

/** Read the published head for a repository, or null when nothing is published yet. */
export async function getRepositoryHead(
  repositoryId: string,
): Promise<RepositoryHeadRecord | null> {
  const { data, error } = await getSupabaseServiceClient()
    .from("api_repository_heads")
    .select("commit_sha,branch,run_id::text,run_attempt,source,updated_at")
    .eq("repository_id", repositoryId)
    .maybeSingle();
  if (error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The publication pointer is unavailable.");
  }
  if (data === null) return null;

  const head = parseHead(data);
  if (!head) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The publication pointer is unavailable.");
  }
  return head;
}

export type ApplyUpdateInput = {
  repositoryId: string;
  branch: string;
  commitSha: string;
  runId: string;
  runAttempt: number;
  source: string;
  deliveryKey: string;
};

/**
 * Apply a callback delivery through the single atomic write path.
 *
 * The database performs the dedupe, the stale-run check, and the head update in one
 * transaction, so a concurrent or delayed delivery can never move the head backwards.
 */
export async function applyRepositoryUpdate(
  input: ApplyUpdateInput,
): Promise<"updated" | "duplicate" | "stale" | "ignored"> {
  const { data, error } = await getSupabaseServiceClient().rpc("apply_repository_update", {
    p_repository_id: input.repositoryId,
    p_branch: input.branch,
    p_commit_sha: input.commitSha,
    p_run_id: input.runId,
    p_run_attempt: input.runAttempt,
    p_source: input.source,
    p_delivery_key: input.deliveryKey,
  });
  if (error) {
    // 22023 is an invalid parameter value: the delivery itself was rejected by the database.
    const code = typeof error.code === "string" ? error.code : "";
    if (code === "22023") {
      throw new ApiFailure(400, "BAD_REQUEST", "The callback delivery was rejected.");
    }
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The publication pointer is unavailable.");
  }
  if (data !== "updated" && data !== "duplicate" && data !== "stale" && data !== "ignored") {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The publication pointer is unavailable.");
  }
  return data;
}
