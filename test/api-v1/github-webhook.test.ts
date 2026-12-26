import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withApiErrors } from "@/lib/api-v1/errors";

const authState = vi.hoisted(() => ({
  requireUserBearer: vi.fn(),
}));
const publicRouteState = vi.hoisted(() => ({
  withClientAuthentication: vi.fn(),
  withCors: vi.fn(),
}));
const corsState = vi.hoisted(() => ({
  handleCorsPreflight: vi.fn(),
}));
const githubTokenState = vi.hoisted(() => ({
  getGitHubToken: vi.fn(),
}));

vi.mock("@/lib/auth/authorization", () => ({
  requireUserBearer: authState.requireUserBearer,
}));
vi.mock("@/lib/auth/public-route", () => ({
  withClientAuthentication: publicRouteState.withClientAuthentication,
  withCors: publicRouteState.withCors,
}));
vi.mock("@/lib/auth/cors", () => ({
  handleCorsPreflight: corsState.handleCorsPreflight,
}));
vi.mock("@/lib/api-v1/auth-ops", () => ({
  getGitHubToken: githubTokenState.getGitHubToken,
}));

const USER_ID = "2eb1df06-4b79-4b66-a240-826f73fda8a9";
const TEST_TOKEN = "gho_test-token-1234567890abcdef";
const TEST_ORIGIN = "https://backend.test";

function makeRequest(method: "GET" | "POST", owner: string, repo: string): Request {
  return new Request(`${TEST_ORIGIN}/api/v1/github/repos/webhook?owner=${owner}&repo=${repo}`, {
    method,
    headers: { "x-client-id": "test-client", origin: TEST_ORIGIN },
  });
}

async function setupRoute(): Promise<{ GET: typeof import("@/app/api/v1/github/repos/[owner]/[repo]/webhook/route").GET; POST: typeof import("@/app/api/v1/github/repos/[owner]/[repo]/webhook/route").POST }> {
  // Imported lazily so mocks are in place first.
  const mod = await import("@/app/api/v1/github/repos/[owner]/[repo]/webhook/route");
  return { GET: mod.GET, POST: mod.POST };
}

beforeEach(() => {
  vi.resetAllMocks();
  authState.requireUserBearer.mockResolvedValue({ id: USER_ID });
  publicRouteState.withClientAuthentication.mockImplementation(
    async (_req: Request, _scopes: string[], operation: (client: { id: string }) => Promise<Response>) => {
      return withApiErrors(() => operation({ id: "test-client" }));
    },
  );
  publicRouteState.withCors.mockImplementation(async (_req: Request, operation: (origin: string | null) => Promise<Response>) => {
    return operation(null);
  });
  corsState.handleCorsPreflight.mockResolvedValue(new Response(null, { status: 204 }));
  githubTokenState.getGitHubToken.mockResolvedValue(TEST_TOKEN);
  vi.stubEnv("APP_BASE_URL", TEST_ORIGIN);
  vi.stubEnv("GITHUB_WEBHOOK_SECRET", "test-webhook-secret");
  global.fetch = vi.fn();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/v1/github/repos/[owner]/[repo]/webhook — list webhooks", () => {
  it("returns 401 when GitHub account is not linked", async () => {
    githubTokenState.getGitHubToken.mockResolvedValue(null);
    const { GET } = await setupRoute();
    const response = await GET(makeRequest("GET", "owner", "repo"));
    expect(response.status).toBe(401);
    const json = await response.json();
    expect(json.error.code).toBe("UNAUTHENTICATED");
  });

  it("returns registered:false when no webhooks exist", async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      Response.json([]),
    );
    const { GET } = await setupRoute();
    const response = await GET(makeRequest("GET", "owner", "repo"));
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.registered).toBe(false);
    expect(json.webhook).toBeNull();
    expect(json.total).toBe(0);
    const fetchCall = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(fetchCall[0]).toBe("https://api.github.com/repos/owner/repo/hooks");
    const headers = (fetchCall[1] as { headers?: Headers }).headers as Headers;
    expect(headers.get("Authorization")).toBe(`Bearer ${TEST_TOKEN}`);
  });

  it("returns registered:true when our webhook already exists", async () => {
    const targetUrl = `${TEST_ORIGIN}/api/webhooks/github`;
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      Response.json([
        { id: 42, name: "web", active: true, events: ["push"], config: { url: "https://example.com/other" } },
        { id: 99, name: "web", active: true, events: ["push"], config: { url: targetUrl } },
      ]),
    );
    const { GET } = await setupRoute();
    const response = await GET(makeRequest("GET", "owner", "repo"));
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.registered).toBe(true);
    expect(json.webhook).toMatchObject({ id: 99, active: true, events: ["push"], url: targetUrl });
  });

  it("returns 404 when the repository does not exist", async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }),
    );
    const { GET } = await setupRoute();
    const response = await GET(makeRequest("GET", "owner", "repo"));
    expect(response.status).toBe(404);
    const json = await response.json();
    expect(json.error.code).toBe("NOT_FOUND");
  });

  it("requires owner and repo query parameters", async () => {
    const { GET } = await setupRoute();
    const response = await GET(new Request(`${TEST_ORIGIN}/api/v1/github/repos/webhook`, { method: "GET" }));
    expect(response.status).toBe(422);
  });
});

describe("POST /api/v1/github/repos/[owner]/[repo]/webhook — register webhook", () => {
  it("returns 401 when GitHub account is not linked", async () => {
    githubTokenState.getGitHubToken.mockResolvedValue(null);
    const { POST } = await setupRoute();
    const response = await POST(makeRequest("POST", "owner", "repo"));
    expect(response.status).toBe(401);
    const json = await response.json();
    expect(json.error.code).toBe("UNAUTHENTICATED");
  });

  it("returns alreadyRegistered when webhook is already registered", async () => {
    const targetUrl = `${TEST_ORIGIN}/api/webhooks/github`;
    (global.fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(Response.json([{ id: 7, name: "web", active: true, events: ["push"], config: { url: targetUrl } }]));
    const { POST } = await setupRoute();
    const response = await POST(makeRequest("POST", "owner", "repo"));
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.ok).toBe(true);
    expect(json.alreadyRegistered).toBe(true);
    expect(json.webhook.id).toBe(7);
    // Should NOT call POST /hooks since it already exists.
    const postCalls = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call) => call[0]?.toString().includes("/hooks") && call[1]?.method === "POST",
    );
    expect(postCalls).toHaveLength(0);
  });

  it("creates a new webhook when none exists", async () => {
    const targetUrl = `${TEST_ORIGIN}/api/webhooks/github`;
    (global.fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(Response.json([])) // list: no existing hooks
      .mockResolvedValueOnce(
        Response.json({ id: 123, name: "web", active: true, events: ["push"], config: { url: targetUrl } }),
      ); // create: returns created hook
    const { POST } = await setupRoute();
    const response = await POST(makeRequest("POST", "owner", "repo"));
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.ok).toBe(true);
    expect(json.alreadyRegistered).toBe(false);
    expect(json.webhook).toMatchObject({ id: 123, active: true, events: ["push"], url: targetUrl });

    // Verify the create call body.
    const createCall = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[1];
    expect(createCall[0]).toBe("https://api.github.com/repos/owner/repo/hooks");
    expect(createCall[1]?.method).toBe("POST");
    const body = JSON.parse((createCall[1] as { body: string }).body);
    expect(body).toMatchObject({
      name: "web",
      active: true,
      events: ["push"],
      config: { url: targetUrl, content_type: "json", secret: "test-webhook-secret", insecure_ssl: "0" },
    });
  });

  it("returns 403 when the GitHub token lacks webhook permissions", async () => {
    (global.fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(Response.json([])) // list: no existing hooks
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 }));
    const { POST } = await setupRoute();
    const response = await POST(makeRequest("POST", "owner", "repo"));
    expect(response.status).toBe(403);
    const json = await response.json();
    expect(json.error.code).toBe("FORBIDDEN");
  });

  it("returns 404 when the repository does not exist", async () => {
    (global.fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }));
    const { POST } = await setupRoute();
    const response = await POST(makeRequest("POST", "owner", "repo"));
    expect(response.status).toBe(404);
    const json = await response.json();
    expect(json.error.code).toBe("NOT_FOUND");
  });
});
