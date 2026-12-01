import "server-only";

import { randomUUID } from "node:crypto";
import { ApiFailure, readJsonBody } from "./errors";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";

const PRIVATE_CACHE = "private, no-store";
const PROGRESS_BODY_LIMIT = 64 * 1024;
const SETTINGS_BODY_LIMIT = 16 * 1024;
const ETAG_PATTERN = /^"[\x21\x23-\x7e]*"$/;
const ETAG_LIST_PATTERN = /^(?:\*|(?:W\/)?"[\x21\x23-\x7e]*")(?:\s*,\s*(?:W\/)?"[\x21\x23-\x7e]*")*$/;

type UserStateKind = "progress" | "settings";
type StateRow = {
  user_id: string;
  value: unknown;
  revision: string;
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
