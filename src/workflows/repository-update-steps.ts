"use step";

import { Octokit } from "@octokit/rest";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";
import { ApiFailure } from "@/lib/api-v1/errors";

const GITHUB_TOKEN = process.env.GITHUB_APP_TOKEN?.trim();
const GITHUB_APP_ID = process.env.GITHUB_APP_ID?.trim();
const GITHUB_APP_PRIVATE_KEY = process.env.GITHUB_APP_PRIVATE_KEY?.trim();

function getOctokit(): Octokit {
  if (!GITHUB_TOKEN) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub token not configured");
  }
  return new Octokit({ auth: GITHUB_TOKEN, userAgent: "NoteBooks-Backend-v1" });
}

export type RepositoryRecord = {
  id: string;
  owner: string;
  repo: string;
  branch: string;
  class_or_stream: string;
  lfs: boolean;
  mdx_styled_rendering: boolean;
  last_synced_commit_sha: string | null;
  last_synced_at: string | null;
};

export type RepositorySyncInput = {
  id: string;
  owner: string;
  repo: string;
  branch: string;
  class_or_stream: string;
  lfs: boolean;
  mdx_styled_rendering: boolean;
  last_synced_commit_sha: string | null;
};

export async function fetchEnabledRepos(): Promise<RepositorySyncInput[]> {
  const supabase = getSupabaseServiceClient();
  const { data, error } = await supabase
    .from("github_repositories")
    .select("id, owner, repo, branch, class_or_stream, lfs, mdx_styled_rendering, last_synced_commit_sha, last_synced_at")
    .eq("is_enabled", true);

  if (error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "Failed to fetch repositories");
  }

  return (data ?? []).map((row) => ({
    id: row.id,
    owner: row.owner,
    repo: row.repo,
    branch: row.branch,
    class_or_stream: row.class_or_stream,
    lfs: row.lfs,
    mdx_styled_rendering: row.mdx_styled_rendering,
    last_synced_commit_sha: row.last_synced_commit_sha,
  }));
}

export async function syncRepositoryCommits(input: RepositorySyncInput): Promise<{ synced: boolean; commitsSynced: number }> {
  const octokit = getOctokit();
  const supabase = getSupabaseServiceClient();

  let lastSha = input.last_synced_commit_sha;
  let commitsSynced = 0;
  let page = 1;
  const perPage = 100;

  while (true) {
    const { data: commits, headers } = await octokit.rest.repos.listCommits({
      owner: input.owner,
      repo: input.repo,
      sha: input.branch,
      per_page: perPage,
      page,
    });

    if (!commits || commits.length === 0) break;

    const newCommits: typeof commits = [];
    for (const commit of commits) {
      if (lastSha && commit.sha === lastSha) break;
      newCommits.push(commit);
    }

    if (newCommits.length === 0) break;

    for (const commit of newCommits) {
      const { data: commitDetail } = await octokit.rest.repos.getCommit({
        owner: input.owner,
        repo: input.repo,
        ref: commit.sha,
      });

      await upsertCommit(supabase, input.id, commitDetail);
      commitsSynced++;
    }

    const linkHeader = headers.link;
    if (!linkHeader || !linkHeader.includes('rel="next"')) break;
    page++;
  }

  if (commitsSynced > 0) {
    const latestCommit = await octokit.rest.repos.listCommits({
      owner: input.owner,
      repo: input.repo,
      sha: input.branch,
      per_page: 1,
    });
    if (latestCommit.data?.[0]?.sha) {
      await supabase
        .from("github_repositories")
        .update({ last_synced_commit_sha: latestCommit.data[0].sha, last_synced_at: new Date().toISOString() })
        .eq("id", input.id);
    }
  }

  return { synced: commitsSynced > 0, commitsSynced };
}

async function upsertCommit(supabase: ReturnType<typeof getSupabaseServiceClient>, repoId: string, commit: any): Promise<void> {
  const { error } = await supabase
    .from("github_commits")
    .upsert({
      repo_id: repoId,
      sha: commit.sha,
      message: commit.commit?.message ?? "",
      author_name: commit.commit?.author?.name ?? "",
      author_email: commit.commit?.author?.email ?? "",
      author_date: commit.commit?.author?.date ?? new Date().toISOString(),
      committer_name: commit.commit?.committer?.name ?? "",
      committer_email: commit.commit?.committer?.email ?? "",
      committer_date: commit.commit?.committer?.date ?? new Date().toISOString(),
      url: commit.html_url ?? "",
      parents: commit.parents?.map((p: any) => p.sha) ?? [],
    }, { onConflict: "repo_id,sha" });

  if (error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", `Failed to upsert commit ${commit.sha}: ${error.message}`);
  }

  if (commit.files && commit.files.length > 0) {
    const files = commit.files.map((file: any) => ({
      repo_id: repoId,
      commit_sha: commit.sha,
      filename: file.filename,
      status: file.status,
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
      changes: file.changes ?? 0,
      blob_url: file.blob_url ?? "",
      raw_url: file.raw_url ?? "",
      patch: file.patch ?? null,
    }));

    const { error: filesError } = await supabase
      .from("github_commit_files")
      .upsert(files, { onConflict: "repo_id,commit_sha,filename" });

    if (filesError) {
      throw new ApiFailure(503, "SERVICE_UNAVAILABLE", `Failed to upsert commit files for ${commit.sha}: ${filesError.message}`);
    }
  }
}
