import "server-only";

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { ApiFailure, readJsonBody } from "./errors";
import { getSupabaseAuthClient, getSupabaseServiceClient } from "@/lib/auth/supabase-clients";
import { verifySupabaseJwt } from "@/lib/auth/supabase-auth";

const LOGIN_BODY_LIMIT = 64 * 1024;
const REFRESH_BODY_LIMIT = 64 * 1024;
const SET_PASSWORD_BODY_LIMIT = 64 * 1024;

export type LoginRequest = {
  email: string;
  password: string;
};

export type SignupRequest = {
  email: string;
  password: string;
  captchaToken: string;
};

export type RefreshRequest = {
  refreshToken: string;
};

export type SetPasswordRequest = {
  password: string;
};

export type AuthSession = {
  accessToken: string;
  refreshToken: string | null;
  userId: string;
  email: string;
};

function validateLoginBody(value: unknown): LoginRequest {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || typeof (value as Record<string, unknown>).email !== "string"
    || !(value as Record<string, unknown>).email
    || typeof (value as Record<string, unknown>).password !== "string"
    || !(value as Record<string, unknown>).password
  ) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Email and password are required.");
  }
  const body = value as { email: string; password: string };
  return { email: body.email.trim(), password: body.password };
}

function validateSignupBody(value: unknown): SignupRequest {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || typeof (value as Record<string, unknown>).email !== "string"
    || !(value as Record<string, unknown>).email
    || typeof (value as Record<string, unknown>).password !== "string"
    || !(value as Record<string, unknown>).password
    || typeof (value as Record<string, unknown>).captchaToken !== "string"
    || !(value as Record<string, unknown>).captchaToken
  ) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Email, password, and captcha token are required.");
  }
  const body = value as { email: string; password: string; captchaToken: string };
  return {
    email: body.email.trim(),
    password: body.password,
    captchaToken: body.captchaToken,
  };
}

function validateRefreshBody(value: unknown): RefreshRequest {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || typeof (value as Record<string, unknown>).refreshToken !== "string"
    || !(value as Record<string, unknown>).refreshToken
  ) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "A refresh token is required.");
  }
  return { refreshToken: (value as { refreshToken: string }).refreshToken };
}

function validateSetPasswordBody(value: unknown): SetPasswordRequest {
  const password = (value as Record<string, unknown> | null)?.password;
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || typeof password !== "string"
    || password.length < 8
  ) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "A password of at least 8 characters is required.");
  }
  return { password };
}

export async function proxyLogin(body: unknown): Promise<AuthSession> {
  const request = validateLoginBody(body);
  const supabase = getSupabaseAuthClient();
  const { data, error } = await supabase.auth.signInWithPassword({
    email: request.email,
    password: request.password,
  });
  if (error || !data.session) {
    throw new ApiFailure(401, "UNAUTHORIZED", "Invalid email or password.");
  }
  return {
    accessToken: data.session.access_token,
    refreshToken: data.session.refresh_token ?? null,
    userId: data.user.id,
    email: data.user.email ?? "",
  };
}

export async function proxySignup(body: unknown): Promise<AuthSession> {
  const request = validateSignupBody(body);

  // Verify Turnstile captcha before allowing signup.
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Signup verification is not configured.");
  }
  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: request.captchaToken }),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (!response.ok) throw new Error("Turnstile verification failed.");
    const payload = (await response.json()) as unknown;
    if (
      typeof payload !== "object"
      || payload === null
      || (payload as Record<string, unknown>).success !== true
    ) {
      throw new ApiFailure(403, "FORBIDDEN", "The security verification failed.");
    }
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The security check could not be verified.");
  }

  const supabase = getSupabaseAuthClient();
  const { data, error } = await supabase.auth.signUp({
    email: request.email,
    password: request.password,
    options: {
      emailRedirectTo: `${process.env.APP_BASE_URL?.trim() ?? ""}/auth/callback`,
    },
  });
  if (error || !data.user) {
    throw new ApiFailure(400, "VALIDATION_FAILED", "Unable to create account.");
  }
  return {
    accessToken: data.session?.access_token ?? "",
    refreshToken: data.session?.refresh_token ?? null,
    userId: data.user.id,
    email: data.user.email ?? "",
  };
}

export async function proxyRefresh(body: unknown): Promise<AuthSession> {
  const request = validateRefreshBody(body);
  const supabase = getSupabaseAuthClient();
  const { data, error } = await supabase.auth.refreshSession({
    refresh_token: request.refreshToken,
  });
  if (error || !data.session || !data.user) {
    throw new ApiFailure(401, "UNAUTHORIZED", "The refresh token is invalid or expired.");
  }
  return {
    accessToken: data.session.access_token,
    refreshToken: data.session.refresh_token ?? null,
    userId: data.user.id,
    email: data.user.email ?? "",
  };
}

export async function proxySignout(accessToken: string): Promise<void> {
  // The user-scoped client cannot take a bearer header anymore; revoke the session via the admin API.
  const service = getSupabaseServiceClient();
  const { error } = await service.auth.admin.signOut(accessToken, "local");
  if (error) {
    throw new ApiFailure(401, "UNAUTHORIZED", "Unable to sign out.");
  }
}

export async function verifyUserBearer(request: Request): Promise<string> {
  const authorization = request.headers.get("authorization");
  const match = authorization && /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(authorization);
  if (!match) {
    throw new ApiFailure(401, "UNAUTHORIZED", "A valid bearer token is required.");
  }
  const claims = await verifySupabaseJwt(match[1]);
  return claims.sub;
}

export async function proxySetPassword(accessToken: string, body: unknown): Promise<void> {
  const request = validateSetPasswordBody(body);
  // user-scoped updateUser() no longer accepts a bearer header; resolve the user from the JWT, then update via the admin API.
  const claims = await verifySupabaseJwt(accessToken);
  const service = getSupabaseServiceClient();
  const { error } = await service.auth.admin.updateUserById(claims.sub, { password: request.password });
  if (error) {
    throw new ApiFailure(400, "VALIDATION_FAILED", "Unable to update password.");
  }
}

export async function getCurrentUser(accessToken: string): Promise<{
  id: string;
  email: string | null;
  userMetadata: Record<string, unknown> | null;
  appMetadata: Record<string, unknown> | null;
}> {
  const supabase = getSupabaseAuthClient();
  const { data, error } = await supabase.auth.getUser(accessToken);
  if (error || !data.user) {
    throw new ApiFailure(401, "UNAUTHORIZED", "Unable to verify the signed-in account.");
  }
  return {
    id: data.user.id,
    email: data.user.email ?? null,
    userMetadata: data.user.user_metadata ?? null,
    appMetadata: data.user.app_metadata ?? null,
  };
}

/*──────────────────────────────────────────────────────────────
  GitHub-linked notes access
  ─────────────────────────────────────────────────────────────*/

const GITHUB_TOKEN_CIPHER_KEY = process.env.GITHUB_TOKEN_ENCRYPTION_KEY?.trim();

function deriveKey(password: string): Buffer {
  return scryptSync(password, "notebooks-github-token-v1", 32);
}

function encryptToken(plaintext: string): string {
  if (!GITHUB_TOKEN_CIPHER_KEY) return plaintext;
  const key = deriveKey(GITHUB_TOKEN_CIPHER_KEY);
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

function decryptToken(ciphertext: string): string {
  if (!GITHUB_TOKEN_CIPHER_KEY) return ciphertext;
  const key = deriveKey(GITHUB_TOKEN_CIPHER_KEY);
  const data = Buffer.from(ciphertext, "base64");
  const iv = data.subarray(0, 16);
  const tag = data.subarray(16, 32);
  const encrypted = data.subarray(32);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

export type GitHubRepoSummary = {
  repoFullName: string;
  repoOwner: string;
  repoName: string;
  isEnabled: boolean;
  addedAt: string;
};

export async function storeGitHubToken(
  authUserId: string,
  accessToken: string,
  githubUserId: string,
  githubUsername: string,
): Promise<void> {
  const serviceClient = getSupabaseServiceClient();
  const encrypted = encryptToken(accessToken);
  let result;
  try {
    result = await serviceClient
      .from("api_github_tokens")
      .upsert(
        {
          auth_user_id: authUserId,
          encrypted_token: encrypted,
          github_user_id: githubUserId,
          github_username: githubUsername,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "auth_user_id" },
      )
      .select("auth_user_id")
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub token storage is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub token storage is unavailable.");
  }
}

export async function getGitHubToken(authUserId: string): Promise<string | null> {
  const serviceClient = getSupabaseServiceClient();
  let result;
  try {
    result = await serviceClient
      .from("api_github_tokens")
      .select("encrypted_token")
      .eq("auth_user_id", authUserId)
      .maybeSingle();
  } catch {
    return null;
  }
  if (result.error || !result.data) return null;
  const row = result.data as { encrypted_token: string };
  return decryptToken(row.encrypted_token);
}

export async function listGitHubRepos(accessToken: string): Promise<Array<{
  repoFullName: string;
  repoOwner: string;
  repoName: string;
}>> {
  let response: Response;
  try {
    response = await fetch("https://api.github.com/user/repos?per_page=100&sort=updated", {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "NoteBooks-Backend-v1",
      },
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
    });
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Unable to reach GitHub.");
  }
  if (!response.ok) {
    throw new ApiFailure(401, "UNAUTHORIZED", "GitHub access token is invalid or expired.");
  }
  let repos: unknown;
  try {
    repos = await response.json();
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "GitHub returned an invalid response.");
  }
  if (!Array.isArray(repos)) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "GitHub returned an invalid response.");
  }
  return repos
    .filter((item): item is Record<string, unknown> => isRecord(item))
    .map((item) => ({
      repoFullName: String(item.full_name ?? ""),
      repoOwner: String(isRecord(item.owner) ? item.owner.login ?? "" : ""),
      repoName: String(item.name ?? ""),
    }))
    .filter((item) => item.repoFullName.length > 0 && item.repoOwner.length > 0 && item.repoName.length > 0);
}

export async function listUserGitHubRepos(authUserId: string): Promise<GitHubRepoSummary[]> {
  const token = await getGitHubToken(authUserId);
  if (!token) return [];

  const githubRepos = await listGitHubRepos(token);
  const enabledSet = await getEnabledRepoSet(authUserId);

  return githubRepos.map((repo) => ({
    repoFullName: repo.repoFullName,
    repoOwner: repo.repoOwner,
    repoName: repo.repoName,
    isEnabled: enabledSet.has(repo.repoFullName),
    addedAt: "", // filled below if enabled
  }));
}

async function getEnabledRepoSet(authUserId: string): Promise<Set<string>> {
  const serviceClient = getSupabaseServiceClient();
  let result;
  try {
    result = await serviceClient
      .from("api_github_repos")
      .select("repo_full_name, added_at")
      .eq("auth_user_id", authUserId)
      .eq("is_enabled", true);
  } catch {
    return new Set();
  }
  if (result.error || !Array.isArray(result.data)) return new Set();
  const set = new Set<string>();
  for (const row of result.data as Array<{ repo_full_name: string; added_at: string }>) {
    set.add(row.repo_full_name);
  }
  return set;
}

export async function addGitHubRepo(
  authUserId: string,
  repoFullName: string,
  repoOwner: string,
  repoName: string,
): Promise<void> {
  const serviceClient = getSupabaseServiceClient();
  let result;
  try {
    result = await serviceClient
      .from("api_github_repos")
      .upsert(
        {
          auth_user_id: authUserId,
          repo_full_name: repoFullName,
          repo_owner: repoOwner,
          repo_name: repoName,
          is_enabled: true,
        },
        { onConflict: "auth_user_id, repo_full_name" },
      )
      .select("repo_full_name")
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub repo selection is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub repo selection is unavailable.");
  }
}

export async function removeGitHubRepo(
  authUserId: string,
  repoOwner: string,
  repoName: string,
): Promise<void> {
  const repoFullName = `${repoOwner}/${repoName}`;
  const serviceClient = getSupabaseServiceClient();
  let result;
  try {
    result = await serviceClient
      .from("api_github_repos")
      .delete()
      .eq("auth_user_id", authUserId)
      .eq("repo_full_name", repoFullName);
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub repo removal is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub repo removal is unavailable.");
  }
}

export async function toggleGitHubRepo(
  authUserId: string,
  repoFullName: string,
  repoOwner: string,
  repoName: string,
  isEnabled: boolean,
): Promise<void> {
  const serviceClient = getSupabaseServiceClient();
  let result;
  try {
    result = await serviceClient
      .from("api_github_repos")
      .upsert(
        {
          auth_user_id: authUserId,
          repo_full_name: repoFullName,
          repo_owner: repoOwner,
          repo_name: repoName,
          is_enabled: isEnabled,
        },
        { onConflict: "auth_user_id, repo_full_name" },
      )
      .select("repo_full_name")
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub repo selection is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub repo selection is unavailable.");
  }
}

export async function fetchGitHubContent(
  accessToken: string,
  owner: string,
  repo: string,
  path: string,
): Promise<{ content: string; sha: string; size: number; downloadUrl: string }> {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  let response: Response;
  try {
    response = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/vnd.github.raw",
          "User-Agent": "NoteBooks-Backend-v1",
        },
        signal: AbortSignal.timeout(15_000),
        cache: "no-store",
      },
    );
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Unable to reach GitHub.");
  }
  if (response.status === 404) {
    throw new ApiFailure(404, "NOT_FOUND", "The requested file was not found in the repository.");
  }
  if (!response.ok) {
    throw new ApiFailure(401, "UNAUTHORIZED", "Unable to access the repository.");
  }
  const content = await response.text();
  const sha = response.headers.get("etag")?.replace(/"/g, "") ?? "";
  const size = Number(response.headers.get("content-length") ?? content.length);
  const downloadUrl = `https://github.com/${owner}/${repo}/blob/main/${path}`;
  return { content, sha, size, downloadUrl };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

