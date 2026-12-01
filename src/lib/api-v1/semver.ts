const SEMVER_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$/;

export function isSemVer(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= 64
    && SEMVER_PATTERN.test(value);
}
