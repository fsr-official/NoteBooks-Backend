import "server-only";

import { ApiFailure } from "@/lib/api-v1/errors";
import { getSupabaseServiceClient } from "./supabase-clients";

const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;

export type AuditEventType =
  | "auth.failure"
  | "client.created"
  | "client.updated"
  | "client.disabled"
  | "client.enabled"
  | "key.rotated"
  | "key.revoked"
  | "rate-limit.updated"
  | "feature-flags.updated";

export type AuditOutcome = "success" | "denied" | "failure";

export async function writeAuditEvent(event: {
  eventType: AuditEventType;
  actorId: string;
  clientId: string | null;
  targetId: string | null;
  outcome: AuditOutcome;
  requestId?: string | null;
}): Promise<void> {
  const { error } = await getSupabaseServiceClient()
    .from("api_audit_events")
    .insert({
      event_type: event.eventType,
      actor_id: event.actorId,
      client_id: event.clientId,
      target_id: event.targetId,
      outcome: event.outcome,
      request_id: event.requestId ?? null,
    });
  if (error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Security auditing is unavailable.");
  }
}

export async function recordAuthFailure(
  request: Request,
  failure: ApiFailure,
  actorId = "anonymous",
): Promise<void> {
  const rawClientId = request.headers.get("x-client-id");
  const rawKeyId = request.headers.get("x-request-key-id");
  const clientId = rawClientId && CLIENT_ID_PATTERN.test(rawClientId) ? rawClientId : null;
  const targetId = rawKeyId && KEY_ID_PATTERN.test(rawKeyId) ? rawKeyId : null;

  await writeAuditEvent({
    eventType: "auth.failure",
    actorId,
    clientId,
    targetId,
    outcome: failure.status === 401 || failure.status === 403 ? "denied" : "failure",
  });
}
