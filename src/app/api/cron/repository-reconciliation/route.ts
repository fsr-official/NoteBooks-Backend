import { ApiFailure } from "@/lib/api-v1/errors";
import { handleCorsPreflight } from "@/lib/auth/cors";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";
import { jsonRepresentation } from "@/lib/api-v1/responses";
import { start } from "workflow/api";
import { repositoryUpdateWorkflow } from "@/workflows/repository-update";

export const runtime = "nodejs";

const CRON_SECRET = process.env.CRON_SECRET?.trim();

function verifyCronSecret(request: Request): void {
  if (!CRON_SECRET) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Cron secret not configured");
  }
  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw new ApiFailure(401, "UNAUTHORIZED", "Missing or invalid Authorization header");
  }
  const providedSecret = authHeader.slice("Bearer ".length);
  if (providedSecret !== CRON_SECRET) {
    throw new ApiFailure(401, "UNAUTHORIZED", "Invalid cron secret");
  }
}

export async function POST(request: Request): Promise<Response> {
  verifyCronSecret(request);

  const run = await start(repositoryUpdateWorkflow, []);

  return jsonRepresentation(request, { ok: true, runId: run.runId, message: "Repository reconciliation workflow started" }, "no-store");
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleCorsPreflight(request, ["POST"]);
}
