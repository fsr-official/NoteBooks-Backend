import "server-only";

import { ApiFailure } from "@/lib/api-v1/errors";
import { getSupabaseServiceClient } from "./supabase-clients";

export async function hasAdminMembership(userId: string): Promise<boolean> {
  let result;
  try {
    result = await getSupabaseServiceClient()
      .from("api_admin_users")
      .select("user_id")
      .eq("user_id", userId)
      .maybeSingle();
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Administrator access is unavailable.");
  }
  if (result.error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Administrator access is unavailable.");
  }
  return result.data !== null && result.data !== undefined;
}
