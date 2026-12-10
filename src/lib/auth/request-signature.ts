import "server-only";

import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { ApiFailure } from "@/lib/api-v1/errors";
import { isSigningKeyRevoked, reserveRequestNonce } from "@/lib/api-v1/redis";
import { getActiveSigningKey } from "./registry";
import { BODY_LIMIT_BYTES, REQUEST_SIGNATURE_LIMITS } from "@/lib/limits";
import { KEY_ID_PATTERN } from "@/lib/patterns";

const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/;
const TIMESTAMP_PATTERN = /^(0|[1-9][0-9]{0,11})$/;
const TIMESTAMP_WINDOW_SECONDS = REQUEST_SIGNATURE_LIMITS.timestampWindowSeconds;
const MAX_NONCE_AGE_SECONDS = REQUEST_SIGNATURE_LIMITS.maxNonceAgeSeconds;
const MAX_SIGNED_BODY_BYTES = BODY_LIMIT_BYTES.signedRequest;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function authenticationFailure(): ApiFailure {
  return new ApiFailure(401, "UNAUTHORIZED", "The client request could not be authenticated.");
}

function canonicalRequestTarget(request: Request): string {
  try {
    const url = new URL(request.url);
    return `${url.pathname}${url.search}`;
  } catch {
    throw new ApiFailure(400, "BAD_REQUEST", "The request target is invalid.");
  }
}

async function hashRequestBody(request: Request): Promise<string> {
  const reader = request.clone().body?.getReader();
  const hash = createHash("sha256");
  if (!reader) return hash.digest("hex");

  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_SIGNED_BODY_BYTES) {
        await reader.cancel();
        throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The request body is too large.");
      }
      hash.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  return hash.digest("hex");
}

export async function verifyServerRequestSignature(
  request: Request,
  clientId: string,
): Promise<void> {
  const keyId = request.headers.get("x-request-key-id");
  const timestampText = request.headers.get("x-request-timestamp");
  const nonce = request.headers.get("x-request-nonce");
  const encodedSignature = request.headers.get("x-request-signature");
  if (
    !keyId
    || !KEY_ID_PATTERN.test(keyId)
    || !timestampText
    || !TIMESTAMP_PATTERN.test(timestampText)
    || !nonce
    || !NONCE_PATTERN.test(nonce)
    || !encodedSignature
    || !SIGNATURE_PATTERN.test(encodedSignature)
  ) {
    throw authenticationFailure();
  }

  const timestamp = Number(timestampText);
  const nowSeconds = Math.floor(Date.now() / 1_000);
  if (
    !Number.isSafeInteger(timestamp)
    || Math.abs(nowSeconds - timestamp) > TIMESTAMP_WINDOW_SECONDS
  ) {
    throw authenticationFailure();
  }

  const key = await getActiveSigningKey(clientId, keyId);
  if (!key || await isSigningKeyRevoked(clientId, keyId)) {
    throw authenticationFailure();
  }

  const signature = Buffer.from(encodedSignature, "base64url");
  if (signature.byteLength !== 64 || signature.toString("base64url") !== encodedSignature) {
    throw authenticationFailure();
  }
  const publicKeyBytes = Buffer.from(key.publicKey, "base64");
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, publicKeyBytes]),
      format: "der",
      type: "spki",
    });
  } catch {
    throw authenticationFailure();
  }

  const bodyHash = await hashRequestBody(request);
  const signingInput = [
    request.method.toUpperCase(),
    canonicalRequestTarget(request),
    timestampText,
    nonce,
    bodyHash,
  ].join("\n");
  let validSignature = false;
  try {
    validSignature = verifySignature(
      null,
      Buffer.from(signingInput, "utf8"),
      publicKey,
      signature,
    );
  } catch {
    throw authenticationFailure();
  }
  if (!validSignature) throw authenticationFailure();

  const reserved = await reserveRequestNonce(clientId, keyId, nonce);
  if (!reserved) throw authenticationFailure();
}

export const SIGNED_REQUEST_NONCE_TTL_SECONDS = MAX_NONCE_AGE_SECONDS;
