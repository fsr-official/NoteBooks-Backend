import { Redis } from "@upstash/redis";
import { ApiFailure } from "./errors";
import { CACHE_TTL_SECONDS } from "@/lib/limits";

const CACHE_PREFIX = "notebooks:backend:api:v1:verified-content:";
let redisClient: Redis | null = null;

export function getRedisClient(): Redis {
  const urlValue = process.env.KV_REST_API_URL?.trim();
  const token = process.env.KV_REST_API_TOKEN?.trim();
  if (!urlValue || !token) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The content index is unavailable.");
  }

  let url: URL;
  try {
    url = new URL(urlValue);
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The content index is unavailable.");
  }
  const localHost = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (
    (url.protocol !== "https:" && !(localHost && url.protocol === "http:"))
    || (!localHost && !url.hostname.endsWith(".upstash.io"))
  ) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The content index is unavailable.");
  }

  redisClient ??= new Redis({ url: url.toString(), token });
  return redisClient;
}

export async function reserveRequestNonce(
  clientId: string,
  keyId: string,
  nonce: string,
): Promise<boolean> {
  const key = `notebooks:backend:api:v1:auth:nonce:${clientId}:${keyId}:${nonce}`;
  try {
    return await getRedisClient().set(key, "1", { nx: true, ex: CACHE_TTL_SECONDS.requestNonce }) === "OK";
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Request authentication is unavailable.");
  }
}

export async function isSigningKeyRevoked(clientId: string, keyId: string): Promise<boolean> {
  const key = `notebooks:backend:api:v1:auth:revoked-key:${clientId}:${keyId}`;
  try {
    return (await getRedisClient().get<unknown>(key)) !== null;
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Request authentication is unavailable.");
  }
}

export async function addSigningKeyToRevocationDenylist(
  clientId: string,
  keyId: string,
): Promise<void> {
  const key = `notebooks:backend:api:v1:auth:revoked-key:${clientId}:${keyId}`;
  try {
    await getRedisClient().set(key, "1");
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Request authentication is unavailable.");
  }
}

export async function readJson(key: string): Promise<unknown | null> {
  try {
    const value = await getRedisClient().get<unknown>(key);
    if (value === null) return null;
    if (typeof value !== "string") return value;
    if (value.length > 32 * 1024 * 1024) {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The content index is too large.");
    }
    try {
      return JSON.parse(value) as unknown;
    } catch {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The content index is malformed.");
    }
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The content index is unavailable.");
  }
}

export async function readCachedBytes(sha256: string): Promise<Uint8Array | null> {
  try {
    const value = await getRedisClient().get<unknown>(`${CACHE_PREFIX}${sha256}`);
    if (typeof value !== "string" || value.length > 70 * 1024 * 1024) return null;
    return new Uint8Array(Buffer.from(value, "base64"));
  } catch {
    return null;
  }
}

export async function cacheVerifiedBytes(sha256: string, bytes: Uint8Array): Promise<void> {
  try {
    await getRedisClient().set(`${CACHE_PREFIX}${sha256}`, Buffer.from(bytes).toString("base64"), {
      ex: CACHE_TTL_SECONDS.verifiedContent,
    });
  } catch {
    // A verified upstream response remains usable when the cache is unavailable.
  }
}

export async function checkRedisReady(): Promise<void> {
  try {
    await getRedisClient().ping();
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The content index is unavailable.");
  }
}
