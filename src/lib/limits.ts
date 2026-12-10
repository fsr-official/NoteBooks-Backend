/**
 * Central registry of the numeric limits, durations, and cache directives that define this
 * service's observable behaviour.
 *
 * Rules for this file:
 *
 *   - One value per rule. A limit that is client-visible must not be re-declared inside a
 *     feature module.
 *   - The values below are the ones the service already enforces. Centralizing them must not
 *     change behaviour, so moving a number here is a pure refactor.
 *   - A value that has not been decided must not be guessed here. The v2 callback body limit is
 *     read from the environment (see `src/lib/api-v2/contracts.ts`) rather than defaulted.
 *   - Changing a value here changes the public contract. Update the matching test and the
 *     working record in `/home/user/Documents/whats.md` in the same change.
 */

export const BODY_LIMIT_BYTES = {
  /** `GET/PATCH /api/v1/me`, `POST /api/v1/me/session`. */
  account: 64 * 1024,
  /** Admin client, key, and feature-flag mutations. */
  admin: 16 * 1024,
  /** `POST /api/v1/ai/chat`. */
  aiChat: 64 * 1024,
  /** `POST /api/v1/chat/messages`. */
  chat: 64 * 1024,
  /** `PUT /api/v1/me/progress`. */
  progress: 64 * 1024,
  /** `PUT /api/v1/me/settings`. */
  settings: 16 * 1024,
  /** Signed server-client request bodies. */
  signedRequest: 64 * 1024,
} as const;

export const PAGINATION = {
  defaultLimit: 50,
  maxLimit: 100,
  maxCursorLength: 512,
} as const;

export const CACHE_CONTROL = {
  noStore: "no-store",
  privateNoStore: "private, no-store",
  /** Shared cache for first-party public read responses. */
  publicShared: "public, max-age=60, must-revalidate",
  immutable: "public, max-age=31536000, immutable",
  /** Desmos script responses. */
  desmos: "public, max-age=300, must-revalidate",
  /** Public chat message feed. */
  chat: "public, max-age=0, s-maxage=3, must-revalidate",
  /** v2 pointer response for registered first-party clients. */
  pointerFirstParty: "public, max-age=60, s-maxage=60, must-revalidate",
  /** v2 pointer response for API-key callers, once that lane exists. */
  pointerApiKey: "private, no-cache, must-revalidate",
} as const;

export const CACHE_TTL_SECONDS = {
  /** Verified upstream content bytes. */
  verifiedContent: 60 * 60 * 24,
  /** Desmos script documents. */
  desmos: 300,
  /** Published chapter bundles. */
  chapterBundle: 60 * 60 * 24,
  /** Stored chat messages. */
  chat: 30 * 24 * 60 * 60,
  /** Reserved request nonces, matching the signature window plus slack. */
  requestNonce: 600,
} as const;

export const REQUEST_LOCK_TTL_MS = {
  /** In-flight AI chat request lock. */
  aiChat: 180_000,
} as const;

export const REQUEST_SIGNATURE_LIMITS = {
  /** Accepted clock skew for a signed server-client request. */
  timestampWindowSeconds: 300,
  /** How long a request nonce stays reserved. */
  maxNonceAgeSeconds: 600,
} as const;

export const UPSTREAM_LIMIT_BYTES = {
  /** Catalog note bodies. */
  note: 2 * 1024 * 1024,
  /** Catalog bundle bodies. */
  bundle: 10 * 1024 * 1024,
  /** Catalog media bodies. */
  media: 50 * 1024 * 1024,
  /** Public reader text and MDX sources. */
  publicText: 2 * 1024 * 1024,
  /** Public reader rendered HTML. */
  publicHtml: 8 * 1024 * 1024,
  /** Public reader media. */
  publicMedia: 32 * 1024 * 1024,
  /** Desmos script payloads. */
  desmosScript: 5 * 1024 * 1024,
  /** Published chapter manifest. */
  chapterManifest: 5 * 1024 * 1024,
  /** Published chapter bundle. */
  chapterBundle: 10 * 1024 * 1024,
  /** AI provider completion responses. */
  aiProviderResponse: 1024 * 1024,
} as const;

export const UPSTREAM_TIMEOUT_MS = {
  /** Catalog content fetch. */
  content: 15_000,
  /** Public reader text and MDX source fetch. */
  publicText: 15_000,
  /** Public index fetch. */
  publicIndex: 20_000,
  /** Public reader media fetch. */
  publicMedia: 20_000,
  /** Desmos script fetch. */
  desmos: 10_000,
  /** Turnstile and Supabase Auth calls. */
  accountSecurity: 10_000,
  /** AI provider completion call. */
  aiProvider: 45_000,
  /** Rate-limiter evaluation, per limiter. */
  rateLimiter: 1_000,
} as const;

export const PUBLICATION_LIMITS = {
  /** Maximum nesting depth accepted in a published bundle document. */
  chapterJsonDepth: 128,
  /** Maximum length of a published chapter identifier. */
  chapterIdLength: 128,
  /** Maximum length of the configured manifest path, matching the registry constraint. */
  manifestPathLength: 255,
} as const;

export const MDX_LIMITS = {
  /** Entries retained in the compiled MDX cache. */
  compiledCacheEntries: 64,
  /** Bytes retained in the compiled MDX cache. */
  compiledCacheBytes: 8 * 1024 * 1024,
  /** Maximum rendered HTML size. */
  renderedHtmlBytes: 8 * 1024 * 1024,
} as const;

export const AI_CHAT_LIMITS = {
  /** Conversation turns accepted from the client. */
  historyCount: 6,
  /** Characters accepted per history turn. */
  historyContentLength: 12_000,
  /** Context documents accepted from the client. */
  contextCount: 8,
  /** Characters accepted per context document. */
  contextTextLength: 12_000,
} as const;

export const CHAT_LIMITS = {
  /** Characters per chat message. */
  maxLength: 500,
  /** Messages returned per page. */
  pageSize: 50,
  /** Messages retained per room. */
  maxStored: 500,
  /** Minimum delay between messages from one account. */
  cooldownMs: 3_000,
} as const;

export const ADMIN_LIMITS = {
  /** Active and revoked keys retained per registered client. */
  maxKeysPerClient: 10,
  /** Default telemetry query window. */
  defaultQueryWindowMs: 24 * 60 * 60 * 1_000,
  /** Maximum telemetry query window. */
  maxQueryWindowMs: 90 * 24 * 60 * 60 * 1_000,
} as const;

export const AUTH_RATE_POLICIES = {
  "email-signup": { limit: 5, window: "1 h" },
  "password-login": { limit: 10, window: "5 m" },
  "signup-code-resend": { limit: 3, window: "1 h" },
  "signup-code-verify": { limit: 10, window: "5 m" },
  "password-reset": { limit: 5, window: "1 h" },
  "email-change": { limit: 3, window: "1 h" },
} as const;

export const CHAT_RATE_POLICIES = [
  { limit: 20, window: "1 m" },
  { limit: 300, window: "1 d" },
] as const;

export const AI_CHAT_RATE_POLICIES = {
  account: [{ limit: 12, window: "15 m" }, { limit: 60, window: "1 d" }],
  "anonymous-ip": [{ limit: 6, window: "15 m" }, { limit: 20, window: "1 d" }],
  "anonymous-browser": [{ limit: 10, window: "15 m" }, { limit: 35, window: "1 d" }],
} as const;

/** Per-IP limits applied to every registered-client request. */
export const IP_RATE_LIMIT = {
  requests: 300,
  windowSeconds: 60,
  burst: 60,
} as const;

/** Per-user limits applied to authenticated routes. */
export const USER_RATE_LIMIT = {
  requests: 120,
  windowSeconds: 60,
  burst: 30,
} as const;
