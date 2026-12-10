import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { ApiFailure, readJsonBody } from "./errors";
import { getFeatureFlags, isSemVer, replaceFeatureFlags } from "./feature-flags";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";
import { addSigningKeyToRevocationDenylist } from "./redis";
import { writeAuditEvent } from "@/lib/auth/audit";
import { CLIENT_SCOPES } from "@/lib/auth/types";
import type { ClientScope, ClientType } from "@/lib/auth/types";
import { ADMIN_LIMITS, BODY_LIMIT_BYTES, CACHE_CONTROL, PAGINATION } from "@/lib/limits";
import {
  CLIENT_ID_PATTERN,
  FINGERPRINT_PATTERN,
  KEY_ID_PATTERN,
  PUBLIC_KEY_PATTERN,
  UUID_PATTERN,
} from "@/lib/patterns";

const PRIVATE_CACHE = CACHE_CONTROL.privateNoStore;
const MAX_BODY_BYTES = BODY_LIMIT_BYTES.admin;
const PAGE_LIMIT_DEFAULT = PAGINATION.defaultLimit;
const PAGE_LIMIT_MAX = PAGINATION.maxLimit;
const MAX_KEYS_PER_CLIENT = ADMIN_LIMITS.maxKeysPerClient;

type PageRequest = {
  limit: number;
  cursor: string | null;
};

type ClientRow = {
  id: string;
  name: string;
  type: ClientType;
  scopes: ClientScope[];
  rate_limit_requests: number;
  rate_limit_window_seconds: number;
  rate_limit_burst: number;
  enabled: boolean;
  created_at: string;
  updated_at: string;
  last_seen_at: string | null;
};

type KeyRow = {
  client_id: string;
  key_id: string;
  public_key: string;
  public_key_fingerprint: string;
  status: "active" | "revoked" | "superseded";
  created_at: string;
  revoked_at: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(
  value: Record<string, unknown>,
  required: string[],
  optional: string[] = [],
): boolean {
  const keys = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key))
    && keys.every((key) => required.includes(key) || optional.includes(key));
}

function badRequest(message = "The request is invalid."): ApiFailure {
  return new ApiFailure(400, "BAD_REQUEST", message);
}

function invalidBody(): ApiFailure {
  return new ApiFailure(422, "VALIDATION_FAILED", "The request does not match the required schema.");
}

function unavailable(message = "The admin service is unavailable."): ApiFailure {
  return new ApiFailure(503, "SERVICE_UNAVAILABLE", message);
}

function privateJson(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: {
      "Cache-Control": PRIVATE_CACHE,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function parsePage(url: URL, allowed: string[] = []): PageRequest {
  const allowedParams = new Set(["cursor", "limit", ...allowed]);
  if ([...url.searchParams.keys()].some((key) => !allowedParams.has(key))) {
    throw badRequest("The query contains an unsupported parameter.");
  }
  const cursors = url.searchParams.getAll("cursor");
  const limits = url.searchParams.getAll("limit");
  if (cursors.length > 1 || limits.length > 1) {
    throw badRequest("The page parameters are invalid.");
  }
  const cursor = cursors[0] ?? null;
  if (cursor !== null && (cursor.length < 1 || cursor.length > 512)) {
    throw badRequest("The page cursor is invalid.");
  }
  const rawLimit = limits[0];
  if (rawLimit === undefined) return { limit: PAGE_LIMIT_DEFAULT, cursor };
  if (!/^[0-9]{1,3}$/.test(rawLimit)) throw badRequest("The page limit is invalid.");
  const limit = Number(rawLimit);
  if (limit < 1 || limit > PAGE_LIMIT_MAX) throw badRequest("The page limit is invalid.");
  return { limit, cursor };
}

function encodeCursor(kind: string, value: string): string {
  return Buffer.from(JSON.stringify({ kind, value }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | null, kind: string): string | null {
  if (cursor === null) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw badRequest("The page cursor is invalid.");
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) throw new Error("Invalid cursor encoding");
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (
      !isRecord(value)
      || value.kind !== kind
      || typeof value.value !== "string"
      || value.value.length < 1
      || value.value.length > 128
    ) throw new Error("Invalid cursor data");
    return value.value;
  } catch {
    throw badRequest("The page cursor is invalid.");
  }
}

function unwrapCursor(page: PageRequest, kind: string): string | null {
  if (!page.cursor) return null;
  const decoded = decodeCursor(page.cursor, kind);
  if (!decoded) return null;
  return decoded;
}

type TimestampCursor = {
  timestamp: string;
  id: string;
};

function encodeTimestampCursor(kind: string, timestamp: string, id: string): string {
  return encodeCursor(kind, `${timestamp}|${id}`);
}

function decodeTimestampCursor(cursor: string | null, kind: string): TimestampCursor | null {
  const value = decodeCursor(cursor, kind);
  if (value === null) return null;
  const separator = value.indexOf("|");
  if (separator < 1 || separator === value.length - 1) {
    throw badRequest("The page cursor is invalid.");
  }
  const timestamp = value.slice(0, separator);
  const id = value.slice(separator + 1);
  if (!isDateTime(timestamp) || !UUID_PATTERN.test(id)) {
    throw badRequest("The page cursor is invalid.");
  }
  return { timestamp, id };
}

function isScope(value: unknown): value is ClientScope {
  return typeof value === "string" && CLIENT_SCOPES.some((scope) => scope === value);
}

function isClientRow(value: unknown): value is ClientRow {
  if (!isRecord(value)) return false;
  return typeof value.id === "string"
    && CLIENT_ID_PATTERN.test(value.id)
    && typeof value.name === "string"
    && value.name.length >= 1
    && value.name.length <= 128
    && (value.type === "first-party-public" || value.type === "first-party-server")
    && Array.isArray(value.scopes)
    && value.scopes.every(isScope)
    && typeof value.rate_limit_requests === "number"
    && Number.isInteger(value.rate_limit_requests)
    && value.rate_limit_requests >= 1
    && value.rate_limit_requests <= 100_000
    && typeof value.rate_limit_window_seconds === "number"
    && Number.isInteger(value.rate_limit_window_seconds)
    && value.rate_limit_window_seconds >= 1
    && value.rate_limit_window_seconds <= 86_400
    && typeof value.rate_limit_burst === "number"
    && Number.isInteger(value.rate_limit_burst)
    && value.rate_limit_burst >= 1
    && value.rate_limit_burst <= 10_000
    && typeof value.enabled === "boolean"
    && typeof value.created_at === "string"
    && Number.isFinite(Date.parse(value.created_at))
    && typeof value.updated_at === "string"
    && Number.isFinite(Date.parse(value.updated_at))
    && (value.last_seen_at === null
      || (typeof value.last_seen_at === "string" && Number.isFinite(Date.parse(value.last_seen_at))));
}

function isKeyRow(value: unknown): value is KeyRow {
  if (!isRecord(value)) return false;
  const valid = typeof value.client_id === "string"
    && CLIENT_ID_PATTERN.test(value.client_id)
    && typeof value.key_id === "string"
    && KEY_ID_PATTERN.test(value.key_id)
    && typeof value.public_key === "string"
    && PUBLIC_KEY_PATTERN.test(value.public_key)
    && typeof value.public_key_fingerprint === "string"
    && FINGERPRINT_PATTERN.test(value.public_key_fingerprint)
    && (value.status === "active" || value.status === "revoked" || value.status === "superseded")
    && typeof value.created_at === "string"
    && Number.isFinite(Date.parse(value.created_at))
    && (value.revoked_at === null
      || (typeof value.revoked_at === "string" && Number.isFinite(Date.parse(value.revoked_at))));
  if (!valid) return false;
  const bytes = Buffer.from(value.public_key as string, "base64");
  return bytes.byteLength === 32
    && bytes.toString("base64") === value.public_key
    && fingerprint(value.public_key as string) === value.public_key_fingerprint;
}

function formatKey(key: KeyRow) {
  return {
    keyId: key.key_id,
    algorithm: "Ed25519" as const,
    publicKey: key.public_key,
    publicKeyFingerprint: key.public_key_fingerprint,
    status: key.status,
    createdAt: key.created_at,
    revokedAt: key.revoked_at,
  };
}

function formatClient(row: ClientRow, keys: KeyRow[]) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    scopes: row.scopes,
    rateLimit: {
      requests: row.rate_limit_requests,
      windowSeconds: row.rate_limit_window_seconds,
      burst: row.rate_limit_burst,
    },
    status: row.enabled ? "active" as const : "disabled" as const,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    keys: keys.slice(0, MAX_KEYS_PER_CLIENT).map(formatKey),
  };
}

async function getClientRow(clientId: string): Promise<ClientRow | null> {
  if (!CLIENT_ID_PATTERN.test(clientId)) throw badRequest("The client identifier is invalid.");
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("api_clients")
      .select("id,name,type,scopes,rate_limit_requests,rate_limit_window_seconds,rate_limit_burst,enabled,created_at,updated_at,last_seen_at")
      .eq("id", clientId)
      .maybeSingle();
  } catch {
    throw unavailable("The client registry is unavailable.");
  }
  if (result.error) throw unavailable("The client registry is unavailable.");
  if (result.data === null) return null;
  if (!isClientRow(result.data)) throw unavailable("The client registry is invalid.");
  return result.data;
}

async function getKeys(clientIds: string[]): Promise<Map<string, KeyRow[]>> {
  const keysByClient = new Map<string, KeyRow[]>();
  if (clientIds.length === 0) return keysByClient;
  let result;
  try {
    result = await getSupabaseServiceClient().rpc("get_api_client_keys_latest", {
      p_client_ids: clientIds,
    });
  } catch {
    throw unavailable("The client registry is unavailable.");
  }
  if (result.error || !Array.isArray(result.data) || !result.data.every(isKeyRow)) {
    throw unavailable("The client registry is invalid.");
  }
  for (const key of result.data) {
    const group = keysByClient.get(key.client_id) ?? [];
    if (group.length < MAX_KEYS_PER_CLIENT) group.push(key);
    keysByClient.set(key.client_id, group);
  }
  return keysByClient;
}

async function getClientEntry(clientId: string): Promise<Record<string, unknown>> {
  const row = await getClientRow(clientId);
  if (!row) throw new ApiFailure(404, "NOT_FOUND", "The client was not found.");
  const keys = await getKeys([clientId]);
  return formatClient(row, keys.get(clientId) ?? []);
}

async function recordAudit(
  eventType: Parameters<typeof writeAuditEvent>[0]["eventType"],
  actorId: string,
  clientId: string | null,
  targetId: string | null,
): Promise<void> {
  await writeAuditEvent({
    eventType,
    actorId,
    clientId,
    targetId,
    outcome: "success",
  });
}

export async function listClients(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const page = parsePage(url);
  const after = unwrapCursor(page, "clients");
  let query = getSupabaseServiceClient()
    .from("api_clients")
    .select("id,name,type,scopes,rate_limit_requests,rate_limit_window_seconds,rate_limit_burst,enabled,created_at,updated_at,last_seen_at")
    .order("id", { ascending: true })
    .limit(page.limit + 1);
  if (after) query = query.gt("id", after);
  let result;
  try {
    result = await query;
  } catch {
    throw unavailable("The client registry is unavailable.");
  }
  if (result.error || !Array.isArray(result.data) || !result.data.every(isClientRow)) {
    throw unavailable("The client registry is invalid.");
  }
  const hasMore = result.data.length > page.limit;
  const rows = result.data.slice(0, page.limit);
  const keys = await getKeys(rows.map((row) => row.id));
  const items = rows.map((row) => formatClient(row, keys.get(row.id) ?? []));
  const lastId = rows.at(-1)?.id;
  return privateJson({
    items,
    page: {
      nextCursor: hasMore && lastId ? encodeCursor("clients", lastId) : null,
      limit: page.limit,
    },
  });
}

function parseClientCreate(value: unknown): {
  name: string;
  type: "first-party-public" | "first-party-server";
  scopes: ClientScope[];
  publicKey: string | null;
} {
  if (!isRecord(value) || !exactKeys(value, ["name", "type", "scopes"], ["publicKey"])) {
    throw invalidBody();
  }
  if (
    typeof value.name !== "string"
    || value.name.trim().length < 1
    || value.name.length > 128
    || (value.type !== "first-party-public" && value.type !== "first-party-server")
    || !Array.isArray(value.scopes)
    || value.scopes.length < 1
    || value.scopes.length > 5
    || !value.scopes.every(isScope)
    || new Set(value.scopes).size !== value.scopes.length
  ) throw invalidBody();

  if (value.type === "first-party-public") {
    if (Object.hasOwn(value, "publicKey") || value.scopes.includes("admin:*")) throw invalidBody();
    return {
      name: value.name.trim(),
      type: value.type,
      scopes: [...value.scopes],
      publicKey: null,
    };
  }
  if (typeof value.publicKey !== "string" || !validPublicKey(value.publicKey)) {
    throw invalidBody();
  }
  return {
    name: value.name.trim(),
    type: value.type,
    scopes: [...value.scopes],
    publicKey: value.publicKey,
  };
}

function validPublicKey(value: string): boolean {
  if (!PUBLIC_KEY_PATTERN.test(value)) return false;
  const bytes = Buffer.from(value, "base64");
  return bytes.byteLength === 32 && bytes.toString("base64") === value;
}

function fingerprint(publicKey: string): string {
  return `sha256:${createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("hex")}`;
}

export async function createClient(request: Request, actorId: string): Promise<Response> {
  const input = parseClientCreate(await readJsonBody(request, MAX_BODY_BYTES));
  const clientId = `client-${randomUUID()}`;
  const keyId = input.publicKey ? `key-${randomUUID()}` : null;
  const keyFingerprint = input.publicKey ? fingerprint(input.publicKey) : null;
  let result;
  try {
    result = await getSupabaseServiceClient().rpc("create_api_client", {
      p_id: clientId,
      p_name: input.name,
      p_type: input.type,
      p_scopes: input.scopes,
      p_rate_limit_requests: 120,
      p_rate_limit_window_seconds: 60,
      p_rate_limit_burst: 30,
      p_key_id: keyId,
      p_public_key: input.publicKey,
      p_public_key_fingerprint: keyFingerprint,
    });
  } catch {
    throw unavailable("The client registry is unavailable.");
  }
  if (result.error) {
    if (result.error.code === "23505") throw new ApiFailure(409, "CONFLICT", "The client already exists.");
    throw unavailable("The client registry is unavailable.");
  }
  await recordAudit("client.created", actorId, clientId, clientId);
  return privateJson(await getClientEntry(clientId), 201);
}

export async function getClient(clientId: string): Promise<Response> {
  return privateJson(await getClientEntry(clientId));
}

function parseClientEdit(value: unknown): { name?: string; scopes?: ClientScope[] } {
  if (!isRecord(value) || Object.keys(value).length === 0
      || !exactKeys(value, [], ["name", "scopes"])) throw invalidBody();
  const update: { name?: string; scopes?: ClientScope[] } = {};
  if (Object.hasOwn(value, "name")) {
    if (typeof value.name !== "string" || value.name.trim().length < 1 || value.name.length > 128) {
      throw invalidBody();
    }
    update.name = value.name.trim();
  }
  if (Object.hasOwn(value, "scopes")) {
    if (
      !Array.isArray(value.scopes)
      || value.scopes.length < 1
      || value.scopes.length > 5
      || !value.scopes.every(isScope)
      || new Set(value.scopes).size !== value.scopes.length
    ) throw invalidBody();
    update.scopes = [...value.scopes];
  }
  return update;
}

export async function editClient(
  request: Request,
  clientId: string,
  actorId: string,
): Promise<Response> {
  const changes = parseClientEdit(
    await readJsonBody(request, MAX_BODY_BYTES, "application/merge-patch+json"),
  );
  const current = await getClientRow(clientId);
  if (!current) throw new ApiFailure(404, "NOT_FOUND", "The client was not found.");
  if (current.type === "first-party-public" && changes.scopes?.includes("admin:*")) {
    throw invalidBody();
  }
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("api_clients")
      .update({ ...changes, updated_at: new Date().toISOString() })
      .eq("id", clientId)
      .select("id")
      .maybeSingle();
  } catch {
    throw unavailable("The client registry is unavailable.");
  }
  if (result.error) throw unavailable("The client registry is unavailable.");
  if (!result.data) throw new ApiFailure(404, "NOT_FOUND", "The client was not found.");
  await recordAudit("client.updated", actorId, clientId, clientId);
  return privateJson(await getClientEntry(clientId));
}

function parseRateLimit(value: unknown): {
  requests: number;
  windowSeconds: number;
  burst: number;
} {
  if (
    !isRecord(value)
    || !exactKeys(value, ["requests", "windowSeconds", "burst"])
    || !Number.isInteger(value.requests)
    || (value.requests as number) < 1
    || (value.requests as number) > 100_000
    || !Number.isInteger(value.windowSeconds)
    || (value.windowSeconds as number) < 1
    || (value.windowSeconds as number) > 86_400
    || !Number.isInteger(value.burst)
    || (value.burst as number) < 1
    || (value.burst as number) > 10_000
  ) throw invalidBody();
  return {
    requests: value.requests as number,
    windowSeconds: value.windowSeconds as number,
    burst: value.burst as number,
  };
}

export async function setClientControls(
  request: Request,
  clientId: string,
  actorId: string,
): Promise<Response> {
  const value = await readJsonBody(request, MAX_BODY_BYTES);
  if (!isRecord(value) || !exactKeys(value, ["enabled", "rateLimit"]) || typeof value.enabled !== "boolean") {
    throw invalidBody();
  }
  const rateLimit = parseRateLimit(value.rateLimit);
  const current = await getClientRow(clientId);
  if (!current) throw new ApiFailure(404, "NOT_FOUND", "The client was not found.");
  const previousRateLimit = {
    requests: current.rate_limit_requests,
    windowSeconds: current.rate_limit_window_seconds,
    burst: current.rate_limit_burst,
  };
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("api_clients")
      .update({
        enabled: value.enabled,
        rate_limit_requests: rateLimit.requests,
        rate_limit_window_seconds: rateLimit.windowSeconds,
        rate_limit_burst: rateLimit.burst,
        updated_at: new Date().toISOString(),
      })
      .eq("id", clientId)
      .select("id")
      .maybeSingle();
  } catch {
    throw unavailable("The client registry is unavailable.");
  }
  if (result.error) throw unavailable("The client registry is unavailable.");
  if (!result.data) throw new ApiFailure(404, "NOT_FOUND", "The client was not found.");

  if (current.enabled !== value.enabled) {
    await recordAudit(value.enabled ? "client.enabled" : "client.disabled", actorId, clientId, clientId);
  }
  if (
    previousRateLimit.requests !== rateLimit.requests
    || previousRateLimit.windowSeconds !== rateLimit.windowSeconds
    || previousRateLimit.burst !== rateLimit.burst
  ) await recordAudit("rate-limit.updated", actorId, clientId, clientId);
  return privateJson(await getClientEntry(clientId));
}

function parseRotation(value: unknown): string {
  if (
    !isRecord(value)
    || !exactKeys(value, ["publicKey"])
    || typeof value.publicKey !== "string"
    || !validPublicKey(value.publicKey)
  ) throw invalidBody();
  return value.publicKey;
}

export async function rotateClientKey(
  request: Request,
  clientId: string,
  actorId: string,
): Promise<Response> {
  const publicKey = parseRotation(await readJsonBody(request, MAX_BODY_BYTES));
  const client = await getClientRow(clientId);
  if (!client) throw new ApiFailure(404, "NOT_FOUND", "The client was not found.");
  if (client.type !== "first-party-server") {
    throw new ApiFailure(409, "CONFLICT", "This client does not support signing keys.");
  }

  let keyResult;
  try {
    keyResult = await getSupabaseServiceClient()
      .from("api_client_keys")
      .select("client_id,key_id,public_key,public_key_fingerprint,status,created_at,revoked_at")
      .eq("client_id", clientId)
      .eq("status", "active")
      .order("created_at", { ascending: false })
      .limit(2);
  } catch {
    throw unavailable("The client registry is unavailable.");
  }
  if (keyResult.error || !Array.isArray(keyResult.data) || !keyResult.data.every(isKeyRow)) {
    throw unavailable("The client registry is invalid.");
  }
  const active = keyResult.data.filter((key) => key.status === "active");
  if (active.length > 1) throw unavailable("The client has multiple active signing keys.");
  const priorKeyId = active[0]?.key_id ?? null;
  const rotatedAt = new Date().toISOString();
  if (priorKeyId) await addSigningKeyToRevocationDenylist(clientId, priorKeyId);

  const keyId = `key-${randomUUID()}`;
  let result;
  try {
    result = await getSupabaseServiceClient().rpc("rotate_api_client_key", {
      p_client_id: clientId,
      p_expected_key_id: priorKeyId,
      p_key_id: keyId,
      p_public_key: publicKey,
      p_public_key_fingerprint: fingerprint(publicKey),
      p_rotated_at: rotatedAt,
    });
  } catch {
    throw unavailable("Signing-key rotation is unavailable.");
  }
  if (result.error) {
    if (result.error.code === "40001") {
      throw new ApiFailure(409, "CONFLICT", "The active signing key changed during rotation.");
    }
    if (result.error.code === "P0002") {
      throw new ApiFailure(404, "NOT_FOUND", "The client was not found.");
    }
    throw unavailable("Signing-key rotation is unavailable.");
  }

  let newKeyResult;
  try {
    newKeyResult = await getSupabaseServiceClient()
      .from("api_client_keys")
      .select("client_id,key_id,public_key,public_key_fingerprint,status,created_at,revoked_at")
      .eq("client_id", clientId)
      .eq("key_id", keyId)
      .maybeSingle();
  } catch {
    throw unavailable("Signing-key rotation is unavailable.");
  }
  if (
    newKeyResult.error
    || !newKeyResult.data
    || !isKeyRow(newKeyResult.data)
    || newKeyResult.data.status !== "active"
  ) throw unavailable("Signing-key rotation is unavailable.");

  await recordAudit("key.rotated", actorId, clientId, keyId);
  return privateJson(formatKey(newKeyResult.data), 201);
}

function parseUsageRange(url: URL): { from: string; to: string } {
  const fromValues = url.searchParams.getAll("from");
  const toValues = url.searchParams.getAll("to");
  if (fromValues.length > 1 || toValues.length > 1) throw badRequest("The usage time range is invalid.");
  const now = Date.now();
  const to = toValues[0] === undefined ? now : Date.parse(toValues[0]);
  const from = fromValues[0] === undefined ? to - ADMIN_LIMITS.defaultQueryWindowMs : Date.parse(fromValues[0]);
  if (
    !Number.isFinite(from)
    || !Number.isFinite(to)
    || from >= to
    || to > now
    || from < now - ADMIN_LIMITS.maxQueryWindowMs
    || to - from > ADMIN_LIMITS.maxQueryWindowMs
    || (fromValues[0] !== undefined
      && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(fromValues[0]))
    || (toValues[0] !== undefined
      && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(toValues[0]))
  ) throw badRequest("The usage time range must be valid and no longer than 90 days.");
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

export async function listUsage(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const page = parsePage(url, ["from", "to"]);
  const { from, to } = parseUsageRange(url);
  const after = unwrapCursor(page, "usage");
  let result;
  try {
    result = await getSupabaseServiceClient().rpc("get_api_usage_page", {
      p_from: from,
      p_to: to,
      p_after_client_id: after,
      p_limit: page.limit + 1,
    });
  } catch {
    throw unavailable("Usage telemetry is unavailable.");
  }
  if (result.error || !Array.isArray(result.data)) {
    throw unavailable("Usage telemetry is unavailable.");
  }
  const rows = result.data as unknown[];
  if (!rows.every((row) => (
    isRecord(row)
    && typeof row.client_id === "string"
    && CLIENT_ID_PATTERN.test(row.client_id)
    && typeof row.request_count === "number"
    && Number.isInteger(row.request_count)
    && row.request_count >= 0
    && typeof row.error_count === "number"
    && Number.isInteger(row.error_count)
    && row.error_count >= 0
    && isRecord(row.status_counts)
    && Object.entries(row.status_counts).every(([status, count]) => (
      /^[1-5]\d\d$/.test(status)
      && typeof count === "number"
      && Number.isInteger(count)
      && count >= 0
    ))
  ))) throw unavailable("Usage telemetry is invalid.");

  const hasMore = rows.length > page.limit;
  const visible = rows.slice(0, page.limit) as Array<{
    client_id: string;
    request_count: number;
    error_count: number;
    status_counts: Record<string, number>;
  }>;
  const items = visible.map((row) => ({
    clientId: row.client_id,
    windowStart: from,
    windowEnd: to,
    requestCount: row.request_count,
    errorCount: row.error_count,
    statusCounts: row.status_counts,
  }));
  const lastClientId = visible.at(-1)?.client_id;
  return privateJson({
    items,
    page: {
      nextCursor: hasMore && lastClientId ? encodeCursor("usage", lastClientId) : null,
      limit: page.limit,
    },
    from,
    to,
  });
}

export async function listErrors(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const page = parsePage(url);
  const after = decodeTimestampCursor(page.cursor, "errors");
  let result;
  try {
    result = await getSupabaseServiceClient().rpc("get_api_error_page", {
      p_after_occurred_at: after?.timestamp ?? null,
      p_after_request_id: after?.id ?? null,
      p_limit: page.limit + 1,
    });
  } catch {
    throw unavailable("Error telemetry is unavailable.");
  }
  if (result.error || !Array.isArray(result.data)) throw unavailable("Error telemetry is unavailable.");
  const rows = result.data as unknown[];
  if (!rows.every((row) => (
    isRecord(row)
    && typeof row.request_id === "string"
    && UUID_PATTERN.test(row.request_id)
    && typeof row.occurred_at === "string"
    && Number.isFinite(Date.parse(row.occurred_at))
    && typeof row.code === "string"
    && row.code.length > 0
    && row.code.length <= 64
    && typeof row.status === "number"
    && row.status >= 400
    && row.status <= 599
    && typeof row.operation_id === "string"
    && row.operation_id.length > 0
    && row.operation_id.length <= 128
    && (row.client_id === null || (typeof row.client_id === "string" && row.client_id.length <= 64))
  ))) throw unavailable("Error telemetry is invalid.");

  const hasMore = rows.length > page.limit;
  const visibleRows = rows.slice(0, page.limit) as Array<Record<string, unknown>>;
  const items = visibleRows.map((item) => {
    return {
      requestId: item.request_id,
      occurredAt: item.occurred_at,
      code: item.code,
      status: item.status,
      operationId: item.operation_id,
      clientId: item.client_id,
    };
  });
  const lastRow = visibleRows.at(-1);
  return privateJson({
    items,
    page: {
      nextCursor: hasMore && lastRow
        && typeof lastRow.occurred_at === "string"
        && typeof lastRow.request_id === "string"
        ? encodeTimestampCursor("errors", lastRow.occurred_at, lastRow.request_id)
        : null,
      limit: page.limit,
    },
  });
}

export async function listAudit(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const page = parsePage(url);
  const after = decodeTimestampCursor(page.cursor, "audit");
  let result;
  try {
    result = await getSupabaseServiceClient().rpc("get_api_audit_page", {
      p_after_created_at: after?.timestamp ?? null,
      p_after_id: after?.id ?? null,
      p_limit: page.limit + 1,
    });
  } catch {
    throw unavailable("Audit events are unavailable.");
  }
  if (result.error || !Array.isArray(result.data)) throw unavailable("Audit events are unavailable.");
  const allowedEventTypes = new Set([
    "auth.failure",
    "client.created",
    "client.updated",
    "client.disabled",
    "client.enabled",
    "key.rotated",
    "key.revoked",
    "rate-limit.updated",
    "feature-flags.updated",
  ]);
  const rows = result.data as unknown[];
  if (!rows.every((row) => (
    isRecord(row)
    && typeof row.id === "string"
    && UUID_PATTERN.test(row.id)
    && typeof row.event_type === "string"
    && allowedEventTypes.has(row.event_type)
    && typeof row.actor_id === "string"
    && row.actor_id.length > 0
    && row.actor_id.length <= 128
    && (row.client_id === null || (typeof row.client_id === "string" && row.client_id.length <= 64))
    && (row.target_id === null || (typeof row.target_id === "string" && row.target_id.length <= 128))
    && (row.outcome === "success" || row.outcome === "denied" || row.outcome === "failure")
    && (row.request_id === null || (typeof row.request_id === "string" && UUID_PATTERN.test(row.request_id)))
    && typeof row.created_at === "string"
    && Number.isFinite(Date.parse(row.created_at))
  ))) throw unavailable("Audit events are invalid.");
  const hasMore = rows.length > page.limit;
  const visibleRows = rows.slice(0, page.limit) as Array<Record<string, unknown>>;
  const items = visibleRows.map((item) => {
    return {
      id: item.id,
      occurredAt: item.created_at,
      eventType: item.event_type,
      actorId: item.actor_id,
      clientId: item.client_id,
      targetId: item.target_id,
      outcome: item.outcome,
      requestId: item.request_id,
    };
  });
  const lastRow = visibleRows.at(-1);
  return privateJson({
    items,
    page: {
      nextCursor: hasMore && lastRow
        && typeof lastRow.created_at === "string"
        && typeof lastRow.id === "string"
        ? encodeTimestampCursor("audit", lastRow.created_at, lastRow.id)
        : null,
      limit: page.limit,
    },
  });
}

export async function getAdminFeatureFlags(): Promise<Response> {
  return privateJson(await getFeatureFlags());
}

function isDateTime(value: unknown): value is string {
  return typeof value === "string"
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function parseFeatureFlags(value: unknown): {
  mdxEnabled: boolean;
  mdxStyledRendering: boolean;
  minimumClientVersion: string;
} {
  if (
    !isRecord(value)
    || !exactKeys(value, ["mdxEnabled", "mdxStyledRendering", "minimumClientVersion", "updatedAt", "updatedBy"])
    || typeof value.mdxEnabled !== "boolean"
    || typeof value.mdxStyledRendering !== "boolean"
    || !isSemVer(value.minimumClientVersion)
    || !isDateTime(value.updatedAt)
    || typeof value.updatedBy !== "string"
    || value.updatedBy.length < 1
    || value.updatedBy.length > 128
  ) throw invalidBody();
  return {
    mdxEnabled: value.mdxEnabled,
    mdxStyledRendering: value.mdxStyledRendering,
    minimumClientVersion: value.minimumClientVersion,
  };
}

export async function putAdminFeatureFlags(
  request: Request,
  actorId: string,
): Promise<Response> {
  const payload = parseFeatureFlags(await readJsonBody(request, MAX_BODY_BYTES));
  const flags = await replaceFeatureFlags(payload, actorId);
  await recordAudit("feature-flags.updated", actorId, null, "feature-flags");
  return privateJson(flags);
}
