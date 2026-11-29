import { randomUUID } from "node:crypto";

export type ApiErrorCode =
  | "BAD_REQUEST"
  | "NOT_FOUND"
  | "PAYLOAD_TOO_LARGE"
  | "UPSTREAM_UNVERIFIED"
  | "SERVICE_UNAVAILABLE";

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ApiFailure";
  }
}

export function errorResponse(error: unknown): Response {
  const failure = error instanceof ApiFailure
    ? error
    : new ApiFailure(503, "SERVICE_UNAVAILABLE", "The service is temporarily unavailable.");

  return Response.json(
    {
      error: {
        code: failure.code,
        message: failure.message,
        requestId: randomUUID(),
      },
    },
    {
      status: failure.status,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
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
