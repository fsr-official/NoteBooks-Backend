import { ApiFailure, withApiErrors } from "@/lib/api-v1/errors";

const ALLOWED_HEADERS = new Set([
  "authorization",
  "content-type",
  "if-match",
  "if-none-match",
  "if-range",
  "range",
  "x-client-id",
  "x-request-key-id",
  "x-request-nonce",
  "x-request-signature",
  "x-request-timestamp",
]);
const ORIGIN_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]+$/;

function canonicalOrigin(value: string): string | null {
  if (value === "null" || !ORIGIN_PATTERN.test(value)) return null;
  try {
    const url = new URL(value);
    if (
      url.username
      || url.password
      || url.search
      || url.hash
      || (url.protocol === "app:" ? url.pathname !== "" && url.pathname !== "/" : url.pathname !== "/")
    ) return null;
    if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "app:") {
      return null;
    }
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.origin
      : `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

function configuredOrigins(): Set<string> {
  const values = process.env.CORS_ALLOWED_ORIGINS?.split(",").map((value) => value.trim())
    .filter(Boolean) ?? [];
  const origins = new Set<string>();
  for (const value of values) {
    const origin = canonicalOrigin(value);
    if (!origin || origin !== value) {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "CORS is not configured correctly.");
    }
    origins.add(origin);
  }
  return origins;
}

function allowOrigin(request: Request): string | null {
  const requestedOrigin = request.headers.get("origin");
  if (requestedOrigin === null) return null;
  const canonical = canonicalOrigin(requestedOrigin);
  if (!canonical || !configuredOrigins().has(canonical)) {
    throw new ApiFailure(403, "FORBIDDEN", "The request origin is not allowed.");
  }
  return canonical;
}

function vary(headers: Headers, values: string[]): void {
  const current = headers.get("vary")?.split(",").map((value) => value.trim()).filter(Boolean) ?? [];
  for (const value of values) {
    if (!current.some((entry) => entry.toLowerCase() === value.toLowerCase())) current.push(value);
  }
  headers.set("Vary", current.join(", "));
}

function addCorsHeaders(response: Response, origin: string | null, methods: string[] = []): Response {
  const headers = new Headers(response.headers);
  vary(headers, ["Origin"]);
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Headers", [...ALLOWED_HEADERS].join(", "));
    if (methods.length > 0) {
      headers.set("Access-Control-Allow-Methods", [...methods, "OPTIONS"].join(", "));
      headers.set("Access-Control-Max-Age", "600");
      vary(headers, ["Access-Control-Request-Method", "Access-Control-Request-Headers"]);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function withCors(
  request: Request,
  operation: (origin: string | null) => Promise<Response>,
): Promise<Response> {
  let origin: string | null = null;
  const response = await withApiErrors(async () => {
    origin = allowOrigin(request);
    return operation(origin);
  });
  return addCorsHeaders(response, origin);
}

export async function handleCorsPreflight(
  request: Request,
  methods: string[],
): Promise<Response> {
  let origin: string | null = null;
  const response = await withApiErrors(async () => {
    origin = allowOrigin(request);
    if (!origin) {
      throw new ApiFailure(403, "FORBIDDEN", "The request origin is not allowed.");
    }
    const method = request.headers.get("access-control-request-method")?.toUpperCase();
    if (!method || !methods.includes(method)) {
      throw new ApiFailure(403, "FORBIDDEN", "The requested method is not allowed.");
    }
    const requestedHeaders = request.headers.get("access-control-request-headers")
      ?.split(",")
      .map((header) => header.trim().toLowerCase())
      .filter(Boolean) ?? [];
    if (requestedHeaders.some((header) => !ALLOWED_HEADERS.has(header))) {
      throw new ApiFailure(403, "FORBIDDEN", "The requested headers are not allowed.");
    }
    return new Response(null, { status: 204 });
  });
  return addCorsHeaders(response, origin, methods);
}
