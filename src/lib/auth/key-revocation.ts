import "server-only";

import { ApiFailure } from "@/lib/api-v1/errors";
import { addSigningKeyToRevocationDenylist } from "@/lib/api-v1/redis";
import { writeAuditEvent } from "./audit";
import { getSupabaseServiceClient } from "./supabase-clients";

const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;

export type KeyRevocationReceipt = {
  clientId: string;
  keyId: string;
  status: "revoked";
  revokedAt: string;
  denylistApplied: true;
};

function unavailable(): ApiFailure {
  return new ApiFailure(503, "SERVICE_UNAVAILABLE", "Signing-key revocation is unavailable.");
}

function invalidInput(): ApiFailure {
  return new ApiFailure(400, "BAD_REQUEST", "The signing-key revocation request is invalid.");
}

export async function revokeSigningKey(
  clientId: string,
  keyId: string,
  actorId: string,
): Promise<KeyRevocationReceipt> {
  if (
    typeof actorId !== "string"
    || !CLIENT_ID_PATTERN.test(clientId)
    || !KEY_ID_PATTERN.test(keyId)
    || !actorId.trim()
    || actorId.length > 128
  ) {
    throw invalidInput();
  }

  const supabase = getSupabaseServiceClient();
  let keyRecord;
  try {
    keyRecord = await supabase
      .from("api_client_keys")
      .select("client_id,key_id,status,revoked_at")
      .eq("client_id", clientId)
      .eq("key_id", keyId)
      .maybeSingle();
  } catch {
    throw unavailable();
  }
  if (keyRecord.error) throw unavailable();
  if (keyRecord.data === null) {
    throw new ApiFailure(404, "NOT_FOUND", "The signing key was not found.");
  }
  if (
    typeof keyRecord.data !== "object"
    || keyRecord.data === null
    || !("client_id" in keyRecord.data)
    || !("key_id" in keyRecord.data)
    || !("status" in keyRecord.data)
    || !("revoked_at" in keyRecord.data)
    || keyRecord.data.client_id !== clientId
    || keyRecord.data.key_id !== keyId
    || (
      keyRecord.data.status !== "active"
      && keyRecord.data.status !== "revoked"
      && keyRecord.data.status !== "superseded"
    )
    || (
      keyRecord.data.status !== "active"
      && (typeof keyRecord.data.revoked_at !== "string"
        || !Number.isFinite(Date.parse(keyRecord.data.revoked_at)))
    )
  ) {
    throw unavailable();
  }

  try {
    await addSigningKeyToRevocationDenylist(clientId, keyId);
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw unavailable();
  }

  let revokedAt = new Date().toISOString();
  if (keyRecord.data.status !== "active") {
    const storedRevokedAt = keyRecord.data.revoked_at;
    if (typeof storedRevokedAt !== "string") throw unavailable();
    revokedAt = storedRevokedAt;
  }
  if (keyRecord.data.status === "active" || keyRecord.data.status === "superseded") {
    const previousStatus = keyRecord.data.status;
    let updateResult;
    try {
      updateResult = await supabase
        .from("api_client_keys")
        .update({ status: "revoked", revoked_at: revokedAt })
        .eq("client_id", clientId)
        .eq("key_id", keyId)
        .eq("status", previousStatus)
        .select("client_id,key_id,status,revoked_at")
        .maybeSingle();
    } catch {
      throw unavailable();
    }
    if (updateResult.error) throw unavailable();
    const updatedKey = updateResult.data;
    if (
      typeof updatedKey !== "object"
      || updatedKey === null
      || !("client_id" in updatedKey)
      || !("key_id" in updatedKey)
      || !("status" in updatedKey)
      || !("revoked_at" in updatedKey)
      || updatedKey.client_id !== clientId
      || updatedKey.key_id !== keyId
      || updatedKey.status !== "revoked"
      || typeof updatedKey.revoked_at !== "string"
      || !Number.isFinite(Date.parse(updatedKey.revoked_at))
    ) {
      throw unavailable();
    }
    revokedAt = updatedKey.revoked_at;
  }

  await writeAuditEvent({
    eventType: "key.revoked",
    actorId,
    clientId,
    targetId: keyId,
    outcome: "success",
  });

  return {
    clientId,
    keyId,
    status: "revoked",
    revokedAt,
    denylistApplied: true,
  };
}
