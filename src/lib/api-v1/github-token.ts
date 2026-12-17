import "server-only";

import { ApiFailure } from "./errors";

const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID;
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET;

const GITHUB_TOKEN_ENDPOINT = "https://github.com/login/oauth/access_token";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireGitHubAppConfig(): void {
  if (!GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The GitHub App is not configured on this server.");
  }
}

export interface GitHubTokenExchange {
  accessToken: string;
  scope: string;
  tokenType: string;
}

/**
 * Exchange a single-use GitHub OAuth authorization code for a user access token.
 *
 * The NoteBooks backend holds the GitHub App client secret so Electron never has to.
 * The returned access token is handed straight back to the caller (Electron) and is
 * never written to this server's logs, database, or any other durable store.
 */
export async function exchangeGitHubCode(code: unknown): Promise<GitHubTokenExchange> {
  requireGitHubAppConfig();
  if (typeof code !== "string" || !/^[A-Za-z0-9_-]{1,255}$/.test(code)) {
    throw new ApiFailure(400, "BAD_REQUEST", "A GitHub OAuth code is required.");
  }

  const response = await fetch(GITHUB_TOKEN_ENDPOINT, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "NoteBooks/1.0",
    },
    body: JSON.stringify({
      client_id: GITHUB_CLIENT_ID,
      client_secret: GITHUB_CLIENT_SECRET,
      code,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "GitHub token exchange failed.");
  }

  let payload: unknown;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "GitHub token exchange returned an invalid response.");
  }

  if (
    !isRecord(payload)
    || typeof payload.access_token !== "string"
    || payload.access_token.length === 0
  ) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "GitHub did not return an access token.");
  }

  return {
    accessToken: payload.access_token,
    scope: typeof payload.scope === "string" ? payload.scope : "",
    tokenType: typeof payload.token_type === "string" ? payload.token_type : "bearer",
  };
}
