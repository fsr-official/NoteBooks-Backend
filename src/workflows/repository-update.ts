"use workflow";

import { sleep } from "workflow";
import { start } from "workflow/api";
import type { RepositorySyncInput } from "./repository-update-steps";
import { fetchEnabledRepos, syncRepositoryCommits } from "./repository-update-steps";

const BATCH_SIZE = 50;

export async function repositoryUpdateWorkflow(): Promise<{ synced: number; failed: number; skipped: number }> {
  const repos = await fetchEnabledRepos();

  let synced = 0;
  let failed = 0;
  let skipped = 0;

  for (let i = 0; i < repos.length; i += BATCH_SIZE) {
    const batch = repos.slice(i, i + BATCH_SIZE);

    const results = await Promise.allSettled(
      batch.map((repo) => syncRepositoryCommits(repo)),
    );

    for (const result of results) {
      if (result.status === "fulfilled") {
        if (result.value.synced) synced++;
        else skipped++;
      } else {
        failed++;
      }
    }

    if (i + BATCH_SIZE < repos.length) {
      await sleep("5s");
    }
  }

  return { synced, failed, skipped };
}

export async function triggerRepositoryUpdate(): Promise<string> {
  const run = await start(repositoryUpdateWorkflow, []);
  return run.runId;
}
