import { getVersion } from "@/lib/api-v1/routes";

export const runtime = "nodejs";

export function GET(request: Request): Promise<Response> {
  return getVersion(request);
}
