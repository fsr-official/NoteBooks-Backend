import "server-only";

import { randomUUID } from "node:crypto";
import { ApiFailure, readJsonBody } from "./errors";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";

const PRIVATE_CACHE = "private, no-store";
const PROGRESS_BODY_LIMIT = 64 * 1024;
const SETTINGS_BODY_LIMIT = 16 * 1024;
const ACCOUNT_BODY_LIMIT = 64 * 1024;
const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{2,31}$/;
const GENERATED_ACCOUNT_ID_PATTERN = /^user-[0-9a-f]{12}$/;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const ETAG_PATTERN = /^"[\x21\x23-\x7e]*"$/;
const ETAG_LIST_PATTERN = /^(?:\*|(?:W\/)?"[\x21\x23-\x7e]*")(?:\s*,\s*(?:W\/)?"[\x21\x23-\x7e]*")*$/;

type UserStateKind = "progress" | "settings";
type StateRow = {
  user_id: string;
  value: unknown;
  revision: string;
};
type AccountRow = {
  auth_user_id: string;
  account_id: string;
  user_name: string;
  github_user_id: string | null;
  github_username: string | null;
};
type AccountIdentity = {
  accountId: string;
  userName: string;
};

type Progress = {
  resume: null | {
    noteId: string;
    position: string;
    updatedAt: string;
  };
  bookmarks: Array<{
    noteId: string;
    anchor: string;
    label?: string | null;
    createdAt: string;
  }>;
  glossary: Array<{
    noteId: string;
    termId: string;
    expanded: boolean;
  }>;
};

type Settings = {
  theme: "system" | "light" | "dark";
  fontScale: number;
  reader: {
    lineWidth: "narrow" | "comfortable" | "wide";
    showGlossary: boolean;
  };
  updatedAt: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key))
    && keys.every((key) => required.includes(key) || optional.includes(key));
}

function isDateTime(value: unknown): value is string {
  return typeof value === "string"
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function validationFailure(): ApiFailure {
  return new ApiFailure(422, "VALIDATION_FAILED", "The request does not match the required schema.");
}

function validateProgress(value: unknown): Progress {
  if (
    !isRecord(value)
    || !exactKeys(value, ["resume", "bookmarks", "glossary"])
    || !Array.isArray(value.bookmarks)
    || value.bookmarks.length > 1_000
    || !Array.isArray(value.glossary)
    || value.glossary.length > 500
  ) throw validationFailure();

  let resume: Progress["resume"] = null;
  if (value.resume !== null) {
    if (
      !isRecord(value.resume)
      || !exactKeys(value.resume, ["noteId", "position", "updatedAt"])
      || typeof value.resume.noteId !== "string"
      || value.resume.noteId.length > 128
      || typeof value.resume.position !== "string"
      || value.resume.position.length < 1
      || value.resume.position.length > 256
      || !isDateTime(value.resume.updatedAt)
    ) throw validationFailure();
    resume = {
      noteId: value.resume.noteId,
      position: value.resume.position,
      updatedAt: value.resume.updatedAt,
    };
  }

  const bookmarks = value.bookmarks.map((entry): Progress["bookmarks"][number] => {
    if (
      !isRecord(entry)
      || !exactKeys(entry, ["noteId", "anchor", "createdAt"], ["label"])
      || typeof entry.noteId !== "string"
      || entry.noteId.length > 128
      || typeof entry.anchor !== "string"
      || entry.anchor.length < 1
      || entry.anchor.length > 256
      || (Object.hasOwn(entry, "label")
        && entry.label !== null
        && (typeof entry.label !== "string" || entry.label.length > 256))
      || !isDateTime(entry.createdAt)
    ) throw validationFailure();
    return {
      noteId: entry.noteId,
      anchor: entry.anchor,
      ...(Object.hasOwn(entry, "label") ? { label: entry.label as string | null } : {}),
      createdAt: entry.createdAt,
    };
  });
  const uniqueBookmarks = new Set(bookmarks.map((item) => JSON.stringify(item)));
  if (uniqueBookmarks.size !== bookmarks.length) throw validationFailure();

  const glossary = value.glossary.map((entry): Progress["glossary"][number] => {
    if (
      !isRecord(entry)
      || !exactKeys(entry, ["noteId", "termId", "expanded"])
      || typeof entry.noteId !== "string"
      || entry.noteId.length > 128
      || typeof entry.termId !== "string"
      || entry.termId.length > 128
      || typeof entry.expanded !== "boolean"
    ) throw validationFailure();
    return {
      noteId: entry.noteId,
      termId: entry.termId,
      expanded: entry.expanded,
    };
  });
  const uniqueGlossary = new Set(glossary.map((item) => JSON.stringify(item)));
  if (uniqueGlossary.size !== glossary.length) throw validationFailure();

  return { resume, bookmarks, glossary };
}

function validateSettings(value: unknown): Omit<Settings, "updatedAt"> {
  if (
    !isRecord(value)
    || !exactKeys(value, ["theme", "fontScale", "reader", "updatedAt"])
    || (value.theme !== "system" && value.theme !== "light" && value.theme !== "dark")
    || typeof value.fontScale !== "number"
    || !Number.isFinite(value.fontScale)
    || value.fontScale < 0.75
    || value.fontScale > 2
    || !isDateTime(value.updatedAt)
    || !isRecord(value.reader)
    || !exactKeys(value.reader, ["lineWidth", "showGlossary"])
    || (value.reader.lineWidth !== "narrow"
      && value.reader.lineWidth !== "comfortable"
      && value.reader.lineWidth !== "wide")
    || typeof value.reader.showGlossary !== "boolean"
  ) throw validationFailure();

  return {
    theme: value.theme,
    fontScale: value.fontScale,
    reader: {
      lineWidth: value.reader.lineWidth,
      showGlossary: value.reader.showGlossary,
    },
  };
}

function tableFor(kind: UserStateKind): "api_user_progress" | "api_user_settings" {
  return kind === "progress" ? "api_user_progress" : "api_user_settings";
}

function defaultValue(kind: UserStateKind): Progress | Settings {
  if (kind === "progress") return { resume: null, bookmarks: [], glossary: [] };
  return {
    theme: "system",
    fontScale: 1,
    reader: { lineWidth: "comfortable", showGlossary: true },
    updatedAt: new Date().toISOString(),
  };
}

function etagForRevision(revision: string): string {
  return `"${revision}"`;
}

function privateJson(
  request: Request,
  value: unknown,
  etag?: string,
  conditional = true,
): Response {
  if (etag && conditional) {
    const validator = request.headers.get("if-none-match");
    if (validator !== null) {
      if (validator.length > 512) {
        throw new ApiFailure(400, "BAD_REQUEST", "The If-None-Match header is invalid.");
      }
      if (!ETAG_LIST_PATTERN.test(validator.trim())) {
        throw new ApiFailure(400, "BAD_REQUEST", "The If-None-Match header is invalid.");
      }
      const candidates = validator.split(",").map((candidate) => candidate.trim());
      if (candidates.some((candidate) => candidate === "*" || candidate === etag
        || candidate === `W/${etag}`)) {
        return new Response(null, {
          status: 304,
          headers: { "Cache-Control": PRIVATE_CACHE, ETag: etag },
        });
      }
    }
  }

  const body = JSON.stringify(value);
  return new Response(body, {
    headers: {
      "Cache-Control": PRIVATE_CACHE,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(new TextEncoder().encode(body).byteLength),
      "X-Content-Type-Options": "nosniff",
      ...(etag ? { ETag: etag } : {}),
    },
  });
}

function privateApiJson(value: unknown): Response {
  return Response.json(value, {
    headers: {
      "Cache-Control": PRIVATE_CACHE,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function accountUnavailable(): ApiFailure {
  return new ApiFailure(401, "UNAUTHENTICATED", "The authenticated account is unavailable.");
}

function accountFrom(value: unknown, authUserId: string): AccountRow {
  if (!isRecord(value)
    || value.auth_user_id !== authUserId
    || typeof value.account_id !== "string"
    || !ACCOUNT_ID_PATTERN.test(value.account_id)
    || typeof value.user_name !== "string"
    || [...value.user_name.trim()].length < 1
    || [...value.user_name].length > 40
    || !(value.github_user_id === null
      || (typeof value.github_user_id === "string" && value.github_user_id.length <= 128))
    || !(value.github_username === null
      || (typeof value.github_username === "string" && [...value.github_username].length <= 39))) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }
  return value as unknown as AccountRow;
}

async function loadAccount(authUserId: string): Promise<AccountRow> {
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("accounts")
      .select("auth_user_id,account_id,user_name,github_user_id,github_username")
      .eq("auth_user_id", authUserId)
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }
  if (result.data === null) throw accountUnavailable();
  return accountFrom(result.data, authUserId);
}

export async function getAccountIdentity(authUserId: string): Promise<AccountIdentity> {
  const account = await loadAccount(authUserId);
  return { accountId: account.account_id, userName: account.user_name };
}

export async function patchMyProfile(request: Request, authUserId: string): Promise<Response> {
  const payload = await readJsonBody(request, ACCOUNT_BODY_LIMIT);
  if (!isRecord(payload)
    || !exactKeys(payload, [], ["accountId", "userName"])
    || Object.keys(payload).length === 0) {
    throw validationFailure();
  }

  const account = await loadAccount(authUserId);
  const changes: Record<string, string> = {};

  if (Object.hasOwn(payload, "accountId")) {
    if (typeof payload.accountId !== "string" || !ACCOUNT_ID_PATTERN.test(payload.accountId)) {
      throw validationFailure();
    }
    if (payload.accountId !== account.account_id) {
      if (!GENERATED_ACCOUNT_ID_PATTERN.test(account.account_id)) {
        throw new ApiFailure(409, "CONFLICT", "A custom account ID cannot be changed.");
      }
      changes.account_id = payload.accountId;
    }
  }

  if (Object.hasOwn(payload, "userName")) {
    if (typeof payload.userName !== "string"
      || [...payload.userName].length < 1
      || [...payload.userName].length > 40) {
      throw validationFailure();
    }
    const userName = payload.userName.trim();
    if ([...userName].length < 1 || [...userName].length > 40) {
      throw validationFailure();
    }
    if (userName !== account.user_name) changes.user_name = userName;
  }

  if (Object.keys(changes).length === 0) {
    return privateApiJson({ accountId: account.account_id, userName: account.user_name });
  }

  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("accounts")
      .update(changes)
      .eq("auth_user_id", authUserId)
      .select("auth_user_id,account_id,user_name,github_user_id,github_username")
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }
  if (result.error?.code === "23505" || result.error?.code === "P0001") {
    throw new ApiFailure(409, "CONFLICT", "The account profile conflicts with an existing profile.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }
  if (result.data === null) throw accountUnavailable();
  const updated = accountFrom(result.data, authUserId);
  return privateApiJson({ accountId: updated.account_id, userName: updated.user_name });
}

async function sessionOwner(sessionId: string): Promise<string | null> {
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("account_sessions")
      .select("auth_user_id")
      .eq("session_id", sessionId)
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account session data is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account session data is unavailable.");
  }
  if (result.data === null) return null;
  if (!isRecord(result.data) || typeof result.data.auth_user_id !== "string") {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account session data is unavailable.");
  }
  return result.data.auth_user_id;
}

function verifiedGithubIdentity(user: unknown): { githubUserId: string; githubUsername: string | null } | null {
  if (!isRecord(user) || !Array.isArray(user.identities)) return null;
  const identity = user.identities.find((item) => isRecord(item) && item.provider === "github");
  if (!isRecord(identity)
    || typeof identity.id !== "string"
    || identity.id.length < 1
    || identity.id.length > 128) {
    return null;
  }

  const identityData = isRecord(identity.identity_data) ? identity.identity_data : {};
  const username = [
    identityData.user_name,
    identityData.preferred_username,
    identityData.username,
    identityData.login,
  ].find((candidate): candidate is string => (
    typeof candidate === "string"
    && [...candidate].length >= 1
    && [...candidate].length <= 39
  )) ?? null;

  return { githubUserId: identity.id, githubUsername: username };
}

async function updateGithubIdentity(
  authUserId: string,
  identity: { githubUserId: string; githubUsername: string | null },
): Promise<AccountRow> {
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("accounts")
      .update({
        github_user_id: identity.githubUserId,
        github_username: identity.githubUsername,
      })
      .eq("auth_user_id", authUserId)
      .select("auth_user_id,account_id,user_name,github_user_id,github_username")
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }
  if (result.error?.code === "23505") {
    throw new ApiFailure(409, "CONFLICT", "The GitHub identity is already linked to another account.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }
  if (result.data === null) throw accountUnavailable();
  return accountFrom(result.data, authUserId);
}

async function bindSession(sessionId: string, authUserId: string): Promise<void> {
  const owner = await sessionOwner(sessionId);
  if (owner !== null) {
    if (owner !== authUserId) {
      throw new ApiFailure(409, "CONFLICT", "The application session is already bound to another account.");
    }
    return;
  }

  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("account_sessions")
      .insert({ session_id: sessionId, auth_user_id: authUserId });
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account session data is unavailable.");
  }
  if (result.error?.code === "23505") {
    const racedOwner = await sessionOwner(sessionId);
    if (racedOwner === authUserId) return;
    if (racedOwner !== null) {
      throw new ApiFailure(409, "CONFLICT", "The application session is already bound to another account.");
    }
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account session data is unavailable.");
  }
}

export async function postMySession(request: Request, authUserId: string): Promise<Response> {
  const payload = await readJsonBody(request, ACCOUNT_BODY_LIMIT);
  if (!isRecord(payload)
    || !exactKeys(payload, ["sessionId"])
    || typeof payload.sessionId !== "string"
    || !SESSION_ID_PATTERN.test(payload.sessionId)) {
    throw validationFailure();
  }

  const existingOwner = await sessionOwner(payload.sessionId);
  if (existingOwner !== null && existingOwner !== authUserId) {
    throw new ApiFailure(409, "CONFLICT", "The application session is already bound to another account.");
  }

  let authResult;
  try {
    authResult = await getSupabaseServiceClient().auth.admin.getUserById(authUserId);
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }
  if (authResult.error?.status === 404) throw accountUnavailable();
  if (authResult.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }
  if (!authResult.data?.user) throw accountUnavailable();
  if (authResult.data.user.id !== authUserId) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }

  let account = await loadAccount(authUserId);
  const githubIdentity = verifiedGithubIdentity(authResult.data.user);
  if (githubIdentity) account = await updateGithubIdentity(authUserId, githubIdentity);
  await bindSession(payload.sessionId, authUserId);

  return privateApiJson({
    authUserId,
    userId: account.account_id,
    userName: account.user_name,
    githubUserId: account.github_user_id,
    githubUsername: account.github_username,
    needsSetup: GENERATED_ACCOUNT_ID_PATTERN.test(account.account_id),
  });
}

function safeCounter(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export async function getMyAiUsage(authUserId: string): Promise<Response> {
  const account = await loadAccount(authUserId);
  let result;
  try {
    result = await getSupabaseServiceClient().rpc("get_ai_usage_summary", {
      p_account_id: account.account_id,
    });
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "AI usage data is unavailable.");
  }
  if (result.error
    || !Array.isArray(result.data)
    || result.data.length !== 1
    || !isRecord(result.data[0])) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "AI usage data is unavailable.");
  }

  const fields = [
    "month_requests",
    "month_prompt_tokens",
    "month_completion_tokens",
    "all_time_requests",
    "all_time_prompt_tokens",
    "all_time_completion_tokens",
  ] as const;
  const summary: Record<string, number> = {};
  for (const field of fields) {
    const counter = safeCounter(result.data[0][field]);
    if (counter === null) {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "AI usage data is unavailable.");
    }
    summary[field] = counter;
  }
  return privateApiJson(summary);
}

async function readState(userId: string, kind: UserStateKind): Promise<StateRow | null> {
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from(tableFor(kind))
      .select("user_id,value,revision")
      .eq("user_id", userId)
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "User data is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "User data is unavailable.");
  }
  if (result.data === null) return null;
  if (
    !isRecord(result.data)
    || result.data.user_id !== userId
    || typeof result.data.revision !== "string"
    || !isRecord(result.data.value)
  ) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "User data is unavailable.");
  }
  return result.data as unknown as StateRow;
}

async function loadOrCreateState(userId: string, kind: UserStateKind): Promise<StateRow> {
  const existing = await readState(userId, kind);
  if (existing) return existing;

  const value = defaultValue(kind);
  const revision = randomUUID();
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from(tableFor(kind))
      .insert({
        user_id: userId,
        value,
        revision,
        updated_at: new Date().toISOString(),
      })
      .select("user_id,value,revision")
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "User data is unavailable.");
  }
  if (!result.error && result.data !== null) {
    return result.data as StateRow;
  }

  if (result.error?.code === "23505") {
    const raced = await readState(userId, kind);
    if (raced) return raced;
  }
  throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "User data is unavailable.");
}

export async function getMe(userId: string): Promise<Response> {
  let result;
  try {
    result = await getSupabaseServiceClient().auth.admin.getUserById(userId);
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }
  if (result.error?.status === 404) {
    throw new ApiFailure(401, "UNAUTHENTICATED", "The authenticated account is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }
  if (!result.data?.user) {
    throw new ApiFailure(401, "UNAUTHENTICATED", "The authenticated account is unavailable.");
  }

  const user = result.data.user;
  if (user.id !== userId) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Account data is unavailable.");
  }
  const metadata = isRecord(user.user_metadata) ? user.user_metadata : {};
  const displayName = [metadata.display_name, metadata.full_name, metadata.name]
    .find((candidate): candidate is string => typeof candidate === "string" && candidate.length <= 128);
  const body = {
    id: user.id,
    ...(displayName !== undefined ? { displayName } : { displayName: null }),
    createdAt: user.created_at,
  };
  return new Response(JSON.stringify(body), {
    headers: {
      "Cache-Control": PRIVATE_CACHE,
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function getProgress(request: Request, userId: string): Promise<Response> {
  const row = await loadOrCreateState(userId, "progress");
  let value: Progress;
  try {
    value = validateProgress(row.value);
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "User data is unavailable.");
  }
  return privateJson(request, value, etagForRevision(row.revision));
}

export async function getSettings(request: Request, userId: string): Promise<Response> {
  const row = await loadOrCreateState(userId, "settings");
  if (!isRecord(row.value) || !isDateTime(row.value.updatedAt)) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "User data is unavailable.");
  }
  let settings: Omit<Settings, "updatedAt">;
  try {
    settings = validateSettings(row.value);
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "User data is unavailable.");
  }
  return privateJson(
    request,
    { ...settings, updatedAt: row.value.updatedAt },
    etagForRevision(row.revision),
  );
}

function parseWritePrecondition(request: Request): { kind: "match"; value: string } | { kind: "create" } {
  const ifMatch = request.headers.get("if-match");
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifMatch !== null && ifNoneMatch !== null) {
    throw new ApiFailure(400, "BAD_REQUEST", "Only one write precondition may be supplied.");
  }
  if (ifMatch === null && ifNoneMatch === null) {
    throw new ApiFailure(428, "PRECONDITION_REQUIRED", "A state precondition is required.");
  }
  if (ifNoneMatch !== null) {
    if (ifNoneMatch.length > 512) {
      throw new ApiFailure(400, "BAD_REQUEST", "The If-None-Match header is invalid.");
    }
    if (ifNoneMatch !== "*") {
      throw new ApiFailure(412, "PRECONDITION_FAILED", "The state precondition did not match.");
    }
    return { kind: "create" };
  }
  if (ifMatch === null || ifMatch.length > 512 || !ETAG_PATTERN.test(ifMatch)) {
    throw new ApiFailure(400, "BAD_REQUEST", "The If-Match header is invalid.");
  }
  return { kind: "match", value: ifMatch };
}

async function replaceState(
  request: Request,
  userId: string,
  kind: UserStateKind,
  value: Progress | Settings,
): Promise<Response> {
  const precondition = parseWritePrecondition(request);
  const existing = await readState(userId, kind);
  const table = tableFor(kind);

  if (precondition.kind === "create") {
    if (existing) {
      throw new ApiFailure(409, "CONFLICT", "The state already exists.");
    }
    const revision = randomUUID();
    const updatedAt = new Date().toISOString();
    let result;
    try {
      result = await getSupabaseServiceClient()
        .from(table)
        .insert({ user_id: userId, value, revision, updated_at: updatedAt })
        .select("user_id,value,revision")
        .maybeSingle();
    } catch {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "User data is unavailable.");
    }
    if (result.error?.code === "23505") {
      throw new ApiFailure(409, "CONFLICT", "The state already exists.");
    }
    if (result.error || !result.data) {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "User data is unavailable.");
    }
    return privateJson(request, result.data.value, etagForRevision(result.data.revision), false);
  }

  if (!existing || precondition.value !== etagForRevision(existing.revision)) {
    throw new ApiFailure(412, "PRECONDITION_FAILED", "The state has changed.");
  }

  const revision = randomUUID();
  const updatedAt = new Date().toISOString();
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from(table)
      .update({ value, revision, updated_at: updatedAt })
      .eq("user_id", userId)
      .eq("revision", existing.revision)
      .select("user_id,value,revision")
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "User data is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "User data is unavailable.");
  }
  if (!result.data) {
    throw new ApiFailure(412, "PRECONDITION_FAILED", "The state has changed.");
  }
  return privateJson(request, result.data.value, etagForRevision(result.data.revision), false);
}

export async function putProgress(request: Request, userId: string): Promise<Response> {
  const value = validateProgress(await readJsonBody(request, PROGRESS_BODY_LIMIT));
  return replaceState(request, userId, "progress", value);
}

export async function putSettings(request: Request, userId: string): Promise<Response> {
  const body = await readJsonBody(request, SETTINGS_BODY_LIMIT);
  const payload = validateSettings(body);
  const value: Settings = { ...payload, updatedAt: new Date().toISOString() };
  return replaceState(request, userId, "settings", value);
}
