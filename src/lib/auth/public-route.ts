import "server-only";

import { ApiFailure, withApiErrors } from "@/lib/api-v1/errors";
import { CLIENT_ID_PATTERN } from "@/lib/patterns";
import { recordApiTelemetry } from "@/lib/api-v1/telemetry";
import { recordAuthFailure } from "./audit";
import { withCors } from "./cors";
import { enforceClientAndIpRateLimits } from "./rate-limit";
import { verifyServerRequestSignature } from "./request-signature";
import { getRegisteredClient } from "./registry";
import type { ApiClientRecord, ClientScope } from "./types";


function unauthorized(): ApiFailure {
  return new ApiFailure(401, "UNAUTHORIZED", "The client request could not be authenticated.");
}

export async function requireApiClient(
  request: Request,
  requiredScopes: ClientScope[],
): Promise<ApiClientRecord> {
  try {
    const clientId = request.headers.get("x-client-id");
    if (!clientId || !CLIENT_ID_PATTERN.test(clientId)) throw unauthorized();
    const client = await getRegisteredClient(clientId);
    if (!client || !client.enabled) throw unauthorized();
    if (requiredScopes.some((scope) => !client.scopes.includes(scope))) {
      throw new ApiFailure(403, "FORBIDDEN", "The client is not authorized for this resource.");
    }
    await enforceClientAndIpRateLimits(request, client);
    if (client.type === "first-party-server") {
      await verifyServerRequestSignature(request, client.id);
    }
    return client;
  } catch (error) {
    if (error instanceof ApiFailure && (error.status === 401 || error.status === 403)) {
      await recordAuthFailure(request, error);
    }
    throw error;
  }
}

export async function withClientAuthentication(
  request: Request,
  requiredScopes: ClientScope[],
  operation: (client: ApiClientRecord) => Promise<Response>,
): Promise<Response> {
  return withCors(request, async () => {
    let authenticatedClientId: string | null = null;
    return withApiErrors(async () => {
      const response = await withApiErrors(async () => {
        const client = await requireApiClient(request, requiredScopes);
        authenticatedClientId = client.id;
        return operation(client);
      });
      await recordApiTelemetry(request, response, authenticatedClientId);
      return response;
    });
  });
}

export function withPublicClient(
  request: Request,
  requiredScopes: ClientScope[],
  operation: () => Promise<Response>,
): Promise<Response> {
  return withClientAuthentication(request, requiredScopes, () => operation());
}
