import "server-only";

import { ApiFailure, readRawBody, withApiErrors } from "@/lib/api-v1/errors";
import {
  CALLBACK_REPOSITORY_PATTERN,
  CALLBACK_SIGNATURE_HEADER,
  computeDeliveryKey,
  parseCallbackEnvelope,
  readCallbackMaxBodyBytes,
  verifyCallbackSignature,
  type CallbackOutcome,
} from "./contracts";
import {
  applyRepositoryUpdate,
  getRepositoryByFullName,
  getRepositorySecretCandidates,
} from "./publication-store";
import { readCallbackSecretKeyVersion, readCallbackSecretMasterKey } from "./secret-crypto";

/**
 * The signed callback lane: `POST /api/v1/repo-update`.
 *
 * The lane sits outside the `X-Client-ID` scheme and outside Redis: a delivery is
 * authenticated by an HMAC over the exact raw body, keyed by the per-repository callback
 * secret. Nothing in this module reads, writes, or depends on Redis, and nothing logs a
 * secret, a signature, or a raw body.
 *
 * The processing order is fixed (D3, D6, D7):
 *
 *  1. enforce the configured body limit before the body is parsed;
 *  2. resolve the configured repository, then load that repository's current and previous
 *     secrets, without trusting anything the body says;
 *  3. verify the signature over the exact raw body in constant time;
 *  4. validate the envelope strictly, including unknown fields and the registered branch;
 *  5. apply the delivery through the single atomic write path.
 */

const SIGNATURE_REJECTED = "The callback signature could not be verified.";

function readBodyLimit(): number {
  try {
    return readCallbackMaxBodyBytes();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The callback endpoint is not configured.");
  }
}

/**
 * Read the master key and its version.
 *
 * Both are deployment configuration and both are read before the repository is resolved, so a
 * misconfigured deployment fails the same way for every delivery and never reveals whether a
 * repository is registered.
 */
function readSecretConfiguration(): { masterKey: Buffer; keyVersion: number } {
  let masterKey: Buffer;
  let keyVersion: number;
  try {
    masterKey = readCallbackSecretMasterKey();
    keyVersion = readCallbackSecretKeyVersion();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The callback endpoint is not configured.");
  }
  return { masterKey, keyVersion };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decode the body as a JSON object. */
function decodeCallbackPayload(rawBody: Uint8Array): Record<string, unknown> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(rawBody);
  } catch {
    throw new ApiFailure(400, "BAD_REQUEST", "The callback body is malformed.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiFailure(400, "BAD_REQUEST", "The callback body is malformed.");
  }

  if (!isRecord(parsed)) {
    throw new ApiFailure(400, "BAD_REQUEST", "The callback body is malformed.");
  }
  return parsed;
}

/**
 * Read the repository name the delivery claims.
 *
 * The name is only a lookup key at this point: it selects which secret the delivery is
 * verified against, and nothing the body says is trusted until the signature has been
 * verified.
 */
function readClaimedRepository(payload: Record<string, unknown>): string {
  const value = payload.repository;
  if (typeof value !== "string" || !CALLBACK_REPOSITORY_PATTERN.test(value)) {
    throw new ApiFailure(400, "BAD_REQUEST", "The callback body is malformed.");
  }
  return value;
}

/**
 * Verify the signature against every candidate secret.
 *
 * Every candidate is compared, so the answer does not depend on which secret matched, and the
 * comparison itself is constant time.
 */
function verifyAgainstCandidates(
  headerValue: string | null,
  secrets: string[],
  rawBody: Uint8Array,
): boolean {
  let verified = false;
  for (const secret of secrets) {
    if (verifyCallbackSignature(headerValue, secret, rawBody)) verified = true;
  }
  return verified;
}

function outcomeResponse(outcome: CallbackOutcome): Response {
  return Response.json(
    { outcome },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

/**
 * Handle one callback delivery.
 *
 * The response is always a stable outcome: an accepted delivery answers `200` with the
 * outcome code the database decided, and a rejected delivery answers with the shared error
 * envelope and a status from the frozen contract.
 */
export async function handleRepoUpdate(request: Request): Promise<Response> {
  return withApiErrors(async () => {
    const maximumBytes = readBodyLimit();
    const { masterKey, keyVersion } = readSecretConfiguration();

    const rawBody = await readRawBody(request, maximumBytes);
    const payload = decodeCallbackPayload(rawBody);
    const claimedRepository = readClaimedRepository(payload);

    const repository = await getRepositoryByFullName(claimedRepository);
    if (!repository) {
      // An unknown repository is answered exactly like a bad signature, so the endpoint never
      // discloses which repositories are registered.
      throw new ApiFailure(401, "UNAUTHORIZED", SIGNATURE_REJECTED);
    }

    const candidates = await getRepositorySecretCandidates(repository.id, masterKey, keyVersion);
    if (candidates.secrets.length === 0) {
      if (candidates.otherKeyVersionCount > 0) {
        // The stored secrets belong to another master key version: the deployment and the
        // registry disagree, which is a configuration failure rather than a failed
        // authentication.
        throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The callback secrets are unavailable.");
      }
      throw new ApiFailure(401, "UNAUTHORIZED", SIGNATURE_REJECTED);
    }

    const signature = request.headers.get(CALLBACK_SIGNATURE_HEADER);
    if (!verifyAgainstCandidates(signature, candidates.secrets, rawBody)) {
      throw new ApiFailure(401, "UNAUTHORIZED", SIGNATURE_REJECTED);
    }

    const envelope = parseCallbackEnvelope(payload);
    if (!envelope) {
      throw new ApiFailure(400, "BAD_REQUEST", "The callback envelope is not valid.");
    }
    if (envelope.repository !== repository.repository) {
      throw new ApiFailure(400, "BAD_REQUEST", "The callback envelope is not valid.");
    }
    if (envelope.branch !== repository.defaultBranch) {
      throw new ApiFailure(400, "BAD_REQUEST", "The callback branch is not the registered default branch.");
    }

    const outcome = await applyRepositoryUpdate({
      repositoryId: repository.id,
      branch: envelope.branch,
      commitSha: envelope.commitSha,
      runId: envelope.runId,
      runAttempt: envelope.runAttempt,
      source: envelope.source,
      deliveryKey: computeDeliveryKey(rawBody),
    });

    return outcomeResponse(outcome);
  });
}
