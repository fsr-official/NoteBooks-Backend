import "server-only";

import { Octokit } from "@octokit/rest";
import { ApiFailure } from "@/lib/api-v1/errors";
import { getSupabaseServiceClient } from "@/lib/auth/supabase-clients";

function getOctokit(): Octokit {
  const token = process.env.GITHUB_APP_TOKEN?.trim();
  if (!token) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "GitHub token not configured");
  }
  return new Octokit({ auth: token, userAgent: "NoteBooks-Backend-v1" });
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

export async function findEnabledRepositories(
  owner: string,
  repo: string,
  branch: string,
): Promise<RepositoryRecord[]> {
  const supabase = getSupabaseServiceClient();
  const { data, error } = await supabase
    .from("github_repositories")
    .select(
      "id, owner, repo, branch, class_or_stream, lfs, mdx_styled_rendering, last_synced_commit_sha, last_synced_at",
    )
    .eq("is_enabled", true)
    .eq("owner", owner)
    .eq("repo", repo)
    .eq("branch", branch);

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
    last_synced_commit_sha: row.last_synced_commit_sha ?? null,
    last_synced_at: row.last_synced_at ?? null,
  }));
}

export async function syncRepositoryCommits(input: RepositoryRecord): Promise<{
  synced: boolean;
  commitsSynced: number;
}> {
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

    // Commits arrive newest-first. Stop at the last synced sha: everything
    // from that point on is already stored.
    let caughtUp = false;
    const newCommits: typeof commits = [];
    for (const commit of commits) {
      if (lastSha && commit.sha === lastSha) {
        caughtUp = true;
        break;
      }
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
      commitsSynced += 1;
    }

    if (caughtUp) break;
    const linkHeader = headers.link;
    if (!linkHeader || !linkHeader.includes('rel="next"')) break;
    page += 1;
  }

  if (commitsSynced > 0) {
    const { data: latestCommit } = await octokit.rest.repos.listCommits({
      owner: input.owner,
      repo: input.repo,
      sha: input.branch,
      per_page: 1,
    });
    const latestSha = latestCommit?.[0]?.sha;
    if (latestSha) {
      await supabase
        .from("github_repositories")
        .update({ last_synced_commit_sha: latestSha, last_synced_at: new Date().toISOString() })
        .eq("id", input.id);
    }
  }

  return { synced: commitsSynced > 0, commitsSynced };
}

async function upsertCommit(
  supabase: ReturnType<typeof getSupabaseServiceClient>,
  repoId: string,
  commit: unknown,
): Promise<void> {
  const c = commit as Record<string, unknown>;
  const commitObj = c.commit as Record<string, unknown> | undefined;
  const authorObj = commitObj?.author as Record<string, unknown> | undefined;
  const committerObj = commitObj?.committer as Record<string, unknown> | undefined;
  const parents = c.parents as unknown[] | undefined;

  const { error } = await supabase
    .from("github_commits")
    .upsert(
      {
        repo_id: repoId,
        sha: c.sha as string,
        message: commitObj?.message ?? "",
        author_name: authorObj?.name ?? "",
        author_email: authorObj?.email ?? "",
        author_date: authorObj?.date ?? new Date().toISOString(),
        committer_name: committerObj?.name ?? "",
        committer_email: committerObj?.email ?? "",
        committer_date: committerObj?.date ?? new Date().toISOString(),
        url: c.html_url ?? "",
        parents: parents?.map((p) => (p as Record<string, unknown>)?.sha) ?? [],
      },
      { onConflict: "repo_id,sha" },
    );

  if (error) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", `Failed to upsert commit ${c.sha}: ${error.message}`);
  }

  const files = c.files as unknown[] | undefined;
  if (files && files.length > 0) {
    const fileRows = files.map((file) => {
      const f = file as Record<string, unknown>;
      return {
        repo_id: repoId,
        commit_sha: c.sha as string,
        filename: f.filename ?? "",
        status: f.status ?? "modified",
        additions: f.additions ?? 0,
        deletions: f.deletions ?? 0,
        changes: f.changes ?? 0,
        blob_url: f.blob_url ?? "",
        raw_url: f.raw_url ?? "",
        patch: f.patch ?? null,
      };
    });

    const { error: filesError } = await supabase
      .from("github_commit_files")
      .upsert(fileRows, { onConflict: "repo_id,commit_sha,filename" });

    if (filesError) {
      throw new ApiFailure(
        503,
        "SERVICE_UNAVAILABLE",
        `Failed to upsert commit files for ${c.sha}: ${filesError.message}`,
      );
    }
  }
}
