import { createHash } from "node:crypto";
import { CACHE_CONTROL } from "@/lib/limits";
import { ApiFailure } from "./errors";

export const PUBLIC_CACHE_CONTROL = CACHE_CONTROL.publicShared;
export const IMMUTABLE_CACHE_CONTROL = CACHE_CONTROL.immutable;

function etagFor(bytes: Uint8Array): string {
  return `"${createHash("sha256").update(bytes).digest("hex")}"`;
}

function parseEntityTags(value: string): Array<string | "*"> | null {
  const tags: Array<string | "*"> = [];
  let index = 0;
  const skipWhitespace = () => {
    while (value[index] === " " || value[index] === "\t") index += 1;
  };
  skipWhitespace();
  if (value[index] === "*") {
    index += 1;
    skipWhitespace();
    return index === value.length ? ["*"] : null;
  }

  while (index < value.length) {
    skipWhitespace();
    if (value.startsWith("W/", index)) index += 2;
    if (value[index] !== "\"") return null;
    index += 1;
    const start = index;
    while (index < value.length && value[index] !== "\"") {
      const code = value.charCodeAt(index);
      if (code < 0x21 || code === 0x7f) return null;
      index += 1;
    }
    if (index >= value.length) return null;
    tags.push(value.slice(start, index));
    index += 1;
    skipWhitespace();
    if (index === value.length) break;
    if (value[index] !== ",") return null;
    index += 1;
    skipWhitespace();
    if (index === value.length) return null;
  }
  return tags.length > 0 ? tags : null;
}

export function validateConditionalHeader(request: Request): void {
  const value = request.headers.get("if-none-match");
  if (value === null) return;
  if (value.length > 512) {
    throw new ApiFailure(400, "BAD_REQUEST", "The If-None-Match header is too long.");
  }
  if (!parseEntityTags(value)) {
    throw new ApiFailure(400, "BAD_REQUEST", "The If-None-Match header is invalid.");
  }
}

function matchesEtag(request: Request, etag: string): boolean {
  const value = request.headers.get("if-none-match");
  if (!value) return false;
  const tags = parseEntityTags(value);
  return tags?.some((candidate) => candidate === "*" || candidate === etag.slice(1, -1)) ?? false;
}

export function jsonRepresentation(
  request: Request,
  value: unknown,
  cacheControl: string = PUBLIC_CACHE_CONTROL,
): Response {
  validateConditionalHeader(request);
  const body = JSON.stringify(value);
  const bytes = new TextEncoder().encode(body);
  const etag = etagFor(bytes);
  const headers = new Headers({
    "Cache-Control": cacheControl,
    "Content-Type": "application/json; charset=utf-8",
    ETag: etag,
    "X-Content-SHA256": etag.slice(1, -1),
    "X-Content-Type-Options": "nosniff",
  });
  if (matchesEtag(request, etag)) return new Response(null, { status: 304, headers });
  headers.set("Content-Length", String(bytes.byteLength));
  return new Response(body, { headers });
}

export function mediaRepresentation(
  request: Request,
  bytes: Uint8Array,
  contentType: string,
): Response {
  validateConditionalHeader(request);
  const etag = etagFor(bytes);
  const headers = new Headers({
    "Cache-Control": PUBLIC_CACHE_CONTROL,
    "Content-Length": String(bytes.byteLength),
    "Content-Type": contentType,
    ETag: etag,
    "X-Content-SHA256": etag.slice(1, -1),
    "X-Content-Type-Options": "nosniff",
  });
  if (matchesEtag(request, etag)) return new Response(null, { status: 304, headers });
  const body = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(body).set(bytes);
  return new Response(body, { headers });
}
