# Client enqueue wiring — NoteBooks-Backend contract

This document describes how the Client (NoteBooks-Client) wires its repository-update enqueue helpers to this backend, and what this backend expects in return. It lives in the Backend repo because the contract is owned here; the Client implementation lives in `NoteBooks-Client`.

## The two enqueue paths

### 1. GitHub webhook → enqueue (backend trigger, complete)

`POST /api/webhooks/github` on this backend receives GitHub `push` events, verifies the HMAC-SHA256 signature (`GITHUB_WEBHOOK_SECRET`), parses `owner/repo` + branch, finds enabled repositories via `findEnabledRepositories(owner, repo, branch)`, and enqueues one QStash job per enabled target to the worker.

- Route: `POST /api/webhooks/github`
- Requires env: `GITHUB_WEBHOOK_SECRET`, `QSTASH_TOKEN`, `REPOSITORY_UPDATE_WORKER_URL` (or `APP_BASE_URL`)
- Enqueues to shards `repo-update-shard-0..4`, retries 5, dedup id keyed on `repo/branch/runId/runAttempt`, identity `source: "push"`.
- Non-push events are acknowledged with 200 `skipped`.

### 1b. GitHub webhook registration (NEW)

GitHub does not auto-discover webhooks — each target repository must have a webhook registered that points at `POST /api/webhooks/github`. The backend now exposes endpoints to register and inspect these programmatically:

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/api/v1/github/repos/[owner]/[repo]/webhook` | Register a GitHub webhook (calls `POST /repos/{owner}/{repo}/hooks`) pointing to `POST /api/webhooks/github`, subscribed to `push`, using the linked user's GitHub OAuth token. Returns `alreadyRegistered: true` if a webhook with the same callback URL already exists. |
| `GET` | `/api/v1/github/repos/[owner]/[repo]/webhook` | List existing webhooks for the repo; reports whether the backend webhook is already registered. |

Auth: requires a linked GitHub account (`/api/v1/github/oauth/url` flow) and a client with `user:data` scope. The user's token must have repo admin access to create webhooks.

- Requires env: `GITHUB_WEBHOOK_SECRET`, `APP_BASE_URL`
- GitHub webhook config: `content_type: "json"`, `secret: GITHUB_WEBHOOK_SECRET`, `insecure_ssl: "0"`, `events: ["push"]`, `active: true`

### 2. Client enqueue helpers → QStash (client trigger, not yet wired)

The Client exposes `enqueueRepositoryUpdate(job)` and `queueRepositoryUpdates(repositories, requestedBy)` in `src/lib/qstash.ts` / `src/lib/repository-update-queue.ts`, plus the manual entrypoint `scripts/enqueue-repository-updates.ts` (`pnpm repos:enqueue owner/repo@branch ...`). These post QStash jobs directly to the same worker the webhook uses.

- Worker: `POST /api/workflows/repository-update` (this backend)
- Client worker path: `REPOSITORY_UPDATE_WORKER_PATH = "/api/workflows/repository-update"`
- Full worker URL: built from `APP_BASE_URL` + worker path (`publicWorkerUrl()` in `src/lib/qstash.ts`)
- Requires Client env: `QSTASH_TOKEN`, `APP_BASE_URL` (and `QSTASH_CURRENT_SIGNING_KEY`/`QSTASH_NEXT_SIGNING_KEY` only for verification helpers, not enqueue)
- Identity: `RepositoryUpdateIdentity` — `source: "push" | "reconciliation"` (runId + runAttempt) or `source: "admin"` (requestId)
- Dedup id: `repo-update-{sha256}` over `[repository, branch, identity...]`

## Contract this backend enforces on enqueued jobs

Every job body is validated against `isRepositoryUpdateJob` (`src/lib/repository-update-job.ts` in this repo — same shape as the Client's `isRepositoryUpdateJob`):

- `repository`: `owner/repo`, ≤ 200 chars
- `branch`: non-empty, ≤ 200 chars
- `identity`: valid push/reconciliation (runId numeric ≤ 1e12, runAttempt 1..1e6) or admin (UUID requestId)
- `requestedBy` (optional): `/^[a-z0-9][a-z0-9_-]{2,31}$/`

Jobs failing validation are not enqueued. QStash redeliveries are deduped by message id (5-minute window) and by deduplication id.

## What still needs wiring (Phase 4 open item)

Nothing in the Client app currently calls `enqueueRepositoryUpdate` / `queueRepositoryUpdates` except the manual `repos:enqueue` script. To fully automate reconciliation:

1. **Register webhooks** — For each tracked repository, call `POST /api/v1/github/repos/[owner]/[repo]/webhook` (after linking a GitHub account via OAuth) to register the backend webhook with GitHub. GitHub will then send `push` events to `POST /api/webhooks/github`, which enqueues reconciliation jobs automatically.
2. **Client app callers** — Wire the Client's `enqueueRepositoryUpdate` / `queueRepositoryUpdates` into actual app flows (e.g., a "Reconcile now" button in the UI).
3. **QStash Schedule / cron** — Optional periodic reconciliation trigger.

Until at least one of these exists, reconciliation jobs are only enqueued manually via `pnpm repos:enqueue` or by GitHub pushes hitting `POST /api/webhooks/github` (after the GitHub repo webhook is registered with `GITHUB_WEBHOOK_SECRET` and pointed at this backend).

## Env summary

| Variable | Where | Purpose |
|---|---|---|
| `GITHUB_WEBHOOK_SECRET` | Backend `.env.local` | Verify GitHub push signatures |
| `QSTASH_TOKEN` | Backend + Client | Publish QStash jobs |
| `APP_BASE_URL` | Backend + Client | Derive worker URL (`.../api/workflows/repository-update`) |
| `REPOSITORY_UPDATE_WORKER_URL` | Backend | Override worker URL for QStash signature verification (prod) |
| `QSTASH_CURRENT_SIGNING_KEY` / `QSTASH_NEXT_SIGNING_KEY` | Backend | Verify inbound QStash signatures on the worker |

## Related files

- Backend: `src/app/api/webhooks/github/route.ts`, `src/app/api/workflows/repository-update/route.ts`, `src/lib/repository-sync.ts`, `src/lib/manifest-rebuild.ts`
- Client: `src/lib/qstash.ts`, `src/lib/repository-update-queue.ts`, `src/lib/repository-update-identity.ts`, `src/lib/repository-queue-shards.ts`, `scripts/enqueue-repository-updates.ts`
- Playbook: `PLAN.md` (E2E test playbook, Enqueuer section)
