import "server-only";

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import {
  CALLBACK_SECRET_KEY_VERSION_ENV,
  CALLBACK_SECRET_MASTER_KEY_ENV,
} from "./contracts";

/**
 * Encryption of the per-repository callback secrets at rest (D6).
 *
 * The secrets are stored in `api_repository_secrets` as AES-256-GCM ciphertext. The master key
 * exists only in the Backend server environment; it is never sent to the database, never
 * logged, and never returned by an API.
 */

const ALGORITHM = "aes-256-gcm";
const KEY_LENGTH_BYTES = 32;
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;

export type EncryptedSecret = {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  keyVersion: number;
};

function readRequiredInteger(
  environment: Record<string, string | undefined>,
  name: string,
): number {
  const raw = environment[name];
  if (typeof raw !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(raw.trim())) {
    throw new Error(`${name} must be a positive integer.`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

/**
 * Read the master key from the environment.
 *
 * There is no default: a missing or malformed key is a configuration failure, not a licence to
 * store secrets in the clear.
 */
export function readCallbackSecretMasterKey(
  environment: Record<string, string | undefined> = process.env,
): Buffer {
  const raw = environment[CALLBACK_SECRET_MASTER_KEY_ENV];
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`${CALLBACK_SECRET_MASTER_KEY_ENV} must be configured.`);
  }
  const key = Buffer.from(raw.trim(), "base64");
  if (key.byteLength !== KEY_LENGTH_BYTES) {
    throw new Error(`${CALLBACK_SECRET_MASTER_KEY_ENV} must be a base64-encoded 32-byte key.`);
  }
  return key;
}

/** Read the configured master key version. */
export function readCallbackSecretKeyVersion(
  environment: Record<string, string | undefined> = process.env,
): number {
  return readRequiredInteger(environment, CALLBACK_SECRET_KEY_VERSION_ENV);
}

/**
 * Encrypt a callback secret with the master key.
 *
 * A fresh random IV is generated per encryption, so encrypting the same secret twice produces
 * different ciphertext.
 */
export function encryptCallbackSecret(
  plaintext: string,
  masterKey: Buffer,
  keyVersion: number,
): EncryptedSecret {
  if (masterKey.byteLength !== KEY_LENGTH_BYTES) {
    throw new Error("The master key must be 32 bytes.");
  }
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw new Error("The key version must be a positive integer.");
  }
  if (plaintext.length === 0) {
    throw new Error("The secret must not be empty.");
  }

  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv(ALGORITHM, masterKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);

  return {
    ciphertext,
    iv,
    authTag: cipher.getAuthTag(),
    keyVersion,
  };
}

/**
 * Decrypt a stored callback secret.
 *
 * The authentication tag is verified by the cipher, so tampered ciphertext fails to decrypt
 * rather than returning a wrong secret.
 */
export function decryptCallbackSecret(
  encrypted: EncryptedSecret,
  masterKey: Buffer,
): string {
  if (masterKey.byteLength !== KEY_LENGTH_BYTES) {
    throw new Error("The master key must be 32 bytes.");
  }
  if (encrypted.iv.byteLength !== IV_LENGTH_BYTES) {
    throw new Error("The stored IV is invalid.");
  }
  if (encrypted.authTag.byteLength !== AUTH_TAG_LENGTH_BYTES) {
    throw new Error("The stored authentication tag is invalid.");
  }

  const decipher = createDecipheriv(ALGORITHM, masterKey, encrypted.iv);
  decipher.setAuthTag(encrypted.authTag);
  return Buffer.concat([
    decipher.update(encrypted.ciphertext),
    decipher.final(),
  ]).toString("utf8");
}
