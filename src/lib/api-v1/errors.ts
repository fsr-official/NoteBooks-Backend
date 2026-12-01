import { randomUUID } from "node:crypto";

export type ApiErrorCode =
  | "BAD_REQUEST"
  | "FORBIDDEN"
  | "CONFLICT"
  | "NOT_FOUND"
  | "PRECONDITION_FAILED"
  | "PRECONDITION_REQUIRED"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "VALIDATION_FAILED"
  | "RATE_LIMITED"
  | "UNAUTHORIZED"
  | "UNAUTHENTICATED"
  | "UPSTREAM_UNVERIFIED"
  | "SERVICE_UNAVAILABLE";

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly headers?: HeadersInit,
    readonly details?: Array<{ field: string; code: string; message?: string }>,
  ) {
    super(message);
    this.name = "ApiFailure";
  }
}

export function errorResponse(error: unknown): Response {
  const failure = error instanceof ApiFailure
    ? error
    : new ApiFailure(503, "SERVICE_UNAVAILABLE", "The service is temporarily unavailable.");
  const code = failure.code === "UNAUTHORIZED" ? "UNAUTHENTICATED" : failure.code;
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  if (failure.headers) {
    new Headers(failure.headers).forEach((value, name) => headers.set(name, value));
  }

  return Response.json(
    {
      error: {
        code,
        message: failure.message,
        requestId: randomUUID(),
        ...(failure.details ? { details: failure.details.slice(0, 20) } : {}),
      },
    },
    {
      status: failure.status,
      headers,
    },
  );
}

export async function withApiErrors(operation: () => Promise<Response>): Promise<Response> {
  try {
    return await operation();
  } catch (error) {
    return errorResponse(error);
  }
}

export async function readJsonBody(
  request: Request,
  maximumBytes: number,
  expectedMediaType: "application/json" | "application/merge-patch+json" = "application/json",
): Promise<unknown> {
  const contentType = request.headers.get("content-type");
  const mediaTypePattern = expectedMediaType === "application/json"
    ? /^application\/json(?:\s*;|$)/i
    : /^application\/merge-patch\+json(?:\s*;|$)/i;
  if (!contentType || !mediaTypePattern.test(contentType)) {
    throw new ApiFailure(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "A JSON request body is required.",
    );
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^(0|[1-9]\d*)$/.test(contentLength)) {
      throw new ApiFailure(400, "BAD_REQUEST", "The Content-Length header is invalid.");
    }
    if (Number(contentLength) > maximumBytes) {
      throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The request body is too large.");
    }
  }

  const reader = request.body?.getReader();
  if (!reader) throw new ApiFailure(400, "BAD_REQUEST", "A JSON request body is required.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maximumBytes) {
        await reader.cancel();
        throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The request body is too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiFailure(400, "BAD_REQUEST", "The JSON request body is malformed.");
  }
}
