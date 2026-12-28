"use server";

import { parseRepositoryCreate, createRepository, rotateRepository, revokeRepository } from "@/lib/api-v1/admin-repositories";
import { revalidatePath } from "next/cache";

export type RepoActionState = {
  ok: boolean;
  error?: string;
  secret?: string;
  repo?: unknown;
};

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export async function registerRepo(
  _prevState: RepoActionState,
  formData: FormData,
): Promise<RepoActionState> {
  const name = String(formData.get("name") ?? "").trim();
  const repoPath = String(formData.get("repo_path") ?? "").trim();
  const branch = String(formData.get("branch") ?? "main").trim() || "main";
  try {
    const input = parseRepositoryCreate({ name, repo_path: repoPath, branch });
    const { repo, secret } = await createRepository(input, "admin");
    revalidatePath("/admin");
    return { ok: true, secret, repo };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export async function rotateRepo(
  _prevState: RepoActionState,
  formData: FormData,
): Promise<RepoActionState> {
  const id = String(formData.get("id") ?? "").trim();
  if (!id) return { ok: false, error: "Missing repository id." };
  try {
    const updated = await rotateRepository(id);
    revalidatePath("/admin");
    return { ok: true, secret: updated.secret, repo: updated };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export async function revokeRepo(
  _prevState: RepoActionState,
  formData: FormData,
): Promise<RepoActionState> {
  const id = String(formData.get("id") ?? "").trim();
  if (!id) return { ok: false, error: "Missing repository id." };
  try {
    await revokeRepository(id);
    revalidatePath("/admin");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}
