import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Frozen v2 publication contracts: the signed callback envelope, the manifest pointer
 * response, and the shared rules both lanes rely on.
 *
 * These definitions are the frozen decisions D2, D3, D6, and D7 recorded in
 * `/home/user/Documents/whats.md`. Changing anything here changes the published contract, so
 * the matching test and the working record must change with it.
 *
 * This module is pure: it performs no I/O, reads no environment, and touches no database.
 */

/** Schema version carried by the callback envelope and the pointer response. */
export const CALLBACK_SCHEMA_VERSION = 1;
export const POINTER_SCHEMA_VERSION = 1;

/** The only callback kind in v2. */
export const CALLBACK_KIND_CONTENT = "content";

/** Accepted callback sources. */
export const CALLBACK_SOURCES = ["push", "workflow_dispatch"] as const;
export type CallbackSource = (typeof CALLBACK_SOURCES)[number];

/** Signature header and format for the callback lane. */
export const CALLBACK_SIGNATURE_HEADER = "X-NoteBooks-Signature";
export const CALLBACK_SIGNATURE_PREFIX = "sha256=";

/**
 * Environment variable holding the maximum accepted callback body size. The value is
 * deployment configuration, not a constant: it is required and is never defaulted.
 */
export const CALLBACK_MAX_BODY_BYTES_ENV = "WEBHOOK_MAX_BODY_BYTES";

/**
 * Environment variable holding the master key that encrypts the per-repository callback
 * secrets at rest (D6). The master key never enters the database and is never defaulted.
 */
export const CALLBACK_SECRET_MASTER_KEY_ENV = "WEBHOOK_SECRET_MASTER_KEY";

/**
 * Environment variable holding the version of the master key that encrypted the stored
 * callback secrets. It is required so a stored secret can never be decrypted with a key
 * version that was not recorded when it was written.
 */
export const CALLBACK_SECRET_KEY_VERSION_ENV = "WEBHOOK_SECRET_KEY_VERSION";

/**
 * Environment variable holding the retention period for recorded callback deliveries, in
 * seconds. It is required and never defaulted: the period is a deployment decision.
 */
export const CALLBACK_DELIVERY_RETENTION_SECONDS_ENV = "WEBHOOK_DELIVERY_RETENTION_SECONDS";

/** Stable outcome codes returned by the callback lane. */
export const CALLBACK_OUTCOMES = {
  /** The pointer moved forward. */
  updated: "updated",
  /** The same raw body was already processed. */
  duplicate: "duplicate",
  /** The delivery was older than the stored pointer. */
  stale: "stale",
  /** The delivery was valid but did not change the pointer. */
  ignored: "ignored",
} as const;
export type CallbackOutcome = (typeof CALLBACK_OUTCOMES)[keyof typeof CALLBACK_OUTCOMES];

/** Error code returned when a registered subject has no published pointer yet. */
export const POINTER_NOT_READY_CODE = "REPOSITORY_NOT_READY";

export const CALLBACK_REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const CALLBACK_BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,255}$/;
export const CALLBACK_COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;
export const CALLBACK_RUN_ID_PATTERN = /^(?:0|[1-9][0-9]{0,31})$/;

/** Pointer path segment. The approved subject mapping is still undecided, so this only fixes
 * the safe character set and length, not which subjects exist. */
export const POINTER_PATH_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The strict callback envelope. Unknown fields are rejected. */
export type CallbackEnvelope = {
  schemaVersion: typeof CALLBACK_SCHEMA_VERSION;
  kind: typeof CALLBACK_KIND_CONTENT;
  repository: string;
  branch: string;
  commitSha: string;
  source: CallbackSource;
  runId: string;
  runAttempt: number;
};

/** The manifest pointer response. The Backend never returns the manifest body. */
export type PointerResponse = {
  schemaVersion: typeof POINTER_SCHEMA_VERSION;
  path: string;
  repository: string;
  revision: string;
  manifestUrl: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse and strictly validate a decoded callback body.
 *
 * Returns `null` for anything that does not match the frozen envelope exactly, including
 * unknown fields, so the caller can answer `400` without inspecting the reason.
 */
export function parseCallbackEnvelope(value: unknown): CallbackEnvelope | null {
  if (!isRecord(value)) return null;

  const allowed = new Set([
    "schemaVersion",
    "kind",
    "repository",
    "branch",
    "commitSha",
    "source",
    "runId",
    "runAttempt",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return null;
  }

  if (value.schemaVersion !== CALLBACK_SCHEMA_VERSION) return null;
  if (value.kind !== CALLBACK_KIND_CONTENT) return null;
  if (typeof value.repository !== "string" || !CALLBACK_REPOSITORY_PATTERN.test(value.repository)) {
    return null;
  }
  if (typeof value.branch !== "string" || !CALLBACK_BRANCH_PATTERN.test(value.branch)) return null;
  if (value.branch.includes("..") || value.branch.startsWith("/") || value.branch.endsWith("/")) {
    return null;
  }
  if (typeof value.commitSha !== "string" || !CALLBACK_COMMIT_SHA_PATTERN.test(value.commitSha)) {
    return null;
  }
  if (typeof value.source !== "string" || !(CALLBACK_SOURCES as readonly string[]).includes(value.source)) {
    return null;
  }
  if (typeof value.runId !== "string" || !CALLBACK_RUN_ID_PATTERN.test(value.runId)) return null;
  if (typeof value.runAttempt !== "number" || !Number.isSafeInteger(value.runAttempt)) return null;
  if (value.runAttempt < 1) return null;

  return {
    schemaVersion: CALLBACK_SCHEMA_VERSION,
    kind: CALLBACK_KIND_CONTENT,
    repository: value.repository,
    branch: value.branch,
    commitSha: value.commitSha,
    source: value.source as CallbackSource,
    runId: value.runId,
    runAttempt: value.runAttempt,
  };
}

/** Build the pointer response for a published revision. */
export function buildPointerResponse(input: {
  path: string;
  repository: string;
  revision: string;
  manifestPath: string;
}): PointerResponse {
  const manifestUrl = `https://raw.githubusercontent.com/${input.repository}/${input.revision}/${input.manifestPath}`;
  return {
    schemaVersion: POINTER_SCHEMA_VERSION,
    path: input.path,
    repository: input.repository,
    revision: input.revision,
    manifestUrl,
  };
}

/**
 * Compute the delivery idempotency key for a raw body (D3).
 *
 * The key is the SHA-256 of the exact raw callback body, so a retry of the same delivery is
 * recognised as the same delivery even when it carries no delivery identifier.
 */
export function computeDeliveryKey(rawBody: Uint8Array): string {
  return createHash("sha256").update(rawBody).digest("hex");
}

/** Compute the callback signature for a raw body. */
export function computeCallbackSignature(secret: string, rawBody: Uint8Array): string {
  const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
  return `${CALLBACK_SIGNATURE_PREFIX}${digest}`;
}

/**
 * Verify a callback signature header against a secret in constant time.
 *
 * The signature is computed over the exact raw body, so the caller must not parse and
 * re-serialize the payload before verifying it.
 */
export function verifyCallbackSignature(
  headerValue: string | null,
  secret: string,
  rawBody: Uint8Array,
): boolean {
  if (typeof headerValue !== "string") return false;
  if (!headerValue.startsWith(CALLBACK_SIGNATURE_PREFIX)) return false;

  const provided = headerValue.slice(CALLBACK_SIGNATURE_PREFIX.length);
  if (!/^[a-f0-9]{64}$/.test(provided)) return false;

  const expected = computeCallbackSignature(secret, rawBody).slice(CALLBACK_SIGNATURE_PREFIX.length);
  const providedBytes = Buffer.from(provided, "hex");
  const expectedBytes = Buffer.from(expected, "hex");
  if (providedBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(providedBytes, expectedBytes);
}

/**
 * Read the configured maximum callback body size.
 *
 * There is no default: a missing or invalid value is a configuration failure, not a licence to
 * accept an unbounded body.
 */
export function readCallbackMaxBodyBytes(
  environment: Record<string, string | undefined> = process.env,
): number {
  const raw = environment[CALLBACK_MAX_BODY_BYTES_ENV];
  if (typeof raw !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(raw.trim())) {
    throw new Error(`${CALLBACK_MAX_BODY_BYTES_ENV} must be a positive integer.`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${CALLBACK_MAX_BODY_BYTES_ENV} must be a positive integer.`);
  }
  return value;
}
