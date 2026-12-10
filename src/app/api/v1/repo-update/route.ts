import { handleRepoUpdate } from "@/lib/api-v2/callback";

export const runtime = "nodejs";

/**
 * The signed publication callback.
 *
 * This endpoint is outside the `X-Client-ID` scheme: the caller is a GitHub workflow inside a
 * registered repository, and it is authenticated by the repository signature over the raw
 * body rather than by a registered client. It is also outside the Redis rate-limit lane, so a
 * Redis outage cannot stop a delivery.
 */
export async function POST(request: Request): Promise<Response> {
  return handleRepoUpdate(request);
}
