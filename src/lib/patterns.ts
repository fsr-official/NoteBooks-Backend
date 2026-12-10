/**
 * Central registry of the identifier and header patterns shared across the service.
 *
 * Patterns that only one feature uses stay in that feature. The patterns below are shared or
 * define the public contract, so they are declared once here.
 */

/** Registered client identifiers and API key identifiers. */
export const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
export const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;

/** UUIDs, matched case-insensitively. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Content digests. */
export const SHA256_PATTERN = /^[a-f0-9]{64}$/;

/** Git commit identifiers. */
export const COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;
export const COMMIT_PATTERN = /^[a-f0-9]{40,64}$/;

/** Public catalog identifiers. */
export const PUBLIC_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Account identifiers and the generated form they start from. */
export const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{2,31}$/;
export const GENERATED_ACCOUNT_ID_PATTERN = /^user-[0-9a-f]{12}$/;

/** Application session identifiers. */
export const SESSION_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Semantic versions. */
export const SEMVER_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$/;

/** Entity tags accepted in `If-None-Match`. */
export const ETAG_PATTERN = /^"[\x21\x23-\x7e]*"$/;
export const ETAG_LIST_PATTERN = /^(?:\*|(?:W\/)?"[\x21\x23-\x7e]*")(?:\s*,\s*(?:W\/)?"[\x21\x23-\x7e]*")*$/;

/** Ed25519 public keys in SPKI base64 form and their fingerprints. */
export const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
export const FINGERPRINT_PATTERN = /^sha256:[a-f0-9]{64}$/;
