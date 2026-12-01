import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OPTIONS as aiChatOptions,
  POST as postAiChat,
} from "@/app/api/v1/ai/chat/route";
import {
  GET as getChatMessages,
  OPTIONS as chatMessagesOptions,
  POST as postChatMessage,
} from "@/app/api/v1/chat/[room]/messages/route";
import {
  OPTIONS as authRateLimitOptions,
  POST as postAuthRateLimit,
} from "@/app/api/v1/auth/rate-limit/route";
import {
  OPTIONS as profileOptions,
  PATCH as patchProfile,
} from "@/app/api/v1/me/profile/route";
import {
  OPTIONS as sessionOptions,
  POST as postSession,
} from "@/app/api/v1/me/session/route";
import {
  GET as getAiUsage,
  OPTIONS as aiUsageOptions,
} from "@/app/api/v1/me/ai-usage/route";
import {
  OPTIONS as emailVerificationOptions,
  POST as postEmailVerification,
} from "@/app/api/v1/me/email-change/verification/route";

const state = vi.hoisted(() => ({
  client: {
    id: "site-public",
    name: "Synthetic public client",
    type: "first-party-public",
    scopes: ["read:notes", "user:data"],
    rateLimit: { requests: 120, windowSeconds: 60, burst: 30 },
    enabled: true,
  },
  limiterCalls: [] as Array<{ prefix: string; identifier: string }>,
  limiterConfigurations: [] as Array<Record<string, unknown>>,
  limiterOverrides: new Map<string, () => Promise<unknown>>(),
  limit: vi.fn(),
  redis: {
    incr: vi.fn(),
    set: vi.fn(),
    eval: vi.fn(),
    zrange: vi.fn(),
    pttl: vi.fn(),
  },
  tables: new Map<string, Array<Record<string, unknown>>>(),
  rpc: vi.fn(),
  authUser: null as Record<string, unknown> | null,
  userId: "2eb1df06-4b79-4b66-a240-826f73fda8a9",
  duplicateAccountId: false,
  duplicateGithubIdentity: false,
  insertFailure: null as string | null,
}));

vi.mock("@upstash/ratelimit", () => ({
  Ratelimit: class {
    private readonly prefix: string;

    constructor(configuration: Record<string, unknown>) {
      state.limiterConfigurations.push(configuration);
      this.prefix = String(configuration.prefix);
    }

    static slidingWindow(limit: number, window: string) {
      return { kind: "sliding-window", limit, window };
    }

    static tokenBucket(...args: unknown[]) {
      return { kind: "token-bucket", args };
    }

    limit(identifier: string) {
      state.limiterCalls.push({ prefix: this.prefix, identifier });
      const override = state.limiterOverrides.get(this.prefix);
      if (override) return override();
      return state.limit(identifier);
    }
  },
}));

vi.mock("@/lib/api-v1/redis", () => ({
  getRedisClient: () => state.redis,
}));

vi.mock("@/lib/auth/supabase-clients", () => ({
  getSupabaseServiceClient: () => ({
    auth: {
      admin: {
        getUserById: vi.fn(async (id: string) => ({
          data: { user: state.authUser ?? { id, identities: [] } },
          error: null,
        })),
      },
    },
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      let mode: "select" | "update" | "insert" = "select";
      let values: Record<string, unknown> = {};
      const rows = state.tables.get(table) ?? [];
      state.tables.set(table, rows);
      const builder: Record<string, (...args: unknown[]) => unknown> = {};

      builder.select = () => builder;
      builder.eq = (column: unknown, value: unknown) => {
        if (typeof column === "string") filters[column] = value;
        return builder;
      };
      builder.update = (input: unknown) => {
        mode = "update";
        values = input as Record<string, unknown>;
        return builder;
      };
      builder.insert = (input: unknown) => {
        mode = "insert";
        values = input as Record<string, unknown>;
        return builder;
      };
      const execute = async (): Promise<{ data: unknown; error: { code: string } | null }> => {
        if (state.insertFailure && mode === "insert" && table === state.insertFailure) {
          return { data: null, error: { code: "XX000" } };
        }
        if (mode === "insert") {
          const uniqueColumn = table === "account_sessions" ? "session_id" : null;
          if (uniqueColumn && rows.some((row) => row[uniqueColumn] === values[uniqueColumn])) {
            return { data: null, error: { code: "23505" } };
          }
          rows.push(values);
          return { data: values, error: null };
        }
        const index = rows.findIndex((row) => (
          Object.entries(filters).every(([key, value]) => row[key] === value)
        ));
        if (mode === "select") {
          return { data: index < 0 ? null : rows[index], error: null };
        }
        if (table === "accounts" && state.duplicateAccountId
          && typeof values.account_id === "string") {
          return { data: null, error: { code: "23505" } };
        }
        if (table === "accounts" && state.duplicateGithubIdentity
          && typeof values.github_user_id === "string") {
          return { data: null, error: { code: "23505" } };
        }
        if (index < 0) return { data: null, error: null };
        rows[index] = { ...rows[index], ...values };
        return { data: rows[index], error: null };
      };
      builder.maybeSingle = execute;
      builder.then = (...args: unknown[]) => {
        const [resolve, reject] = args as Array<((value: unknown) => unknown) | undefined>;
        return execute().then(resolve, reject);
      };
      return builder;
    },
    rpc: state.rpc,
  }),
}));

vi.mock("@/lib/auth/registry", () => ({
  getRegisteredClient: vi.fn(async (id: string) => (id === state.client.id ? state.client : null)),
}));

vi.mock("@/lib/auth/audit", () => ({
  recordAuthFailure: vi.fn(async () => undefined),
  writeAuditEvent: vi.fn(async () => undefined),
}));

vi.mock("@/lib/auth/request-signature", () => ({
  verifyServerRequestSignature: vi.fn(async () => undefined),
}));

vi.mock("@/lib/auth/supabase-auth", () => ({
  verifySupabaseJwt: vi.fn(async () => ({ sub: state.userId })),
}));

vi.mock("@/lib/api-v1/telemetry", () => ({
  recordApiTelemetry: vi.fn(async () => undefined),
}));

const ACCOUNT_A = "2eb1df06-4b79-4b66-a240-826f73fda8a9";
const ACCOUNT_B = "98bd5833-6edf-4b54-a1b0-cf9d1c4463a7";
const SESSION_ID = "cbd638d0-03f5-4e49-8d16-31cb1d96e933";
const VISITOR_ID = "c39db798-3a0c-4912-9bcb-54e6aefb9846";
const GROQ_SECRET = "synthetic-groq-secret-not-for-response";
const TURNSTILE_SECRET = "synthetic-turnstile-secret-not-for-response";

function jsonRequest(
  url: string,
  method: string,
  value: unknown,
  options: { token?: boolean; headers?: Record<string, string> } = {},
): Request {
  const headers = new Headers({
    "content-type": "application/json",
    "x-client-id": "site-public",
    ...options.headers,
  });
  if (options.token) headers.set("authorization", "Bearer synthetic-user-token");
  return new Request(url, { method, headers, body: JSON.stringify(value) });
}

function clientRequest(url: string, method = "GET", headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method,
    headers: { "x-client-id": "site-public", ...headers },
  });
}

function aiPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    message: "  Explain this concept  ",
    history: [{ role: "user", content: "Earlier question" }],
    context: [{ title: "Synthetic note", text: "Synthetic note excerpt" }],
    noteTitle: " Synthetic title ",
    webSearch: false,
    visitorId: VISITOR_ID,
    ...overrides,
  };
}

function accountRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    auth_user_id: ACCOUNT_A,
    account_id: "user-abcdef123456",
    user_name: "Synthetic Student",
    github_user_id: null,
    github_username: null,
    ...overrides,
  };
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

beforeEach(() => {
  state.client.scopes = ["read:notes", "user:data"];
  state.limiterCalls.length = 0;
  state.limiterConfigurations.length = 0;
  state.limiterOverrides.clear();
  state.limit.mockImplementation(async () => ({
    success: true,
    limit: 20,
    remaining: 19,
    reset: Date.now() + 30_000,
  }));
  state.redis.incr.mockResolvedValue(1);
  state.redis.set.mockResolvedValue("OK");
  state.redis.eval.mockImplementation(async (script: string) => (
    script.includes("redis.call(\"get\"") ? 1 : 1
  ));
  state.redis.zrange.mockResolvedValue([]);
  state.redis.pttl.mockResolvedValue(1_500);
  state.tables.clear();
  state.tables.set("accounts", [accountRow()]);
  state.tables.set("account_sessions", []);
  state.tables.set("ai_usage_events", []);
  state.rpc.mockImplementation(async (name: string) => {
    if (name === "get_active_ai_provider_key_slots") {
      return { data: [{ key_slot: "main" }], error: null };
    }
    if (name === "get_ai_usage_summary") {
      return {
        data: [{
          month_requests: "3",
          month_prompt_tokens: "30",
          month_completion_tokens: "40",
          all_time_requests: "8",
          all_time_prompt_tokens: "80",
          all_time_completion_tokens: "90",
        }],
        error: null,
      };
    }
    return { data: null, error: null };
  });
  state.authUser = null;
  state.userId = ACCOUNT_A;
  state.duplicateAccountId = false;
  state.duplicateGithubIdentity = false;
  state.insertFailure = null;
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("CORS_ALLOWED_ORIGINS", "https://reader.test");
  vi.stubEnv("GROQ_API_KEY_MAIN", GROQ_SECRET);
  vi.stubEnv("TURNSTILE_SECRET_KEY", TURNSTILE_SECRET);
  vi.stubEnv("APP_BASE_URL", "https://reader.test");
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://api.groq.com/openai/v1/chat/completions") {
      return Response.json({
        choices: [{ message: { content: "A synthetic answer" } }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      });
    }
    if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
      const body = String(init?.body ?? "");
      const params = new URLSearchParams(body);
      if (params.get("secret") !== TURNSTILE_SECRET) throw new Error("Unexpected Turnstile secret");
      return Response.json({ success: true, action: "email-change", hostname: "reader.test" });
    }
    throw new Error(`Blocked unmocked upstream request: ${url}`);
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Phase F account and chat API operations", () => {
  it("answers each route group's CORS preflight without bypassing client authentication", async () => {
    const groups = [
      {
        path: "/api/v1/ai/chat",
        method: "POST",
        allowed: ["POST"],
        options: aiChatOptions,
        invoke: (request: Request) => postAiChat(request),
        body: aiPayload(),
      },
      {
        path: "/api/v1/chat/global/messages",
        method: "GET",
        allowed: ["GET", "POST"],
        options: chatMessagesOptions,
        invoke: (request: Request) => getChatMessages(
          request,
          { params: Promise.resolve({ room: "global" }) },
        ),
      },
      {
        path: "/api/v1/auth/rate-limit",
        method: "POST",
        allowed: ["POST"],
        options: authRateLimitOptions,
        invoke: (request: Request) => postAuthRateLimit(request),
        body: { action: "password-login" },
      },
      {
        path: "/api/v1/me/profile",
        method: "PATCH",
        allowed: ["PATCH"],
        options: profileOptions,
        invoke: (request: Request) => patchProfile(request),
        body: { userName: "Unauthenticated" },
      },
      {
        path: "/api/v1/me/session",
        method: "POST",
        allowed: ["POST"],
        options: sessionOptions,
        invoke: (request: Request) => postSession(request),
        body: { sessionId: SESSION_ID },
      },
      {
        path: "/api/v1/me/ai-usage",
        method: "GET",
        allowed: ["GET"],
        options: aiUsageOptions,
        invoke: (request: Request) => getAiUsage(request),
      },
      {
        path: "/api/v1/me/email-change/verification",
        method: "POST",
        allowed: ["POST"],
        options: emailVerificationOptions,
        invoke: (request: Request) => postEmailVerification(request),
        body: { captchaToken: "synthetic-captcha" },
      },
    ] as const;

    for (const group of groups) {
      const preflight = await group.options(new Request(`https://backend.test${group.path}`, {
        method: "OPTIONS",
        headers: {
          origin: "https://reader.test",
          "access-control-request-method": group.method,
          "access-control-request-headers": "authorization, content-type, x-client-id",
        },
      }));
      expect(preflight.status, `${group.path} preflight`).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("https://reader.test");
      expect(preflight.headers.get("access-control-allow-methods")?.split(",").map((value) => value.trim()))
        .toEqual([...group.allowed, "OPTIONS"]);
      const allowedHeaders = preflight.headers.get("access-control-allow-headers")?.toLowerCase();
      expect(allowedHeaders).toContain("authorization");
      expect(allowedHeaders).toContain("content-type");
      expect(allowedHeaders).toContain("x-client-id");

      const headers = new Headers({ origin: "https://reader.test" });
      if ("body" in group) headers.set("content-type", "application/json");
      const actual = await group.invoke(new Request(`https://backend.test${group.path}`, {
        method: group.method,
        headers,
        ...("body" in group ? { body: JSON.stringify(group.body) } : {}),
      }));
      expect(actual.status, `${group.path} actual request`).toBe(401);
      expect(actual.headers.get("access-control-allow-origin")).toBe("https://reader.test");
      await expect(actual.json()).resolves.toMatchObject({
        error: { code: "UNAUTHENTICATED" },
      });
    }

    const bearerProtectedActuals = [
      {
        path: "/api/v1/ai/chat",
        method: "POST",
        expectedStatus: 403,
        invoke: (request: Request) => postAiChat(request),
        body: aiPayload({ tier: "high" }),
      },
      {
        path: "/api/v1/chat/global/messages",
        method: "POST",
        invoke: (request: Request) => postChatMessage(
          request,
          { params: Promise.resolve({ room: "global" }) },
        ),
        body: { text: "No bearer" },
      },
      {
        path: "/api/v1/me/profile",
        method: "PATCH",
        invoke: (request: Request) => patchProfile(request),
        body: { userName: "No bearer" },
      },
      {
        path: "/api/v1/me/session",
        method: "POST",
        invoke: (request: Request) => postSession(request),
        body: { sessionId: SESSION_ID },
      },
      {
        path: "/api/v1/me/ai-usage",
        method: "GET",
        invoke: (request: Request) => getAiUsage(request),
      },
      {
        path: "/api/v1/me/email-change/verification",
        method: "POST",
        invoke: (request: Request) => postEmailVerification(request),
        body: { captchaToken: "synthetic-captcha" },
      },
    ] as const;
    for (const item of bearerProtectedActuals) {
      const headers = new Headers({
        origin: "https://reader.test",
        "x-client-id": "site-public",
      });
      if ("body" in item) headers.set("content-type", "application/json");
      const actual = await item.invoke(new Request(`https://backend.test${item.path}`, {
        method: item.method,
        headers,
        ...("body" in item ? { body: JSON.stringify(item.body) } : {}),
      }));
      expect(actual.status, `${item.path} bearer requirement`).toBe(
        "expectedStatus" in item ? item.expectedStatus : 401,
      );
      expect(actual.headers.get("access-control-allow-origin")).toBe("https://reader.test");
    }

    const rejectedHeader = await aiChatOptions(new Request("https://backend.test/api/v1/ai/chat", {
      method: "OPTIONS",
      headers: {
        origin: "https://reader.test",
        "access-control-request-method": "POST",
        "access-control-request-headers": "x-not-allowed",
      },
    }));
    expect(rejectedHeader.status).toBe(403);
  });

  it("allows anonymous low-tier AI and applies strict required fields, default tier, and no-store", async () => {
    const response = await postAiChat(jsonRequest(
      "https://backend.test/api/v1/ai/chat",
      "POST",
      aiPayload(),
    ));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      answer: "A synthetic answer",
      usage: { promptTokens: 11, completionTokens: 7, requestsRemaining: 19 },
      model: "llama-3.1-8b-instant",
      tier: "low",
    });
    const providerRequest = vi.mocked(fetch).mock.calls[0];
    const providerBody = JSON.parse(String(providerRequest?.[1]?.body)) as {
      messages: Array<{ content: string }>;
    };
    expect(providerBody.messages.some(({ content }) => content.includes("Explain this concept"))).toBe(true);

    for (const field of ["message", "history", "context", "noteTitle", "webSearch", "visitorId"]) {
      const missing = aiPayload();
      delete missing[field];
      const invalid = await postAiChat(jsonRequest(
        "https://backend.test/api/v1/ai/chat",
        "POST",
        missing,
      ));
      expect(invalid.status, `missing ${field}`).toBe(422);
    }
    const unknownField = await postAiChat(jsonRequest(
      "https://backend.test/api/v1/ai/chat",
      "POST",
      aiPayload({ unexpected: true }),
    ));
    expect(unknownField.status).toBe(422);
  });

  it("rejects anonymous higher tiers and bounded or whitespace-invalid AI inputs", async () => {
    const forbidden = await postAiChat(jsonRequest(
      "https://backend.test/api/v1/ai/chat",
      "POST",
      aiPayload({ tier: "medium" }),
    ));
    expect(forbidden.status).toBe(403);

    for (const invalid of [
      aiPayload({ message: " \t\n " }),
      aiPayload({ message: "x".repeat(4_001) }),
      aiPayload({ history: Array(7).fill({ role: "user", content: "x" }) }),
      aiPayload({ history: [{ role: "user", content: "x".repeat(4_001) }] }),
      aiPayload({ history: Array(4).fill({ role: "assistant", content: "x".repeat(3_001) }) }),
      aiPayload({ context: Array(9).fill({ title: "t", text: "x" }) }),
      aiPayload({ context: [{ title: "t".repeat(301), text: "x" }] }),
      aiPayload({ context: [{ title: "t", text: "x".repeat(12_001) }] }),
      aiPayload({ context: Array(2).fill({ title: "t", text: "x".repeat(6_001) }) }),
      aiPayload({ visitorId: "not-a-uuid" }),
    ]) {
      const response = await postAiChat(jsonRequest(
        "https://backend.test/api/v1/ai/chat",
        "POST",
        invalid,
      ));
      expect(response.status).toBe(422);
    }
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("enforces the complete AI request body bound and validates explicit tiers", async () => {
    const invalidTier = await postAiChat(jsonRequest(
      "https://backend.test/api/v1/ai/chat",
      "POST",
      aiPayload({ tier: "unlimited" }),
    ));
    expect(invalidTier.status).toBe(422);

    const oversized = new Request("https://backend.test/api/v1/ai/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "x-client-id": "site-public" },
      body: JSON.stringify({ ...aiPayload(), padding: "x".repeat(65 * 1024) }),
    });
    const tooLarge = await postAiChat(oversized);
    expect(tooLarge.status).toBe(413);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("authenticates higher AI tiers and records usage against the verified account", async () => {
    state.client.scopes = ["read:notes"];
    const missingAccountScope = await postAiChat(jsonRequest(
      "https://backend.test/api/v1/ai/chat",
      "POST",
      aiPayload({ tier: "medium" }),
      { token: true },
    ));
    expect(missingAccountScope.status).toBe(403);
    state.client.scopes = ["read:notes", "user:data"];

    const response = await postAiChat(jsonRequest(
      "https://backend.test/api/v1/ai/chat",
      "POST",
      aiPayload({ tier: "extra" }),
      { token: true },
    ));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ tier: "extra" });
    expect(state.tables.get("ai_usage_events")).toEqual([
      expect.objectContaining({ account_id: "user-abcdef123456", prompt_tokens: 11, completion_tokens: 7 }),
    ]);
    expect(state.rpc).toHaveBeenCalledWith("record_ai_provider_key_usage", expect.objectContaining({
      p_key_slot: "main",
      p_prompt_tokens: 11,
      p_completion_tokens: 7,
    }));
    expect(state.limiterCalls.some(({ prefix, identifier }) => (
      prefix.includes("ai-chat-rate-limit:v1:account") && identifier === hash("user-abcdef123456")
    ))).toBe(true);
  });

  it("uses only trusted ingress IP for anonymous AI limits and emits no prompt or key in errors/logs", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const request = jsonRequest(
      "https://backend.test/api/v1/ai/chat",
      "POST",
      aiPayload(),
      { headers: { "x-forwarded-for": "198.51.100.77" } },
    );
    const response = await postAiChat(request);
    expect(response.status).toBe(200);
    expect(state.limiterCalls.some(({ prefix, identifier }) => (
      prefix.includes("ai-chat-rate-limit:v1:anonymous-ip")
      && identifier === hash("local-development")
    ))).toBe(true);

    vi.mocked(fetch).mockRejectedValue(new Error(`${GROQ_SECRET} private provider detail`));
    const failed = await postAiChat(jsonRequest(
      "https://backend.test/api/v1/ai/chat",
      "POST",
      aiPayload({ message: "synthetic-private-prompt" }),
    ));
    const failureText = await failed.text();
    expect(failed.status).toBe(502);
    expect(failureText).not.toContain(GROQ_SECRET);
    expect(failureText).not.toContain("synthetic-private-prompt");
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("falls back to the next Groq model after a provider 5xx", async () => {
    vi.mocked(fetch).mockImplementationOnce(async () => new Response("private provider error", {
      status: 503,
    }));
    const response = await postAiChat(jsonRequest(
      "https://backend.test/api/v1/ai/chat",
      "POST",
      aiPayload(),
    ));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ answer: "A synthetic answer" });
    const providerCalls = vi.mocked(fetch).mock.calls.filter(([url]) => (
      String(url) === "https://api.groq.com/openai/v1/chat/completions"
    ));
    expect(providerCalls).toHaveLength(2);
    expect(providerCalls.map(([, init]) => JSON.parse(String(init?.body)).model)).toEqual([
      "llama-3.1-8b-instant",
      "openai/gpt-oss-20b",
    ]);
  });

  it("records Groq 429 state, excludes that key, and retries with another configured key/model", async () => {
    vi.stubEnv("GROQ_API_KEY_SCIENCE", "synthetic-secondary-groq-secret");
    state.rpc.mockImplementation(async (name: string) => {
      if (name === "get_active_ai_provider_key_slots") {
        return { data: [{ key_slot: "main" }, { key_slot: "science" }], error: null };
      }
      if (name === "get_ai_usage_summary") {
        return {
          data: [{
            month_requests: "3",
            month_prompt_tokens: "30",
            month_completion_tokens: "40",
            all_time_requests: "8",
            all_time_prompt_tokens: "80",
            all_time_completion_tokens: "90",
          }],
          error: null,
        };
      }
      return { data: null, error: null };
    });
    vi.mocked(fetch).mockImplementationOnce(async () => new Response("private rate detail", {
      status: 429,
      headers: { "retry-after": "9" },
    }));
    const response = await postAiChat(jsonRequest(
      "https://backend.test/api/v1/ai/chat",
      "POST",
      aiPayload(),
    ));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ answer: "A synthetic answer" });
    const providerCalls = vi.mocked(fetch).mock.calls.filter(([url]) => (
      String(url) === "https://api.groq.com/openai/v1/chat/completions"
    ));
    expect(providerCalls).toHaveLength(2);
    expect(new Headers(providerCalls[0]?.[1]?.headers).get("authorization"))
      .toBe(`Bearer ${GROQ_SECRET}`);
    expect(new Headers(providerCalls[1]?.[1]?.headers).get("authorization"))
      .toBe("Bearer synthetic-secondary-groq-secret");
    expect(JSON.parse(String(providerCalls[1]?.[1]?.body)).model).toBe("openai/gpt-oss-20b");
    expect(state.rpc).toHaveBeenCalledWith("record_ai_provider_key_rate_limit", {
      p_key_slot: "main",
      p_retry_after_seconds: 9,
    });
  });

  it("honors the trusted Vercel IP and rejects unauthenticated requests missing required scopes", async () => {
    vi.stubEnv("VERCEL", "1");
    const response = await postAiChat(jsonRequest(
      "https://backend.test/api/v1/ai/chat",
      "POST",
      aiPayload(),
      { headers: { "x-vercel-forwarded-for": "203.0.113.9", "x-forwarded-for": "198.51.100.77" } },
    ));
    expect(response.status).toBe(200);
    expect(state.limiterCalls.some(({ prefix, identifier }) => (
      prefix.includes("ai-chat-rate-limit:v1:anonymous-ip") && identifier === hash("203.0.113.9")
    ))).toBe(true);

    state.client.scopes = ["user:data"];
    const missingReadScope = await postAiChat(jsonRequest(
      "https://backend.test/api/v1/ai/chat",
      "POST",
      aiPayload(),
    ));
    expect(missingReadScope.status).toBe(403);
  });

  it("validates chat room and cursor, returns public fields only, and applies shared cache", async () => {
    state.redis.zrange.mockResolvedValueOnce([JSON.stringify({
      seq: 4,
      room: "global",
      accountId: "private-account-id",
      userName: "Synthetic Student",
      text: "Hello",
      createdAt: 1_700_000_000_000,
    })]);
    const response = await getChatMessages(
      clientRequest("https://backend.test/api/v1/chat/global/messages"),
      { params: Promise.resolve({ room: "global" }) },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=3, must-revalidate");
    expect(state.redis.zrange).toHaveBeenCalledWith(
      "notebooks:chat:v1:global:messages",
      0,
      49,
      { rev: true },
    );
    const body = await response.json() as { messages: Array<Record<string, unknown>> };
    expect(body.messages).toEqual([{
      seq: 4,
      userName: "Synthetic Student",
      text: "Hello",
      createdAt: 1_700_000_000_000,
    }]);
    expect(JSON.stringify(body)).not.toContain("accountId");

    for (const [room, query, expectedStatus] of [
      ["private", "", 404],
      ["global", "?after=-1", 400],
      ["global", "?after=1.5", 400],
      ["global", "?after=9007199254740992", 400],
      ["global", "?after=1&after=2", 400],
    ] as const) {
      const invalid = await getChatMessages(
        clientRequest(`https://backend.test/api/v1/chat/${room}/messages${query}`),
        { params: Promise.resolve({ room }) },
      );
      expect(invalid.status).toBe(expectedStatus);
    }

    await getChatMessages(
      clientRequest("https://backend.test/api/v1/chat/global/messages?after=42"),
      { params: Promise.resolve({ room: "global" }) },
    );
    expect(state.redis.zrange).toHaveBeenLastCalledWith(
      "notebooks:chat:v1:global:messages",
      43,
      "+inf",
      { byScore: true, offset: 0, count: 50 },
    );
    const callsBeforeMaxCursor = state.redis.zrange.mock.calls.length;
    await getChatMessages(
      clientRequest(`https://backend.test/api/v1/chat/global/messages?after=${Number.MAX_SAFE_INTEGER}`),
      { params: Promise.resolve({ room: "global" }) },
    );
    expect(state.redis.zrange).toHaveBeenCalledTimes(callsBeforeMaxCursor);
  });

  it("posts normalized authenticated chat messages with cooldown and bounded Redis retention", async () => {
    const response = await postChatMessage(
      jsonRequest("https://backend.test/api/v1/chat/global/messages", "POST", {
        text: "  Cafe\u0301\ttext\r\nline\u0000three\n\n\nfour  ",
      }, { token: true }),
      { params: Promise.resolve({ room: "global" }) },
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const result = await response.json() as { message: Record<string, unknown> };
    expect(result.message).toMatchObject({
      seq: 1,
      userName: "Synthetic Student",
      text: "Café text\nlinethree\n\nfour",
    });
    expect(result.message).not.toHaveProperty("accountId");
    expect(state.redis.set).toHaveBeenCalledWith(
      expect.stringContaining(":cooldown:"),
      "1",
      { nx: true, px: 3_000 },
    );
    const postScript = state.redis.eval.mock.calls.find(([script]) => String(script).includes("ZREMRANGEBYRANK"));
    expect(postScript?.[2]).toEqual([expect.any(String), "500", "2592000"]);
    expect(JSON.parse(`{${String(postScript?.[2]?.[0])}}`)).toMatchObject({
      accountId: "user-abcdef123456",
      userName: "Synthetic Student",
      text: "Café text\nlinethree\n\nfour",
    });
  });

  it("rejects anonymous, invalid, empty, oversized and rate-limited chat posts", async () => {
    const anonymous = await postChatMessage(
      jsonRequest("https://backend.test/api/v1/chat/global/messages", "POST", { text: "Hi" }),
      { params: Promise.resolve({ room: "global" }) },
    );
    expect(anonymous.status).toBe(401);

    for (const text of [" \t\n ", "x".repeat(501)]) {
      const invalid = await postChatMessage(
        jsonRequest("https://backend.test/api/v1/chat/global/messages", "POST", { text }, { token: true }),
        { params: Promise.resolve({ room: "global" }) },
      );
      expect(invalid.status).toBe(422);
    }
    state.redis.set.mockResolvedValueOnce(null);
    const cooledDown = await postChatMessage(
      jsonRequest("https://backend.test/api/v1/chat/global/messages", "POST", { text: "Hi" }, { token: true }),
      { params: Promise.resolve({ room: "global" }) },
    );
    expect(cooledDown.status).toBe(429);
    expect(cooledDown.headers.get("retry-after")).toBeTruthy();

    state.limiterOverrides.set("notebooks:chat-rate-limit:v1:1-m", async () => ({
      success: false,
      limit: 20,
      remaining: 0,
      reset: Date.now() + 10_000,
    }));
    const rateLimited = await postChatMessage(
      jsonRequest("https://backend.test/api/v1/chat/global/messages", "POST", { text: "After cooldown" }, { token: true }),
      { params: Promise.resolve({ room: "global" }) },
    );
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get("retry-after")).toBe("10");
  });

  it("fails closed when chat storage or Redis protection fails", async () => {
    state.redis.zrange.mockRejectedValueOnce(new Error("synthetic Redis failure"));
    const getFailure = await getChatMessages(
      clientRequest("https://backend.test/api/v1/chat/global/messages"),
      { params: Promise.resolve({ room: "global" }) },
    );
    expect(getFailure.status).toBe(503);

    state.redis.eval.mockRejectedValueOnce(new Error("synthetic Redis failure"));
    const postFailure = await postChatMessage(
      jsonRequest("https://backend.test/api/v1/chat/global/messages", "POST", { text: "Hi" }, { token: true }),
      { params: Promise.resolve({ room: "global" }) },
    );
    expect(postFailure.status).toBe(503);

    state.limiterOverrides.set("notebooks:chat-rate-limit:v1:1-m", async () => {
      throw new Error("synthetic Redis limiter failure");
    });
    const limited = await postChatMessage(
      jsonRequest("https://backend.test/api/v1/chat/global/messages", "POST", { text: "Again" }, { token: true }),
      { params: Promise.resolve({ room: "global" }) },
    );
    expect(limited.status).toBe(503);
  });

  it("allows only current auth-rate actions and uses a trusted server-derived IP", async () => {
    vi.stubEnv("VERCEL", "1");
    const response = await postAuthRateLimit(jsonRequest(
      "https://backend.test/api/v1/auth/rate-limit",
      "POST",
      { action: "password-login" },
      { headers: { "x-vercel-forwarded-for": "203.0.113.50", "x-forwarded-for": "192.0.2.99" } },
    ));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("ratelimit-limit")).toBe("20");
    expect(response.headers.get("ratelimit-remaining")).toBe("19");
    expect(state.limiterCalls.some(({ prefix, identifier }) => (
      prefix === "notebooks:auth-rate-limit:v1:password-login"
      && identifier === hash("203.0.113.50")
    ))).toBe(true);

    for (const action of [
      "email-signup",
      "password-login",
      "signup-code-resend",
      "signup-code-verify",
      "password-reset",
    ]) {
      await postAuthRateLimit(jsonRequest(
        "https://backend.test/api/v1/auth/rate-limit",
        "POST",
        { action },
      ));
    }
    expect(state.limiterConfigurations.filter(({ prefix }) => (
      typeof prefix === "string" && prefix.startsWith("notebooks:auth-rate-limit:v1:")
    )).map(({ prefix, limiter }) => [prefix, limiter])).toEqual(expect.arrayContaining([
      ["notebooks:auth-rate-limit:v1:email-signup", { kind: "sliding-window", limit: 5, window: "1 h" }],
      ["notebooks:auth-rate-limit:v1:password-login", { kind: "sliding-window", limit: 10, window: "5 m" }],
      ["notebooks:auth-rate-limit:v1:signup-code-resend", { kind: "sliding-window", limit: 3, window: "1 h" }],
      ["notebooks:auth-rate-limit:v1:signup-code-verify", { kind: "sliding-window", limit: 10, window: "5 m" }],
      ["notebooks:auth-rate-limit:v1:password-reset", { kind: "sliding-window", limit: 5, window: "1 h" }],
    ]));
    const callerIp = await postAuthRateLimit(jsonRequest(
      "https://backend.test/api/v1/auth/rate-limit",
      "POST",
      { action: "password-login", ip: "192.0.2.99" },
    ));
    expect(callerIp.status).toBe(422);

    for (const action of ["other", "email-change"]) {
      const invalid = await postAuthRateLimit(jsonRequest(
        "https://backend.test/api/v1/auth/rate-limit",
        "POST",
        { action },
      ));
      expect(invalid.status).toBe(422);
    }
  });

  it("returns common rate-limit errors and fails closed on auth limiter errors", async () => {
    state.limiterOverrides.set("notebooks:auth-rate-limit:v1:email-signup", async () => ({
      success: false,
      limit: 5,
      remaining: 0,
      reset: Date.now() + 12_000,
    }));
    const denied = await postAuthRateLimit(jsonRequest(
      "https://backend.test/api/v1/auth/rate-limit",
      "POST",
      { action: "email-signup" },
    ));
    expect(denied.status).toBe(429);
    expect(denied.headers.get("retry-after")).toBe("12");
    await expect(denied.json()).resolves.toMatchObject({ error: { code: "RATE_LIMITED" } });

    state.limiterOverrides.set("notebooks:auth-rate-limit:v1:password-reset", async () => {
      throw new Error("synthetic Redis error");
    });
    const unavailable = await postAuthRateLimit(jsonRequest(
      "https://backend.test/api/v1/auth/rate-limit",
      "POST",
      { action: "password-reset" },
    ));
    expect(unavailable.status).toBe(503);
  });

  it("scopes profile edits to the verified owner and permits generated-to-custom IDs only", async () => {
    const response = await patchProfile(jsonRequest(
      "https://backend.test/api/v1/me/profile",
      "PATCH",
      { accountId: "student_42", userName: "  New Name  ", authUserId: ACCOUNT_B },
      { token: true },
    ));
    expect(response.status).toBe(422); // extra caller-supplied identity is not accepted

    const accepted = await patchProfile(jsonRequest(
      "https://backend.test/api/v1/me/profile",
      "PATCH",
      { accountId: "student_42", userName: "  New Name  " },
      { token: true },
    ));
    expect(accepted.status).toBe(200);
    expect(await accepted.clone().json()).toEqual({ accountId: "student_42", userName: "New Name" });
    expect(accepted.headers.get("cache-control")).toBe("private, no-store");
    expect(state.tables.get("accounts")?.[0]?.auth_user_id).toBe(ACCOUNT_A);
    expect(JSON.stringify(await accepted.clone().json())).not.toContain(ACCOUNT_A);

    const immutable = await patchProfile(jsonRequest(
      "https://backend.test/api/v1/me/profile",
      "PATCH",
      { accountId: "different_id" },
      { token: true },
    ));
    expect(immutable.status).toBe(409);
  });

  it("validates profile IDs and names and maps duplicate account IDs to conflict", async () => {
    for (const invalid of [
      {},
      { accountId: "UpperCase" },
      { accountId: "ab" },
      { userName: "   " },
      { userName: "x".repeat(41) },
    ]) {
      const response = await patchProfile(jsonRequest(
        "https://backend.test/api/v1/me/profile",
        "PATCH",
        invalid,
        { token: true },
      ));
      expect(response.status).toBe(422);
    }
    state.duplicateAccountId = true;
    const duplicate = await patchProfile(jsonRequest(
      "https://backend.test/api/v1/me/profile",
      "PATCH",
      { accountId: "taken-id" },
      { token: true },
    ));
    expect(duplicate.status).toBe(409);
  });

  it("binds validated sessions to the verified identity and ignores editable GitHub metadata", async () => {
    const invalid = await postSession(jsonRequest(
      "https://backend.test/api/v1/me/session",
      "POST",
      { sessionId: "not-a-uuid", githubUserId: "attacker" },
      { token: true },
    ));
    expect(invalid.status).toBe(422);

    state.authUser = {
      id: ACCOUNT_A,
      user_metadata: { github_user_id: "forged-id", github_username: "forged-name" },
      identities: [{
        provider: "github",
        id: "verified-github-123",
        identity_data: { login: "verified-login" },
      }],
    };
    const response = await postSession(jsonRequest(
      "https://backend.test/api/v1/me/session",
      "POST",
      { sessionId: SESSION_ID },
      { token: true },
    ));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      authUserId: ACCOUNT_A,
      userId: "user-abcdef123456",
      userName: "Synthetic Student",
      githubUserId: "verified-github-123",
      githubUsername: "verified-login",
      needsSetup: true,
    });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(state.tables.get("account_sessions")).toEqual([
      { session_id: SESSION_ID, auth_user_id: ACCOUNT_A },
    ]);
    expect(state.tables.get("accounts")?.[0]?.github_user_id).toBe("verified-github-123");

    state.duplicateGithubIdentity = true;
    const githubConflict = await postSession(jsonRequest(
      "https://backend.test/api/v1/me/session",
      "POST",
      { sessionId: "037c7378-ef80-4df2-af56-951bf1fe9886" },
      { token: true },
    ));
    expect(githubConflict.status).toBe(409);
    state.duplicateGithubIdentity = false;

    state.tables.set("account_sessions", [{ session_id: SESSION_ID, auth_user_id: ACCOUNT_B }]);
    const conflict = await postSession(jsonRequest(
      "https://backend.test/api/v1/me/session",
      "POST",
      { sessionId: SESSION_ID },
      { token: true },
    ));
    expect(conflict.status).toBe(409);
  });

  it("returns only the authenticated account's six safe AI usage counters", async () => {
    const response = await getAiUsage(clientRequest(
      "https://backend.test/api/v1/me/ai-usage?accountId=attacker",
      "GET",
      { authorization: "Bearer synthetic-user-token" },
    ));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const usage = await response.json();
    expect(usage).toEqual({
      month_requests: 3,
      month_prompt_tokens: 30,
      month_completion_tokens: 40,
      all_time_requests: 8,
      all_time_prompt_tokens: 80,
      all_time_completion_tokens: 90,
    });
    expect(state.rpc).toHaveBeenCalledWith("get_ai_usage_summary", { p_account_id: "user-abcdef123456" });
    expect(JSON.stringify(usage)).not.toContain("accountId");
    expect((await getAiUsage(clientRequest(
      "https://backend.test/api/v1/me/ai-usage",
    ))).status).toBe(401);
  });

  it("requires account auth, bounded captcha input, configured host and exact Turnstile purpose", async () => {
    const unauthenticated = await postEmailVerification(jsonRequest(
      "https://backend.test/api/v1/me/email-change/verification",
      "POST",
      { captchaToken: "synthetic-captcha" },
    ));
    expect(unauthenticated.status).toBe(401);

    for (const captchaToken of ["", "x".repeat(2_049)]) {
      const invalid = await postEmailVerification(jsonRequest(
        "https://backend.test/api/v1/me/email-change/verification",
        "POST",
        { captchaToken },
        { token: true },
      ));
      expect(invalid.status).toBe(422);
    }

    const verified = await postEmailVerification(jsonRequest(
      "https://backend.test/api/v1/me/email-change/verification",
      "POST",
      { captchaToken: "synthetic-captcha-token" },
      { token: true },
    ));
    expect(verified.status).toBe(200);
    expect(verified.headers.get("cache-control")).toBe("no-store");
    await expect(verified.json()).resolves.toEqual({ verified: true });

    vi.mocked(fetch).mockImplementationOnce(async () => Response.json({
      success: true,
      action: "signup",
      hostname: "reader.test",
    }));
    const wrongPurpose = await postEmailVerification(jsonRequest(
      "https://backend.test/api/v1/me/email-change/verification",
      "POST",
      { captchaToken: "synthetic-captcha-token" },
      { token: true },
    ));
    expect(wrongPurpose.status).toBe(403);
  });

  it("hides Turnstile tokens and secrets and fails closed on missing configuration or provider faults", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("TURNSTILE_SECRET_KEY", "");
    const missing = await postEmailVerification(jsonRequest(
      "https://backend.test/api/v1/me/email-change/verification",
      "POST",
      { captchaToken: "private-captcha-token" },
      { token: true },
    ));
    expect(missing.status).toBe(503);
    expect(await missing.text()).not.toContain("private-captcha-token");

    vi.stubEnv("TURNSTILE_SECRET_KEY", TURNSTILE_SECRET);
    vi.mocked(fetch).mockRejectedValueOnce(new Error(`${TURNSTILE_SECRET} provider detail`));
    const providerFailure = await postEmailVerification(jsonRequest(
      "https://backend.test/api/v1/me/email-change/verification",
      "POST",
      { captchaToken: "private-captcha-token" },
      { token: true },
    ));
    const body = await providerFailure.text();
    expect(providerFailure.status).toBe(503);
    expect(body).not.toContain(TURNSTILE_SECRET);
    expect(body).not.toContain("private-captcha-token");
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("rate-limits email verification per verified account and rejects hostname mismatches", async () => {
    state.limiterOverrides.set("notebooks:auth-rate-limit:v1:email-change", async () => ({
      success: false,
      limit: 3,
      remaining: 0,
      reset: Date.now() + 60_000,
    }));
    const limited = await postEmailVerification(jsonRequest(
      "https://backend.test/api/v1/me/email-change/verification",
      "POST",
      { captchaToken: "private-captcha" },
      { token: true },
    ));
    expect(limited.status).toBe(429);
    expect(state.limiterCalls.some(({ prefix, identifier }) => (
      prefix === "notebooks:auth-rate-limit:v1:email-change" && identifier === hash(ACCOUNT_A)
    ))).toBe(true);

    state.limiterOverrides.delete("notebooks:auth-rate-limit:v1:email-change");
    vi.mocked(fetch).mockImplementationOnce(async () => Response.json({
      success: true,
      action: "email-change",
      hostname: "attacker.test",
    }));
    const wrongHost = await postEmailVerification(jsonRequest(
      "https://backend.test/api/v1/me/email-change/verification",
      "POST",
      { captchaToken: "private-captcha" },
      { token: true },
    ));
    expect(wrongHost.status).toBe(403);
  });
});
