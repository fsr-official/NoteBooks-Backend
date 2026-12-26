import "server-only";

import { handleCorsPreflight } from "@/lib/auth/cors";
import { ApiFailure } from "@/lib/api-v1/errors";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { requireUserBearer } from "@/lib/auth/authorization";
import { withClientAuthentication } from "@/lib/auth/public-route";
import { getGitHubToken } from "@/lib/api-v1/auth-ops";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const GITHUB_API = "https://api.github.com";

function requireAppBaseUrl(): string {
  const value = process.env.APP_BASE_URL?.trim();
  if (!value) throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "APP_BASE_URL is not configured.");
  return value.replace(/\/+$/, "");
}

function requireWebhookSecret(): string {
  const secret = process.env.GITHUB_WEBHOOK_SECRET?.trim();
  if (!secret) throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GITHUB_WEBHOOK_SECRET is not configured.");
  return secret;
}

function webhookUrl(appBaseUrl: string): string {
  return `${appBaseUrl}/api/webhooks/github`;
}

function validateOwnerRepo(owner: string, repo: string): { owner: string; repo: string } {
  const pattern = /^[\w.-]+$/;
  if (!owner || !pattern.test(owner)) throw new ApiFailure(422, "VALIDATION_FAILED", "Invalid owner.");
  if (!repo || !pattern.test(repo)) throw new ApiFailure(422, "VALIDATION_FAILED", "Invalid repo.");
  return { owner, repo };
}

interface GitHubHook {
  id: number;
  name: string;
  active: boolean;
  events: string[];
  config: { url?: string; secret?: string; content_type?: string; insecure_ssl?: string };
}

async function githubRequest(token: string, path: string, init?: RequestInit): Promise<Response> {
  const headers: Headers = new Headers({
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "NoteBooks-Backend-v1",
  });
  if (init?.headers) {
    if (init.headers instanceof Headers) {
      init.headers.forEach((value, key) => headers.set(key, value));
    } else if (Array.isArray(init.headers)) {
      for (const [key, value] of init.headers) headers.set(key, value);
    } else {
      for (const [key, value] of Object.entries(init.headers)) headers.set(key, value);
    }
  }
  const { headers: _ignored, ...rest } = init ?? {};
  const response = await fetch(`${GITHUB_API}${path}`, {
    headers,
    signal: AbortSignal.timeout(30_000),
    cache: "no-store",
    ...rest,
  });
  return response;
}

export async function GET(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async (client) => {
    const { id: authUserId } = await requireUserBearer(request, client);
    const { searchParams } = new URL(request.url);
    const ownerParam = searchParams.get("owner");
    const repoParam = searchParams.get("repo");
    if (!ownerParam || !repoParam) {
      throw new ApiFailure(422, "VALIDATION_FAILED", "owner and repo query parameters are required.");
    }
    const { owner, repo } = validateOwnerRepo(ownerParam, repoParam);

    const token = await getGitHubToken(authUserId);
    if (!token) {
      throw new ApiFailure(401, "UNAUTHENTICATED", "GitHub account is not linked. Link it via /api/v1/github/oauth/url first.");
    }

    const appBaseUrl = requireAppBaseUrl();

    const response = await githubRequest(token, `/repos/${owner}/${repo}/hooks`);
    if (!response.ok) {
      if (response.status === 404) throw new ApiFailure(404, "NOT_FOUND", "Repository not found or you do not have access to it.");
      throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Failed to list GitHub webhooks.");
    }

    let hooks: GitHubHook[];
    try {
      hooks = (await response.json()) as GitHubHook[];
    } catch {
      throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "GitHub returned an invalid webhook list.");
    }

    const targetUrl = webhookUrl(appBaseUrl);
    const ours = hooks.filter((hook) => hook.config.url === targetUrl);

    return jsonRepresentation(
      request,
      {
        registered: ours.length > 0,
        webhook: ours.length > 0 ? { id: ours[0].id, active: ours[0].active, events: ours[0].events, url: ours[0].config.url } : null,
        total: hooks.length,
      },
      "no-store",
    );
  });
}

export async function POST(request: Request): Promise<Response> {
  return withClientAuthentication(request, ["user:data"], async (client) => {
    const { id: authUserId } = await requireUserBearer(request, client);
    const { searchParams } = new URL(request.url);
    const ownerParam = searchParams.get("owner");
    const repoParam = searchParams.get("repo");
    if (!ownerParam || !repoParam) {
      throw new ApiFailure(422, "VALIDATION_FAILED", "owner and repo query parameters are required.");
    }
    const { owner, repo } = validateOwnerRepo(ownerParam, repoParam);

    const token = await getGitHubToken(authUserId);
    if (!token) {
      throw new ApiFailure(401, "UNAUTHENTICATED", "GitHub account is not linked. Link it via /api/v1/github/oauth/url first.");
    }

    const appBaseUrl = requireAppBaseUrl();
    const secret = requireWebhookSecret();
    const targetUrl = webhookUrl(appBaseUrl);

    // Avoid registering a duplicate webhook for the same callback URL.
    const listResponse = await githubRequest(token, `/repos/${owner}/${repo}/hooks`);
    if (!listResponse.ok) {
      if (listResponse.status === 404) throw new ApiFailure(404, "NOT_FOUND", "Repository not found or you do not have access to it.");
      throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Failed to list GitHub webhooks.");
    }
    let hooks: GitHubHook[];
    try {
      hooks = (await listResponse.json()) as GitHubHook[];
    } catch {
      throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "GitHub returned an invalid webhook list.");
    }
    const existing = hooks.find((hook) => hook.config.url === targetUrl);
    if (existing) {
      return jsonRepresentation(
        request,
        { ok: true, alreadyRegistered: true, webhook: { id: existing.id, active: existing.active, events: existing.events, url: existing.config.url } },
        "no-store",
      );
    }

    const body = {
      name: "web",
      active: true,
      events: ["push"],
      config: {
        url: targetUrl,
        content_type: "json",
        secret,
        insecure_ssl: "0",
      },
    };

    const createResponse = await githubRequest(token, `/repos/${owner}/${repo}/hooks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!createResponse.ok) {
      if (createResponse.status === 401 || createResponse.status === 403) {
        throw new ApiFailure(403, "FORBIDDEN", "Your GitHub token does not have permission to manage webhooks for this repository (needs admin access).");
      }
      if (createResponse.status === 404) throw new ApiFailure(404, "NOT_FOUND", "Repository not found or you do not have access to it.");
      throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Failed to create GitHub webhook.");
    }

    let created: GitHubHook;
    try {
      created = (await createResponse.json()) as GitHubHook;
    } catch {
      throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "GitHub returned an invalid webhook response.");
    }

    return jsonRepresentation(
      request,
      {
        ok: true,
        alreadyRegistered: false,
        webhook: { id: created.id, active: created.active, events: created.events, url: created.config.url },
      },
      "no-store",
    );
  });
}

export async function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["GET", "POST"]);
}
