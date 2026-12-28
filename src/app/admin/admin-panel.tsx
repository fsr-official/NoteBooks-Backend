"use client";

import { useActionState } from "react";
import { registerRepo, rotateRepo, revokeRepo, type RepoActionState } from "./actions";
import styles from "./page.module.css";

export type RepoListItem = {
  id: string;
  name: string;
  repo_path: string;
  branch: string;
  enabled: boolean;
  last_synced_commit_sha: string | null;
  created_at: string;
};

const initialState: RepoActionState = { ok: false };

function RegisterForm() {
  const [state, formAction, pending] = useActionState(registerRepo, initialState);
  return (
    <form action={formAction} className={styles.repoForm}>
      <label>
        Name
        <input name="name" required maxLength={100} aria-label="Repository name" />
      </label>
      <label>
        Repo path
        <input name="repo_path" required maxLength={200} placeholder="owner/repo" aria-label="Repository path" />
      </label>
      <label>
        Branch
        <input name="branch" required maxLength={100} defaultValue="main" aria-label="Branch" />
      </label>
      <button type="submit" disabled={pending}>{pending ? "Registering..." : "Register & generate key"}</button>
      {state.secret ? (
        <output className={styles.secretBox}>
          <strong>Webhook key (shown once)</strong>
          <code>{state.secret}</code>
          <small>Paste this as the secret in the repo&apos;s GitHub webhook settings. It cannot be shown again.</small>
        </output>
      ) : null}
      {state.error ? <p className={styles.errorText} role="alert">{state.error}</p> : null}
    </form>
  );
}

function RepoRow({ repo }: { repo: RepoListItem }) {
  const [rotateState, rotateAction, rotatePending] = useActionState(rotateRepo, initialState);
  const [revokeState, revokeAction, revokePending] = useActionState(revokeRepo, initialState);
  return (
    <div className={styles.repoRow}>
      <div className={styles.repoCopy}>
        <strong>{repo.name}</strong>
        <span>{repo.repo_path} · {repo.branch}</span>
        <span className={styles.muted}>
          {repo.last_synced_commit_sha ? `last sync ${repo.last_synced_commit_sha.slice(0, 10)}…` : "never synced"}
        </span>
      </div>
      <div className={styles.repoActions}>
        <form action={rotateAction}>
          <input type="hidden" name="id" value={repo.id} />
          <button type="submit" className={styles.secondaryAction} disabled={rotatePending}>
            {rotatePending ? "Rotating..." : "Rotate key"}
          </button>
        </form>
        <form action={revokeAction}>
          <input type="hidden" name="id" value={repo.id} />
          <button type="submit" className={styles.dangerAction} disabled={revokePending}>
            {revokePending ? "Revoking..." : "Revoke"}
          </button>
        </form>
        {rotateState.secret ? (
          <output className={styles.secretBox}>
            <strong>New webhook key</strong>
            <code>{rotateState.secret}</code>
          </output>
        ) : null}
        {rotateState.error ? <p className={styles.errorText}>{rotateState.error}</p> : null}
        {revokeState.error ? <p className={styles.errorText}>{revokeState.error}</p> : null}
      </div>
    </div>
  );
}

export function AdminPanel({ repos }: { repos: RepoListItem[] }) {
  return (
    <div className={styles.panelContent}>
      <section className={styles.section} aria-labelledby="register-title">
        <div className={styles.sectionHeading}>
          <div>
            <p className={styles.kicker}>Registration</p>
            <h2 id="register-title">Register &amp; generate a webhook key</h2>
          </div>
        </div>
        <RegisterForm />
      </section>

      <section className={styles.section} aria-labelledby="repos-title">
        <div className={styles.sectionHeading}>
          <div>
            <p className={styles.kicker}>Registered repositories</p>
            <h2 id="repos-title">Per-repo webhook secrets</h2>
          </div>
          <span className={styles.sectionMeta}>{repos.length} registered</span>
        </div>
        {repos.length === 0 ? (
          <p className={styles.emptyState}>No repositories registered yet. Submit the form above.</p>
        ) : (
          <div className={styles.repoList}>
            {repos.map((repo) => <RepoRow key={repo.id} repo={repo} />)}
          </div>
        )}
      </section>
    </div>
  );
}
