import { describe, expect, it } from "vitest";
import {
  CALLBACK_SECRET_KEY_VERSION_ENV,
  CALLBACK_SECRET_MASTER_KEY_ENV,
  computeDeliveryKey,
} from "@/lib/api-v2/contracts";
import {
  decryptCallbackSecret,
  encryptCallbackSecret,
  readCallbackSecretKeyVersion,
  readCallbackSecretMasterKey,
} from "@/lib/api-v2/secret-crypto";

const MASTER_KEY = Buffer.alloc(32, 7).toString("base64");

describe("callback secret master key", () => {
  it("reads a base64 32-byte master key", () => {
    const key = readCallbackSecretMasterKey({ [CALLBACK_SECRET_MASTER_KEY_ENV]: MASTER_KEY });
    expect(key.byteLength).toBe(32);
  });

  it("refuses a missing, empty, or wrong-sized master key", () => {
    expect(() => readCallbackSecretMasterKey({})).toThrow();
    expect(() => readCallbackSecretMasterKey({ [CALLBACK_SECRET_MASTER_KEY_ENV]: "" })).toThrow();
    expect(() => readCallbackSecretMasterKey({
      [CALLBACK_SECRET_MASTER_KEY_ENV]: Buffer.alloc(16, 7).toString("base64"),
    })).toThrow();
  });

  it("reads a positive key version and refuses anything else", () => {
    expect(readCallbackSecretKeyVersion({ [CALLBACK_SECRET_KEY_VERSION_ENV]: "3" })).toBe(3);
    expect(() => readCallbackSecretKeyVersion({})).toThrow();
    expect(() => readCallbackSecretKeyVersion({ [CALLBACK_SECRET_KEY_VERSION_ENV]: "0" })).toThrow();
    expect(() => readCallbackSecretKeyVersion({ [CALLBACK_SECRET_KEY_VERSION_ENV]: "-1" })).toThrow();
    expect(() => readCallbackSecretKeyVersion({ [CALLBACK_SECRET_KEY_VERSION_ENV]: "one" })).toThrow();
  });
});

describe("callback secret encryption", () => {
  it("round-trips a secret through AES-256-GCM", () => {
    const masterKey = readCallbackSecretMasterKey({ [CALLBACK_SECRET_MASTER_KEY_ENV]: MASTER_KEY });
    const encrypted = encryptCallbackSecret("shared-secret-value", masterKey, 2);

    expect(encrypted.keyVersion).toBe(2);
    expect(encrypted.iv.byteLength).toBe(12);
    expect(encrypted.authTag.byteLength).toBe(16);
    expect(encrypted.ciphertext.toString("utf8")).not.toContain("shared-secret-value");
    expect(decryptCallbackSecret(encrypted, masterKey)).toBe("shared-secret-value");
  });

  it("uses a fresh IV for every encryption", () => {
    const masterKey = readCallbackSecretMasterKey({ [CALLBACK_SECRET_MASTER_KEY_ENV]: MASTER_KEY });
    const first = encryptCallbackSecret("shared-secret-value", masterKey, 1);
    const second = encryptCallbackSecret("shared-secret-value", masterKey, 1);

    expect(first.iv.equals(second.iv)).toBe(false);
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
    expect(decryptCallbackSecret(first, masterKey)).toBe(decryptCallbackSecret(second, masterKey));
  });

  it("refuses to decrypt tampered ciphertext", () => {
    const masterKey = readCallbackSecretMasterKey({ [CALLBACK_SECRET_MASTER_KEY_ENV]: MASTER_KEY });
    const encrypted = encryptCallbackSecret("shared-secret-value", masterKey, 1);
    const tampered = {
      ...encrypted,
      ciphertext: Buffer.concat([encrypted.ciphertext.subarray(0, -1), Buffer.from([0])]),
    };

    expect(() => decryptCallbackSecret(tampered, masterKey)).toThrow();
  });

  it("refuses to decrypt with the wrong master key", () => {
    const masterKey = readCallbackSecretMasterKey({ [CALLBACK_SECRET_MASTER_KEY_ENV]: MASTER_KEY });
    const otherKey = readCallbackSecretMasterKey({
      [CALLBACK_SECRET_MASTER_KEY_ENV]: Buffer.alloc(32, 9).toString("base64"),
    });
    const encrypted = encryptCallbackSecret("shared-secret-value", masterKey, 1);

    expect(() => decryptCallbackSecret(encrypted, otherKey)).toThrow();
  });

  it("refuses an empty secret and an invalid key version", () => {
    const masterKey = readCallbackSecretMasterKey({ [CALLBACK_SECRET_MASTER_KEY_ENV]: MASTER_KEY });
    expect(() => encryptCallbackSecret("", masterKey, 1)).toThrow();
    expect(() => encryptCallbackSecret("secret", masterKey, 0)).toThrow();
    expect(() => encryptCallbackSecret("secret", Buffer.alloc(16), 1)).toThrow();
  });
});

describe("delivery key", () => {
  it("is the SHA-256 of the exact raw body", () => {
    const body = new TextEncoder().encode('{"kind":"content"}');
    expect(computeDeliveryKey(body)).toMatch(/^[a-f0-9]{64}$/);
    expect(computeDeliveryKey(body)).toBe(computeDeliveryKey(new TextEncoder().encode('{"kind":"content"}')));
    expect(computeDeliveryKey(body)).not.toBe(computeDeliveryKey(new TextEncoder().encode('{"kind":"content"} ')));
  });
});
