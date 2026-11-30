import "server-only";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { ApiFailure } from "@/lib/api-v1/errors";

let serviceClient: SupabaseClient | null = null;
let authClient: SupabaseClient | null = null;

export function getSupabaseBaseUrl(): string {
  const value = process.env.SUPABASE_URL?.trim();
  if (!value) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Authentication is unavailable.");
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Authentication is unavailable.");
  }

  const localHost = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(localHost && url.protocol === "http:"))
    || url.username
    || url.password
    || url.pathname !== "/"
    || url.search
    || url.hash
  ) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Authentication is unavailable.");
  }

  return url.origin;
}

function authOptions() {
  return {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  };
}

export function getSupabaseServiceClient(): SupabaseClient {
  if (serviceClient) return serviceClient;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!key) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The registry is unavailable.");
  }

  try {
    serviceClient = createClient(getSupabaseBaseUrl(), key, authOptions());
    return serviceClient;
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The registry is unavailable.");
  }
}

export function getSupabaseAuthClient(): SupabaseClient {
  if (authClient) return authClient;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!key) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Authentication is unavailable.");
  }

  try {
    authClient = createClient(getSupabaseBaseUrl(), key, authOptions());
    return authClient;
  } catch {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Authentication is unavailable.");
  }
}
