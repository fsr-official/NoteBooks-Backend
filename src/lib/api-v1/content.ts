import { createHash } from "node:crypto";
import { ApiFailure } from "./errors";
import { cacheVerifiedBytes, readCachedBytes } from "./redis";
import { UPSTREAM_LIMIT_BYTES, UPSTREAM_TIMEOUT_MS } from "@/lib/limits";
import { SHA256_PATTERN } from "@/lib/patterns";
import type { GitHubSource } from "./types";

const MAX_NOTE_BYTES = UPSTREAM_LIMIT_BYTES.note;
const MAX_BUNDLE_BYTES = UPSTREAM_LIMIT_BYTES.bundle;
const MAX_MEDIA_BYTES = UPSTREAM_LIMIT_BYTES.media;

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sourceUrl(source: GitHubSource): string {
  const encodePath = source.path.split("/").map(encodeURIComponent).join("/");
  const url = new URL(
    `/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repository)}/${source.commitSha}/${encodePath}`,
    "https://raw.githubusercontent.com",
  );
  if (url.hostname !== "raw.githubusercontent.com" || url.protocol !== "https:") {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content source is invalid.");
  }
  return url.toString();
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The requested content exceeds the size limit.");
  }
  if (!response.body) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content source returned an empty response.");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The requested content exceeds the size limit.");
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
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content source returned an invalid response.");
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export async function fetchVerifiedContent(
  source: GitHubSource,
  expectedSha256: string,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!SHA256_PATTERN.test(expectedSha256)) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content digest is invalid.");
  }

  const cached = await readCachedBytes(expectedSha256);
  if (cached && sha256(cached) === expectedSha256) return cached;

  let response: Response;
  try {
    response = await fetch(sourceUrl(source), {
      headers: {
        Accept: "application/octet-stream",
        "User-Agent": "NoteBooks-Backend-v1",
      },
      redirect: "error",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS.content),
    });
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content source could not be reached.");
  }

  if (response.status === 404) {
    throw new ApiFailure(404, "NOT_FOUND", "The indexed content is no longer available upstream.");
  }
  if (!response.ok) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content source returned an invalid response.");
  }

  const bytes = await readBoundedBody(response, maxBytes);
  if (sha256(bytes) !== expectedSha256) {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The content did not match its catalog digest.");
  }
  await cacheVerifiedBytes(expectedSha256, bytes);
  return bytes;
}

export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ApiFailure(502, "UPSTREAM_UNVERIFIED", "The indexed content is not valid UTF-8.");
  }
}

export const CONTENT_LIMITS = {
  note: MAX_NOTE_BYTES,
  bundle: MAX_BUNDLE_BYTES,
  media: MAX_MEDIA_BYTES,
} as const;
