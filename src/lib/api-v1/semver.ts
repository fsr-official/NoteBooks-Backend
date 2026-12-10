
import { SEMVER_PATTERN as CENTRAL_SEMVER_PATTERN } from "@/lib/patterns";

const SEMVER_PATTERN = CENTRAL_SEMVER_PATTERN;

export function isSemVer(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= 64
    && SEMVER_PATTERN.test(value);
}
