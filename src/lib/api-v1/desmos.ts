import "server-only";

import { ApiFailure } from "./errors";
import { sha256 } from "./content";
import { getRedisClient } from "./redis";
import {
  CACHE_TTL_SECONDS as CACHE_TTL_SECONDS_VALUES,
  UPSTREAM_LIMIT_BYTES,
  UPSTREAM_TIMEOUT_MS,
} from "@/lib/limits";
import type { DesmosKind, DesmosScriptDocument } from "./types";

const DESMOS_API_VERSION = "1.11.4";
const MAX_SCRIPT_BYTES = UPSTREAM_LIMIT_BYTES.desmosScript;
const CACHE_TTL_SECONDS = CACHE_TTL_SECONDS_VALUES.desmos;
const JAVASCRIPT_CONTENT_TYPES = new Set([
  "application/javascript",
  "text/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "text/ecmascript",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCachedDocument(value: unknown, kind: DesmosKind): DesmosScriptDocument {
  if (!isRecord(value)
    || Object.keys(value).length !== 4
    || value.kind !== kind
    || value.apiVersion !== DESMOS_API_VERSION
    || typeof value.script !== "string"
    || value.script.length === 0
    || new TextEncoder().encode(value.script).byteLength > MAX_SCRIPT_BYTES
    || typeof value.scriptSha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(value.scriptSha256)
    || sha256(new TextEncoder().encode(value.script)) !== value.scriptSha256) {
    throw new Error("Invalid cached Desmos script");
  }
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_SCRIPT_BYTES) {
    throw new Error("Cached Desmos script envelope is too large");
  }
  return value as unknown as DesmosScriptDocument;
}

function scriptUrl(kind: DesmosKind, apiKey: string): string {
  const file = kind === "2d" ? "calculator.js" : "calculator3d.js";
  const url = new URL(`/api/v${DESMOS_API_VERSION}/${file}`, "https://www.desmos.com");
  url.searchParams.set("apiKey", apiKey);
  return url.toString();
}

async function readBoundedScript(response: Response, apiKey: string): Promise<{
  script: string;
  bytes: Uint8Array;
}> {
  const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (!contentType || !JAVASCRIPT_CONTENT_TYPES.has(contentType)) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Desmos returned an invalid script response.");
  }
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader !== null && /^\d+$/.test(lengthHeader) && Number(lengthHeader) > MAX_SCRIPT_BYTES) {
    throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The Desmos script exceeds the supported size.");
  }
  if (!response.body) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Desmos returned an empty script response.");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_SCRIPT_BYTES) {
        await reader.cancel();
        throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The Desmos script exceeds the supported size.");
      }
      chunks.push(value);
    }
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // The upstream stream is already unavailable.
    }
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Desmos returned an invalid script response.");
  } finally {
    reader.releaseLock();
  }

  if (length === 0) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Desmos returned an empty script response.");
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let script: string;
  try {
    script = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Desmos returned a non-UTF-8 script response.");
  }
  if (!Buffer.from(new TextEncoder().encode(script)).equals(Buffer.from(bytes))) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Desmos returned an invalid UTF-8 script response.");
  }
  if (script.includes(apiKey)) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Desmos returned a script containing credential material.");
  }
  return { script, bytes };
}

async function readCached(kind: DesmosKind): Promise<DesmosScriptDocument | null> {
  try {
    const value = await getRedisClient().get<unknown>(cacheKey(kind));
    if (typeof value !== "string" || value.length > MAX_SCRIPT_BYTES * 2) return null;
    return parseCachedDocument(JSON.parse(value) as unknown, kind);
  } catch {
    return null;
  }
}

async function cacheDocument(document: DesmosScriptDocument): Promise<void> {
  try {
    await getRedisClient().set(cacheKey(document.kind), JSON.stringify(document), {
      ex: CACHE_TTL_SECONDS,
    });
  } catch {
    // The verified upstream script remains usable if caching is unavailable.
  }
}

function cacheKey(kind: DesmosKind): string {
  return `notebooks:backend:api:v1:desmos:${DESMOS_API_VERSION}:${kind}`;
}

export async function getDesmosScriptDocument(kind: string): Promise<DesmosScriptDocument> {
  if (kind !== "2d" && kind !== "3d") {
    throw new ApiFailure(400, "BAD_REQUEST", "The Desmos calculator kind is invalid.");
  }
  const apiKey = process.env.DESMOS_API_KEY?.trim();
  if (!apiKey) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The Desmos API is not configured.");
  }

  const typedKind = kind as DesmosKind;
  const cached = await readCached(typedKind);
  if (cached) return cached;

  let response: Response;
  try {
    response = await fetch(scriptUrl(typedKind, apiKey), {
      headers: {
        Accept: "application/javascript, text/javascript",
        "User-Agent": "NoteBooks-Backend-v1",
      },
      redirect: "error",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS.desmos),
    });
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The Desmos script could not be reached.");
  }
  if (!response.ok) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "Desmos returned an invalid script response.");
  }

  const { script, bytes } = await readBoundedScript(response, apiKey);
  const document: DesmosScriptDocument = {
    kind: typedKind,
    apiVersion: DESMOS_API_VERSION,
    scriptSha256: sha256(bytes),
    script,
  };
  if (new TextEncoder().encode(JSON.stringify(document)).byteLength > MAX_SCRIPT_BYTES) {
    throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The Desmos script envelope exceeds the supported size.");
  }
  await cacheDocument(document);
  return document;
}
