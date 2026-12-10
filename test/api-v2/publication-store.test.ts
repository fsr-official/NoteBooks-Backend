import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  result: { data: null as unknown, error: null as unknown },
  from: vi.fn(),
  rpc: vi.fn(),
  query: {
    select: vi.fn(),
    eq: vi.fn(),
    order: vi.fn(),
    maybeSingle: vi.fn(),
  },
}));

vi.mock("@/lib/auth/supabase-clients", () => ({
  getSupabaseServiceClient: () => ({ from: state.from, rpc: state.rpc }),
}));

import {
  applyRepositoryUpdate,
  getRepositoryByFullName,
  getRepositoryBySubjectPath,
  getRepositoryHead,
  getRepositorySecretCandidates,
} from "@/lib/api-v2/publication-store";
import { encryptCallbackSecret } from "@/lib/api-v2/secret-crypto";

const REPOSITORY_ROW = {
  id: "11111111-1111-4111-8111-111111111111",
  subject_path: "science",
  repository: "fsr-science/NCERT-Science",
  default_branch: "main",
  manifest_path: "build/files.json",
  allowed_workflow_id: "publish-content.yml",
  active: true,
};

function stubSelect(result: unknown) {
  state.query.select.mockReturnValue(state.query);
  state.query.eq.mockReturnValue(state.query);
  state.query.order.mockReturnValue(state.query);
  state.query.maybeSingle.mockResolvedValue({ data: result, error: null });
  state.from.mockReturnValue(state.query);
}

beforeEach(() => {
  vi.clearAllMocks();
  state.from.mockReset();
  state.rpc.mockReset();
});

describe("repository registry", () => {
  it("resolves a repository by its full name", async () => {
    stubSelect(REPOSITORY_ROW);
    const repository = await getRepositoryByFullName("fsr-science/NCERT-Science");

    expect(repository?.id).toBe(REPOSITORY_ROW.id);
    expect(repository?.subjectPath).toBe("science");
    expect(repository?.manifestPath).toBe("build/files.json");
    expect(state.query.eq).toHaveBeenCalledWith("repository", "fsr-science/NCERT-Science");
  });

  it("resolves a repository by its subject path", async () => {
    stubSelect(REPOSITORY_ROW);
    const repository = await getRepositoryBySubjectPath("science");

    expect(repository?.repository).toBe("fsr-science/NCERT-Science");
    expect(state.query.eq).toHaveBeenCalledWith("subject_path", "science");
  });

  it("rejects a malformed repository name without querying", async () => {
    expect(await getRepositoryByFullName("not-a-repository")).toBeNull();
    expect(state.from).not.toHaveBeenCalled();
  });

  it("fails closed when the registry row cannot be read", async () => {
    state.query.select.mockReturnValue(state.query);
    state.query.eq.mockReturnValue(state.query);
    state.query.maybeSingle.mockResolvedValue({ data: null, error: { message: "boom" } });
    state.from.mockReturnValue(state.query);

    await expect(getRepositoryByFullName("fsr-science/NCERT-Science")).rejects.toThrow();
  });
});

describe("callback secrets", () => {
  const masterKey = Buffer.alloc(32, 7);

  function stubSecretRows(rows: unknown[]) {
    state.query.select.mockReturnValue(state.query);
    state.query.eq.mockReturnValue(state.query);
    state.query.order.mockResolvedValue({ data: rows, error: null });
    state.from.mockReturnValue(state.query);
  }

  function storedRow(secret: string, keyVersion: number, role: "current" | "previous" = "current") {
    const encrypted = encryptCallbackSecret(secret, masterKey, keyVersion);
    return {
      role,
      ciphertext: encrypted.ciphertext.toString("base64"),
      iv: encrypted.iv.toString("base64"),
      auth_tag: encrypted.authTag.toString("base64"),
      key_version: keyVersion,
    };
  }

  it("decrypts the current and previous secrets", async () => {
    stubSecretRows([
      storedRow("current-secret", 1),
      storedRow("previous-secret", 1, "previous"),
    ]);

    const candidates = await getRepositorySecretCandidates(REPOSITORY_ROW.id, masterKey, 1);

    expect(candidates.secrets).toEqual(["current-secret", "previous-secret"]);
    expect(candidates.otherKeyVersionCount).toBe(0);
  });

  it("never uses a secret stored under another key version", async () => {
    stubSecretRows([
      storedRow("current-secret", 1),
      storedRow("rotated-secret", 2, "previous"),
    ]);

    const candidates = await getRepositorySecretCandidates(REPOSITORY_ROW.id, masterKey, 1);

    expect(candidates.secrets).toEqual(["current-secret"]);
    expect(candidates.otherKeyVersionCount).toBe(1);
  });

  it("fails closed when a stored secret cannot be decrypted", async () => {
    stubSecretRows([
      {
        role: "current",
        ciphertext: Buffer.from("ciphertext-current", "utf8").toString("base64"),
        iv: Buffer.alloc(12, 1).toString("base64"),
        auth_tag: Buffer.alloc(16, 2).toString("base64"),
        key_version: 1,
      },
    ]);

    await expect(getRepositorySecretCandidates(REPOSITORY_ROW.id, masterKey, 1)).rejects.toThrow();
  });
});

describe("repository head", () => {
  it("reads the published head", async () => {
    stubSelect({
      commit_sha: "0123456789abcdef0123456789abcdef01234567",
      branch: "main",
      run_id: "100",
      run_attempt: 1,
      source: "push",
      updated_at: "2026-12-08T00:00:00.000Z",
    });

    const head = await getRepositoryHead(REPOSITORY_ROW.id);

    expect(head?.commitSha).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(head?.runId).toBe("100");
    expect(head?.runAttempt).toBe(1);
  });

  it("returns null when nothing is published yet", async () => {
    stubSelect(null);
    expect(await getRepositoryHead(REPOSITORY_ROW.id)).toBeNull();
  });
});

describe("atomic update", () => {
  it("returns the outcome the database decided", async () => {
    state.rpc.mockResolvedValue({ data: "updated", error: null });

    const outcome = await applyRepositoryUpdate({
      repositoryId: REPOSITORY_ROW.id,
      branch: "main",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      runId: "100",
      runAttempt: 1,
      source: "push",
      deliveryKey: "a".repeat(64),
    });

    expect(outcome).toBe("updated");
    expect(state.rpc).toHaveBeenCalledWith("apply_repository_update", {
      p_repository_id: REPOSITORY_ROW.id,
      p_branch: "main",
      p_commit_sha: "0123456789abcdef0123456789abcdef01234567",
      p_run_id: "100",
      p_run_attempt: 1,
      p_source: "push",
      p_delivery_key: "a".repeat(64),
    });
  });

  it("passes the run id as a string so large run ids keep their precision", async () => {
    state.rpc.mockResolvedValue({ data: "updated", error: null });

    await applyRepositoryUpdate({
      repositoryId: REPOSITORY_ROW.id,
      branch: "main",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      runId: "99999999999999999999999999999999",
      runAttempt: 1,
      source: "push",
      deliveryKey: "b".repeat(64),
    });

    const [, parameters] = state.rpc.mock.calls[0];
    expect(parameters.p_run_id).toBe("99999999999999999999999999999999");
  });

  it("fails closed on a database error", async () => {
    state.rpc.mockResolvedValue({ data: null, error: { message: "boom" } });
    await expect(applyRepositoryUpdate({
      repositoryId: REPOSITORY_ROW.id,
      branch: "main",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      runId: "100",
      runAttempt: 1,
      source: "push",
      deliveryKey: "c".repeat(64),
    })).rejects.toThrow();
  });

  it("answers a rejected parameter as a client error", async () => {
    state.rpc.mockResolvedValue({ data: null, error: { code: "22023", message: "boom" } });
    await expect(applyRepositoryUpdate({
      repositoryId: REPOSITORY_ROW.id,
      branch: "main",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      runId: "100",
      runAttempt: 1,
      source: "push",
      deliveryKey: "c".repeat(64),
    })).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
  });

  it("fails closed on an unknown outcome", async () => {
    state.rpc.mockResolvedValue({ data: "moved", error: null });
    await expect(applyRepositoryUpdate({
      repositoryId: REPOSITORY_ROW.id,
      branch: "main",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      runId: "100",
      runAttempt: 1,
      source: "push",
      deliveryKey: "d".repeat(64),
    })).rejects.toThrow();
  });
});
