import "server-only";

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { ApiFailure } from "./errors";
import { validateConditionalHeader } from "./responses";
import { PUBLIC_CACHE_CONTROL } from "./responses";
import { getPublicRepositoryIndex, getPublicTreeIndex, type PublicFileRecord, type PublicRepositoryRecord } from "./public-indexes";
import { UPSTREAM_LIMIT_BYTES, UPSTREAM_TIMEOUT_MS } from "@/lib/limits";

const TEXT_LIMIT = UPSTREAM_LIMIT_BYTES.publicText;
const HTML_LIMIT = UPSTREAM_LIMIT_BYTES.publicHtml;
const MEDIA_LIMIT = UPSTREAM_LIMIT_BYTES.publicMedia;
const SHA1_PATTERN = /^[a-f0-9]{40}$/;

const MEDIA_TYPES: Record<string, string> = {
  bmp: "image/bmp",
  gif: "image/gif",
  ico: "image/vnd.microsoft.icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  webp: "image/webp",
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  wav: "audio/wav",
  mkv: "video/x-matroska",
  mov: "video/quicktime",
  mp4: "video/mp4",
  webm: "video/webm",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

export function gitBlobSha1(bytes: Uint8Array): string {
  return createHash("sha1")
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");
}

function encodeSegments(value: string): string {
  return value.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function validPath(value: string): boolean {
  if (!value || value.length > 1024 || value.includes("\\") || value.includes("\0")) return false;
  if (/[\u0000-\u001f\u007f]/.test(value) || value.startsWith("/")) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function exactTupleQuery(request: Request): { owner: string; repo: string; path: string } {
  const url = new URL(request.url);
  for (const key of ["owner", "repo", "path"]) {
    const values = url.searchParams.getAll(key);
    if (values.length !== 1) throw new ApiFailure(400, "BAD_REQUEST", `The ${key} query parameter must occur exactly once.`);
  }
  for (const key of [...url.searchParams.keys()]) {
    if (key !== "owner" && key !== "repo" && key !== "path") {
      throw new ApiFailure(400, "BAD_REQUEST", "The public content query contains an unsupported parameter.");
    }
  }
  const owner = url.searchParams.get("owner") as string;
  const repo = url.searchParams.get("repo") as string;
  const path = url.searchParams.get("path") as string;
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo) || !validPath(path)) {
    throw new ApiFailure(400, "BAD_REQUEST", "The public content query is invalid.");
  }
  return { owner, repo, path };
}

async function resolveIndexedFile(owner: string, repo: string, path: string): Promise<{
  repository: PublicRepositoryRecord;
  file: PublicFileRecord;
}> {
  const repositories = await getPublicRepositoryIndex();
  const repository = repositories.entries[`${owner}/${repo}`];
  if (
    !repository
    || repository.owner !== owner
    || repository.repoName !== repo
  ) throw new ApiFailure(404, "NOT_FOUND", "The indexed repository or file was not found.");

  const tree = await getPublicTreeIndex(repository.classOrStream);
  const file = tree.entries[`${owner}/${repo}/${path}`];
  if (
    !file
    || file.repository !== `${owner}/${repo}`
    || file.filePath !== path
  ) throw new ApiFailure(404, "NOT_FOUND", "The indexed repository or file was not found.");
  if (typeof file.fileSha !== "string" || !SHA1_PATTERN.test(file.fileSha)) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The content index is invalid.");
  }
  return { repository, file };
}

export type IndexedPublicMdxFile = {
  owner: string;
  repo: string;
  path: string;
  repository: PublicRepositoryRecord;
  file: PublicFileRecord;
};

export async function resolveIndexedPublicMdxFile(request: Request): Promise<IndexedPublicMdxFile> {
  const { owner, repo, path } = exactTupleQuery(request);
  if (!/\.mdx$/i.test(path)) {
    throw new ApiFailure(415, "UNSUPPORTED_MEDIA_TYPE", "The indexed file is not an MDX document.");
  }
  const { repository, file } = await resolveIndexedFile(owner, repo, path);
  return { owner, repo, path, repository, file };
}

function sourceUrl(repository: PublicRepositoryRecord, file: PublicFileRecord): string {
  const commit = file.commitSha ?? repository.commitSha;
  const ref = commit ?? file.branch;
  const url = `https://raw.githubusercontent.com/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repoName)}/${encodeSegments(ref)}/${encodeSegments(file.filePath)}`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content source is invalid.");
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "raw.githubusercontent.com") {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content source is invalid.");
  }
  return parsed.toString();
}

async function readBounded(response: Response, maximum: number, timeoutLabel: string): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    if (!/^(0|[1-9]\d*)$/.test(declared) || Number(declared) > maximum) {
      throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", `${timeoutLabel} exceeds the size limit.`);
    }
  }
  if (!response.body) throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content source returned an empty response.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maximum) {
        await reader.cancel();
        throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", `${timeoutLabel} exceeds the size limit.`);
      }
      chunks.push(value);
    }
  } catch (error) {
    try { await reader.cancel(); } catch {}
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content source returned an invalid response.");
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function fetchRaw(
  repository: PublicRepositoryRecord,
  file: PublicFileRecord,
  maximum: number,
  timeoutMs: number,
  timeoutLabel: string,
): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetch(sourceUrl(repository, file), {
      headers: { Accept: "application/octet-stream", "User-Agent": "NoteBooks-Backend-v1" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content source could not be reached.");
  }
  if (response.status === 404) throw new ApiFailure(404, "NOT_FOUND", "The indexed content is no longer available upstream.");
  if (!response.ok) throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content source returned an invalid response.");
  const bytes = await readBounded(response, maximum, timeoutLabel);
  if (gitBlobSha1(bytes) !== file.fileSha) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The indexed content did not match its Git blob SHA-1.");
  }
  return bytes;
}

export async function fetchIndexedPublicMdxSource(
  indexed: IndexedPublicMdxFile,
): Promise<string> {
  const bytes = await fetchRaw(indexed.repository, indexed.file, TEXT_LIMIT, UPSTREAM_TIMEOUT_MS.publicText, "The indexed MDX source");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The indexed MDX source is not valid UTF-8.");
  }
}

function parseIfNoneMatch(request: Request, etag: string): boolean {
  const value = request.headers.get("if-none-match");
  if (!value) return false;
  const candidates = value.split(",").map((tag) => tag.trim());
  return candidates.includes("*")
    || candidates.includes(etag)
    || candidates.includes(etag.slice(1, -1))
    || candidates.includes(`W/${etag}`);
}

function textType(path: string, mdxStyledRendering: boolean): string | null {
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  if (extension === "html") return mdxStyledRendering ? "text/html; charset=utf-8" : null;
  if (extension === "md" || extension === "markdown" || extension === "mdx") return "text/markdown; charset=utf-8";
  if (["txt", "text", "csv", "json", "xml", "yaml", "yml"].includes(extension)) return "text/plain; charset=utf-8";
  return null;
}

export async function getIndexedPublicText(request: Request): Promise<Response> {
  validateConditionalHeader(request);
  const { owner, repo, path } = exactTupleQuery(request);
  const { repository, file } = await resolveIndexedFile(owner, repo, path);
  const contentType = textType(path, repository.mdxStyledRendering);
  if (!contentType) throw new ApiFailure(415, "UNSUPPORTED_MEDIA_TYPE", "The indexed file type is not supported.");
  const maximum = /\.html$/i.test(path) ? HTML_LIMIT : TEXT_LIMIT;
  const bytes = await fetchRaw(repository, file, maximum, UPSTREAM_TIMEOUT_MS.publicText, "The indexed text");
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The indexed content is not valid UTF-8.");
  }
  const digest = sha256(bytes);
  const etag = `"sha256:${digest}"`;
  const headers = new Headers({
    "Cache-Control": PUBLIC_CACHE_CONTROL,
    "Content-Type": contentType,
    "Content-Length": String(bytes.byteLength),
    ETag: etag,
    "X-Content-SHA256": digest,
    "X-File-SHA": file.fileSha,
    "X-Repository": `${repository.owner}/${repository.repoName}`,
    "X-Repository-Branch": file.branch,
    "X-Content-Type-Options": "nosniff",
  });
  const commit = file.commitSha ?? repository.commitSha;
  if (commit) headers.set("X-Repository-Commit-SHA", commit);
  if (parseIfNoneMatch(request, etag)) return new Response(null, { status: 304, headers });
  return new Response(toArrayBuffer(bytes), { status: 200, headers });
}

export function mediaTypeForPath(path: string): string | null {
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return MEDIA_TYPES[extension] ?? null;
}

export type ByteRange = {
  kind: "range";
  start: number;
  end: number;
} | { kind: "unsatisfiable" };

export function parseByteRange(value: string | null, size: number): ByteRange | null {
  if (!value || value.length > 128 || !Number.isSafeInteger(size) || size < 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (size === 0) return { kind: "unsatisfiable" };
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "unsatisfiable" };
    return { kind: "range", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd)) return null;
  if (start >= size) return { kind: "unsatisfiable" };
  if (start > requestedEnd) return null;
  return { kind: "range", start, end: Math.min(requestedEnd, size - 1) };
}

function parseLfsPointer(bytes: Uint8Array): { oid: string; size: number } | null {
  let pointer: string;
  try { pointer = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return null; }
  const match = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid sha256:([a-f0-9]{64})\r?\nsize (\d+)(?:\r?\n)?$/.exec(pointer);
  if (!match) return null;
  const size = Number(match[2]);
  return Number.isSafeInteger(size) && size >= 0 ? { oid: match[1].toLowerCase(), size } : null;
}

function resemblesLfsPointer(bytes: Uint8Array): boolean {
  const firstLine = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.byteLength, 256))).split(/\r?\n/, 1)[0];
  return /^version\s+https:\/\/git-lfs\.github\.com\//i.test(firstLine);
}

function mediaDisposition(contentType: string): "inline" | "attachment" {
  return contentType.startsWith("application/") && contentType !== "application/pdf" ? "attachment" : "inline";
}

function lfsUrl(repository: PublicRepositoryRecord, file: PublicFileRecord, oid: string): string {
  const branch = file.branch;
  const url = new URL(
    `https://media.githubusercontent.com/media/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repoName)}/refs/heads/${encodeSegments(branch)}/${encodeSegments(file.filePath)}`,
  );
  url.searchParams.set("sha", oid);
  if (url.protocol !== "https:" || url.hostname !== "media.githubusercontent.com") {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The media source is invalid.");
  }
  return url.toString();
}

async function fetchLfsObject(
  repository: PublicRepositoryRecord,
  file: PublicFileRecord,
  pointer: { oid: string; size: number },
  range: ByteRange | null,
): Promise<{ path: string; sha256: string; size: number }> {
  const headers: HeadersInit = {
    Accept: "application/octet-stream",
    "User-Agent": "NoteBooks-Backend-v1",
  };
  if (range?.kind === "range") {
    (headers as Record<string, string>).Range = `bytes=${range.start}-${range.end}`;
  }
  let response: Response;
  try {
    response = await fetch(lfsUrl(repository, file, pointer.oid), {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS.publicIndex),
    });
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The media source could not be reached.");
  }
  if (!response.ok) throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The media source returned an invalid response.");

  const upstreamEtag = response.headers.get("etag");
  const etagMatch = upstreamEtag && /^(?:"([a-f0-9]{64})"|([a-f0-9]{64}))$/.exec(upstreamEtag);
  if ((etagMatch?.[1] ?? etagMatch?.[2]) !== pointer.oid) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The large media did not match the LFS pointer.");
  }

  if (range?.kind === "range") {
    const contentRange = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
    const rawLength = response.headers.get("content-length");
    const length = Number(rawLength);
    if (
      response.status !== 206
      || !contentRange
      || Number(contentRange[1]) !== range.start
      || Number(contentRange[2]) !== range.end
      || Number(contentRange[3]) !== pointer.size
      || !rawLength
      || !/^(0|[1-9]\d*)$/.test(rawLength)
      || !Number.isSafeInteger(length)
      || length !== range.end - range.start + 1
    ) throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The large media range did not match the LFS pointer.");
    return spoolLfsResponse(response, length);
  }

  const rawLength = response.headers.get("content-length");
  const length = Number(rawLength);
  if (
    response.status !== 200
    || !rawLength
    || !/^(0|[1-9]\d*)$/.test(rawLength)
    || !Number.isSafeInteger(length)
    || length !== pointer.size
  ) throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The large media length did not match the LFS pointer.");
  if (!response.body) throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The media source returned an empty response.");

  const object = await spoolLfsResponse(response, pointer.size, pointer.oid);
  return object;
}

async function spoolLfsResponse(
  response: Response,
  expectedSize: number,
  expectedSha256?: string,
): Promise<{ path: string; sha256: string; size: number }> {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || !response.body) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The large media response metadata is invalid.");
  }
  const directory = await mkdtemp(join(tmpdir(), "notebooks-public-media-"));
  const path = join(directory, "verified-object");
  let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
  const reader = response.body.getReader();
  const hash = createHash("sha256");
  let written = 0;
  try {
    fileHandle = await open(path, "wx", 0o600);
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > expectedSize - written) {
        throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The large media exceeded its declared size.");
      }
      hash.update(value);
      let offset = 0;
      while (offset < value.byteLength) {
        const result = await fileHandle.write(value, offset, value.byteLength - offset, written + offset);
        if (result.bytesWritten <= 0) {
          throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The large media could not be spooled.");
        }
        offset += result.bytesWritten;
      }
      written += value.byteLength;
    }
    const digest = hash.digest("hex");
    if (written !== expectedSize || (expectedSha256 !== undefined && digest !== expectedSha256)) {
      throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The large media did not match its verified metadata.");
    }
    await fileHandle.close();
    fileHandle = undefined;
    return { path, sha256: digest, size: written };
  } catch (error) {
    try { await reader.cancel(); } catch {}
    if (fileHandle) {
      try { await fileHandle.close(); } catch {}
    }
    try { await rm(directory, { recursive: true, force: true }); } catch {}
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The large media could not be verified.");
  } finally {
    reader.releaseLock();
  }
}

async function streamVerifiedSpool(spool: { path: string }): Promise<ReadableStream<Uint8Array>> {
  const source = Readable.toWeb(createReadStream(spool.path)) as ReadableStream<Uint8Array>;
  const reader = source.getReader();
  const directory = dirname(spool.path);
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => {
    cleanupPromise ??= rm(directory, { recursive: true, force: true });
    return cleanupPromise;
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          await cleanup();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        await cleanup();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        await cleanup();
      }
    },
  });
}

function matchesIfRange(request: Request, etag: string): boolean {
  const value = request.headers.get("if-range");
  return value === null || value === etag;
}

function matchesIfNone(request: Request, etag: string): boolean {
  const value = request.headers.get("if-none-match");
  if (!value) return false;
  return value.split(",").some((tag) => {
    const candidate = tag.trim();
    return candidate === "*" || candidate === etag || candidate === etag.slice(1, -1) || candidate === `W/${etag}`;
  });
}

export async function getIndexedPublicMedia(request: Request, head = false): Promise<Response> {
  validateConditionalHeader(request);
  const rangeHeader = request.headers.get("range");
  if (rangeHeader !== null && rangeHeader.length > 128) {
    throw new ApiFailure(400, "BAD_REQUEST", "The Range header is too long.");
  }
  const ifRange = request.headers.get("if-range");
  if (ifRange !== null && ifRange.length > 512) {
    throw new ApiFailure(400, "BAD_REQUEST", "The If-Range header is too long.");
  }
  const { owner, repo, path } = exactTupleQuery(request);
  const { repository, file } = await resolveIndexedFile(owner, repo, path);
  const contentType = mediaTypeForPath(path);
  if (!contentType) throw new ApiFailure(415, "UNSUPPORTED_MEDIA_TYPE", "The indexed file type is not supported.");

  const raw = await fetchRaw(repository, file, MEDIA_LIMIT, UPSTREAM_TIMEOUT_MS.publicMedia, "The indexed media");
  const lfs = parseLfsPointer(raw);
  if (!lfs && resemblesLfsPointer(raw)) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The Git LFS pointer is malformed.");
  }

  let completeSha256: string;
  let completeSize: number;
  let lfsRangeResponse: { path: string; sha256: string; size: number } | null = null;

  if (lfs) {
    completeSha256 = lfs.oid;
    completeSize = lfs.size;
  } else {
    completeSha256 = sha256(raw);
    completeSize = raw.byteLength;
  }

  const etag = `"sha256:${completeSha256}"`;
  const baseHeaders = new Headers({
    "Cache-Control": PUBLIC_CACHE_CONTROL,
    "Content-Type": contentType,
    ETag: etag,
    "X-Content-SHA256": completeSha256,
    "X-File-SHA": file.fileSha,
    "X-Repository": `${repository.owner}/${repository.repoName}`,
    "Accept-Ranges": "bytes",
    "Content-Length": String(completeSize),
    "Content-Disposition": mediaDisposition(contentType),
    "X-Content-Type-Options": "nosniff",
  });
  if (matchesIfNone(request, etag)) return new Response(null, { status: 304, headers: baseHeaders });

  if (head) return new Response(null, { status: 200, headers: baseHeaders });

  if (lfs) {
    let range: ByteRange | null = null;
    if (matchesIfRange(request, etag) && rangeHeader !== null) range = parseByteRange(rangeHeader, completeSize);
    if (range?.kind === "unsatisfiable") {
      throw new ApiFailure(416, "BAD_REQUEST", "The requested byte range is not satisfiable.", {
        ETag: etag,
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes */${completeSize}`,
      });
    }
    if (range?.kind === "range") {
      lfsRangeResponse = await fetchLfsObject(repository, file, lfs, range);
      baseHeaders.set("Content-Range", `bytes ${range.start}-${range.end}/${completeSize}`);
      baseHeaders.set("Content-Length", String(lfsRangeResponse.size));
      baseHeaders.set("X-Content-SHA256", lfsRangeResponse.sha256);
      return new Response(await streamVerifiedSpool(lfsRangeResponse), { status: 206, headers: baseHeaders });
    }
    const full = await fetchLfsObject(repository, file, lfs, null);
    baseHeaders.set("X-Content-SHA256", full.sha256);
    return new Response(await streamVerifiedSpool(full), { status: 200, headers: baseHeaders });
  }

  let range: ByteRange | null = null;
  if (matchesIfRange(request, etag) && rangeHeader !== null) range = parseByteRange(rangeHeader, completeSize);
  if (range?.kind === "unsatisfiable") {
    throw new ApiFailure(416, "BAD_REQUEST", "The requested byte range is not satisfiable.", {
      ETag: etag,
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes */${completeSize}`,
    });
  }
  if (range?.kind === "range") {
    const selected = raw.subarray(range.start, range.end + 1);
    baseHeaders.set("Content-Range", `bytes ${range.start}-${range.end}/${completeSize}`);
    baseHeaders.set("Content-Length", String(selected.byteLength));
    baseHeaders.set("X-Content-SHA256", sha256(selected));
    return new Response(toArrayBuffer(selected), { status: 206, headers: baseHeaders });
  }
  baseHeaders.set("X-Content-SHA256", completeSha256);
  return new Response(toArrayBuffer(raw), { status: 200, headers: baseHeaders });
}
