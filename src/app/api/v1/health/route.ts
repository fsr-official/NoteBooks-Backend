import { getHealth } from "@/lib/api-v1/routes";

export const runtime = "nodejs";

export function GET(): Promise<Response> {
  return getHealth();
}
