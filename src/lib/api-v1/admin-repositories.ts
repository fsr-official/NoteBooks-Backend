import "server-only";

import { ApiFailure } from "@/lib/api-v1/errors";
import { randomBytes } from "node:crypto";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";

const REPO_NAME_PATTERN = /^[\w.-]+$/;
const REPO_PATH_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const BRANCH_PATTERN = /^[\w.-]+$/;

function repoNotFound(): ApiFailure {
  return new ApiFailure(404, "NOT_FOUND", "The repository registration was not found.");
}

function invalidBody(): ApiFailure {
  return new ApiFailure(422, "VALIDATION_FAILED", "The request does not match the required schema.");
}

type RepoRow = {
  id: string;
  repo_name: string;
  repo_path: string;
  branch: string;
  webhook_secret: string;
  enabled: boolean;
  last_synced_commit_sha: string | null;
  created_at: string;
  updated_at: string;
};

type MaskedRepo = {
  id: string;
  name: string;
  repo_path: string;
  branch: string;
  enabled: boolean;
  last_synced_commit_sha: string | null;
  created_at: string;
  updated_at: string;
};

function formatRepo(row: RepoRow): MaskedRepo {
  return {
    id: row.id,
    name: row.repo_name,
    repo_path: row.repo_path,
    branch: row.branch,
    enabled: row.enabled,
    last_synced_commit_sha: row.last_synced_commit_sha,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function getRepoRow(repoId: string): Promise<RepoRow | null> {
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("github_webhook_secrets")
      .select("*")
      .eq("id", repoId)
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (result.data === null) return null;
  return result.data as unknown as RepoRow;
}

async function findEnabledSecret(repoPath: string, branch: string): Promise<{
  id: string;
  repo_path: string;
  branch: string;
  webhook_secret: string;
} | null> {
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("github_webhook_secrets")
      .select("id,repo_path,branch,webhook_secret")
      .eq("repo_path", repoPath)
      .eq("branch", branch)
      .eq("enabled", true)
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (result.data === null) return null;
  return {
    id: result.data.id,
    repo_path: result.data.repo_path,
    branch: result.data.branch,
    webhook_secret: result.data.webhook_secret,
  };
}

export async function listRepositories(): Promise<MaskedRepo[]> {
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("github_webhook_secrets")
      .select("*")
      .order("repo_path", { ascending: true });
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (result.error || !Array.isArray(result.data)) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is invalid.");
  }
  return result.data.map((row: unknown) => formatRepo(row as unknown as RepoRow));
}

type RepositoryCreate = {
  name: string;
  repo_path: string;
  branch: string;
}

const ALLOWED_CREATE_KEYS = new Set(["name", "repo_path", "branch"]);

export function parseRepositoryCreate(value: unknown): RepositoryCreate {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidBody();
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length < 2 || keys.length > 3) throw invalidBody();
  if (keys.some((key) => !ALLOWED_CREATE_KEYS.has(key))) throw invalidBody();
  if (typeof obj.name !== "string") throw invalidBody();
  if (typeof obj.repo_path !== "string") throw invalidBody();
  const name = obj.name;
  const repoPath = obj.repo_path;
  if (typeof name !== "string" || name.trim().length < 1 || name.length > 100 || !REPO_NAME_PATTERN.test(name.trim())) throw invalidBody();
  if (typeof repoPath !== "string" || !REPO_PATH_PATTERN.test(repoPath)) throw invalidBody();
  const branchValue = obj.branch === undefined ? "main" : obj.branch;
  if (typeof branchValue !== "string") throw invalidBody();
  const branchTrimmed = branchValue.trim();
  if (branchTrimmed.length < 1 || !BRANCH_PATTERN.test(branchTrimmed)) throw invalidBody();
  return { name: name.trim(), repo_path: repoPath, branch: branchTrimmed };
}

function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export async function createRepository(
  input: RepositoryCreate,
  actorId: string,
): Promise<{ repo: MaskedRepo; secret: string }> {
  const secret = generateWebhookSecret();
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("github_webhook_secrets")
      .insert({
        repo_name: input.name,
        repo_path: input.repo_path,
        branch: input.branch,
        webhook_secret: secret,
      })
      .select("*")
      .single();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (result.error || !result.data) {
    if (result.error?.code === "23505") {
      throw new ApiFailure(409, "CONFLICT", "A repository registration already exists for this path and branch.");
    }
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  const row = result.data as unknown as RepoRow;
  return { repo: formatRepo(row), secret };
}

export async function rotateRepository(repoId: string): Promise<MaskedRepo & { secret: string }> {
  const current = await getRepoRow(repoId);
  if (!current) throw repoNotFound();
  const secret = generateWebhookSecret();
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("github_webhook_secrets")
      .update({ webhook_secret: secret, updated_at: new Date().toISOString() })
      .eq("id", repoId)
      .select("*")
      .single();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (result.error || !result.data) throw repoNotFound();
  const row = result.data as unknown as RepoRow;
  return { ...formatRepo(row), secret };
}

export async function revokeRepository(repoId: string): Promise<void> {
  const current = await getRepoRow(repoId);
  if (!current) throw repoNotFound();
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("github_webhook_secrets")
      .delete()
      .eq("id", repoId)
      .select("id")
      .single();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (result.error) {
    if (result.error.code === "PGRST116") throw repoNotFound();
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
}

type WebhookSecretLookup = {
  id: string;
  webhook_secret: string;
};

export async function findEnabledSecretLookup(
  repoPath: string,
  branch: string,
): Promise<WebhookSecretLookup | null> {
  const found = await findEnabledSecret(repoPath, branch);
  if (!found) return null;
  return { id: found.id, webhook_secret: found.webhook_secret };
}

type WebhookSecretState = {
  id: string;
  webhook_secret: string;
  last_synced_commit_sha: string | null;
};

export async function findWebhookSecretState(
  repoPath: string,
  branch: string,
): Promise<WebhookSecretState | null> {
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("github_webhook_secrets")
      .select("id,webhook_secret,last_synced_commit_sha")
      .eq("repo_path", repoPath)
      .eq("branch", branch)
      .eq("enabled", true)
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The repository registry is unavailable.");
  }
  if (result.data === null) return null;
  return {
    id: result.data.id,
    webhook_secret: result.data.webhook_secret,
    last_synced_commit_sha: result.data.last_synced_commit_sha,
  };
}

