import "server-only";

import { createHash } from "node:crypto";
import { ApiFailure } from "@/lib/api-v1/errors";
import { getSupabaseServiceClient } from "./supabase-clients";
import { CLIENT_SCOPES } from "./types";
import type { ApiClientRecord, ClientScope } from "./types";

const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
const FINGERPRINT_PATTERN = /^sha256:[a-f0-9]{64}$/;

type SigningKey = {
  clientId: string;
  keyId: string;
  publicKey: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isClientScope(value: unknown): value is ClientScope {
  return typeof value === "string" && CLIENT_SCOPES.some((scope) => scope === value);
}

function parseClient(value: unknown): ApiClientRecord {
  if (!isRecord(value)) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The client registry is unavailable.");
  }
  const { id, name, type, scopes, enabled } = value;
  const requests = value.rate_limit_requests;
  const windowSeconds = value.rate_limit_window_seconds;
  const burst = value.rate_limit_burst;
  if (
    typeof id !== "string"
    || !CLIENT_ID_PATTERN.test(id)
    || typeof name !== "string"
    || name.length < 1
    || name.length > 128
    || (type !== "first-party-public" && type !== "first-party-server")
    || !Array.isArray(scopes)
    || !scopes.every(isClientScope)
    || new Set(scopes).size !== scopes.length
    || (type === "first-party-public" && scopes.includes("admin:*"))
    || typeof enabled !== "boolean"
    || typeof requests !== "number"
    || !Number.isInteger(requests)
    || requests < 1
    || requests > 100_000
    || typeof windowSeconds !== "number"
    || !Number.isInteger(windowSeconds)
    || windowSeconds < 1
    || windowSeconds > 86_400
    || typeof burst !== "number"
    || !Number.isInteger(burst)
    || burst < 1
    || burst > 10_000
  ) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The client registry is unavailable.");
  }

  return {
    id,
    name,
    type,
    scopes: [...scopes],
    rateLimit: { requests, windowSeconds, burst },
    enabled,
  };
}

export async function getRegisteredClient(id: string): Promise<ApiClientRecord | null> {
  if (!CLIENT_ID_PATTERN.test(id)) return null;
  const { data, error } = await getSupabaseServiceClient()
    .from("api_clients")
    .select("id,name,type,scopes,rate_limit_requests,rate_limit_window_seconds,rate_limit_burst,enabled")
    .eq("id", id)
    .maybeSingle();
  if (error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The client registry is unavailable.");
  }
  return data === null ? null : parseClient(data);
}

export async function getActiveSigningKey(
  clientId: string,
  keyId: string,
): Promise<SigningKey | null> {
  if (!CLIENT_ID_PATTERN.test(clientId) || !KEY_ID_PATTERN.test(keyId)) return null;
  const { data, error } = await getSupabaseServiceClient()
    .from("api_client_keys")
    .select("client_id,key_id,public_key,public_key_fingerprint,status")
    .eq("client_id", clientId)
    .eq("key_id", keyId)
    .eq("status", "active")
    .maybeSingle();
  if (error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Request authentication is unavailable.");
  }
  if (data === null) return null;
  if (
    !isRecord(data)
    || data.client_id !== clientId
    || data.key_id !== keyId
    || data.status !== "active"
    || typeof data.public_key !== "string"
    || !PUBLIC_KEY_PATTERN.test(data.public_key)
    || typeof data.public_key_fingerprint !== "string"
    || !FINGERPRINT_PATTERN.test(data.public_key_fingerprint)
  ) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Request authentication is unavailable.");
  }

  const publicKeyBytes = Buffer.from(data.public_key, "base64");
  if (
    publicKeyBytes.byteLength !== 32
    || publicKeyBytes.toString("base64") !== data.public_key
    || `sha256:${createHash("sha256").update(publicKeyBytes).digest("hex")}` !== data.public_key_fingerprint
  ) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Request authentication is unavailable.");
  }

  return { clientId, keyId, publicKey: data.public_key };
}
