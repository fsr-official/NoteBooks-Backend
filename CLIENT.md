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

### 2. Client → backend enqueue endpoint (client trigger, complete)

The Client posts to `POST /api/v1/github/repos/[owner]/[repo]/enqueue` on this backend — never directly to QStash. `QSTASH_TOKEN` never leaves the backend and every job is authenticated and scoped to the caller's linked repositories.

- Route: `POST /api/v1/github/repos/[owner]/[repo]/enqueue` (`src/app/api/v1/github/repos/[owner]/[repo]/enqueue/route.ts`)
- Worker: `POST /api/workflows/repository-update` (this backend)
- Auth: `withClientAuthentication(["user:data"])` + `requireUserBearer` — the caller must be signed in and have the repo enabled
- Backend checks `api_github_repos` (per-user enabled) and `findEnabledRepositories(owner, repo, branch)` (global sync catalog) before enqueuing
- Enqueues to shards `repo-update-shard-0..4`, retries 5, dedup id keyed on `repo/branch/identity`, identity `source: "admin"` (UUID requestId) with `requestedBy` = user ID
- Requires Client env: `NEXT_PUBLIC_NOTEBOOKS_API_BASE_URL` only — no QStash secrets
- Requires Backend env: `QSTASH_TOKEN`, `REPOSITORY_UPDATE_WORKER_URL` (or `APP_BASE_URL`) — same as the webhook path

## Contract this backend enforces on enqueued jobs

Every job body is validated against `isRepositoryUpdateJob` (`src/lib/repository-update-job.ts` in this repo — same shape as the Client's `isRepositoryUpdateJob`):

- `repository`: `owner/repo`, ≤ 200 chars
- `branch`: non-empty, ≤ 200 chars
- `identity`: valid push/reconciliation (runId numeric ≤ 1e12, runAttempt 1..1e6) or admin (UUID requestId)
- `requestedBy` (optional): `/^[a-z0-9][a-z0-9_-]{2,31}$/`

Jobs failing validation are not enqueued. QStash redeliveries are deduped by message id (5-minute window) and by deduplication id.

## Phase 4 boundary

| | **Backend** (`NoteBooks-Backend`) | **Client** (`NoteBooks-Client`) |
|---|---|---|
| **Owns** | API routes, auth, QStash publishing, Supabase service operations | UI, client-side API calls, stored access token |
| **Secrets** | `QSTASH_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `APP_BASE_URL`, `REPOSITORY_UPDATE_WORKER_URL` | None — only `NEXT_PUBLIC_NOTEBOOKS_API_BASE_URL` (public) |
| **Never touches** | Client browser bundle | `QSTASH_TOKEN`, QStash client directly |

## Backend status: complete

- ✅ `POST /api/webhooks/github` — GitHub push webhook receiver, HMAC verified, enqueues to QStash
- ✅ `GET/POST /api/v1/github/repos/[owner]/[repo]/webhook` — register/inspect GitHub webhooks
- ✅ `POST /api/v1/github/repos/[owner]/[repo]/enqueue` — user-scoped enqueue endpoint

No remaining backend work except E2E smoke tests (blocked on Supabase credentials).

## Client side work

### Done

- `src/lib/api-client.ts` — `postGithubRepoEnqueue(owner, repo, branch, accessToken)` calls `POST /api/v1/github/repos/{owner}/{repo}/enqueue` with the user's access token
- `src/components/github-repo-picker.tsx` — "Reconcile now" button per enabled repo calls `postGithubRepoEnqueue`; no QStash usage
- `src/app/admin/enqueue/page.tsx` — calls `postGithubRepoEnqueue` per repo spec; no QStash usage
- Client env — only `NEXT_PUBLIC_NOTEBOOKS_API_BASE_URL`; no `QSTASH_TOKEN`, no `APP_BASE_URL`

### Remaining (Client repo, `NoteBooks-Client`)

1. **Webhook registration UI** — Add a button in `GitHubRepoPicker` (and/or `/account/github`) that calls `GET/POST /api/v1/github/repos/[owner]/[repo]/webhook`. Without this, users cannot register the GitHub webhook that triggers automatic reconciliation on push. The backend endpoint exists but nothing calls it.

2. **Navigation to `/admin/enqueue`** — Nothing links to the admin enqueue page. Add a link from account/settings or the GitHub page so it is reachable.

3. **Admin protection on `/admin/enqueue`** — `requireAdmin` exists in `src/lib/admin-access.ts` but has no callers and no middleware protects the route. Either wire `requireAdmin` into the page or add middleware so only admins can reach `/admin/enqueue`.

### Definition of done for Phase 4

1. Backend: all three routes built, typecheck + tests + build pass ✅
2. Client: webhook registration callable from the UI, `/admin/enqueue` reachable and admin-protected, no QStash secrets in Client env
3. Docs: `CLIENT.md` reflects the final state ✅

Until items 1–3 above are done, reconciliation jobs are only enqueued manually via `pnpm repos:enqueue` or by GitHub pushes hitting `POST /api/webhooks/github` (after the GitHub repo webhook is registered with `GITHUB_WEBHOOK_SECRET` and pointed at this backend).

## Env summary

| Variable | Where | Purpose |
|---|---|---|
| `GITHUB_WEBHOOK_SECRET` | Backend `.env.local` | Verify GitHub push signatures |
| `QSTASH_TOKEN` | Backend only | Publish QStash jobs (never in Client) |
| `APP_BASE_URL` | Backend only | Derive worker URL (`.../api/workflows/repository-update`) |
| `REPOSITORY_UPDATE_WORKER_URL` | Backend | Override worker URL for QStash signature verification (prod) |
| `QSTASH_CURRENT_SIGNING_KEY` / `QSTASH_NEXT_SIGNING_KEY` | Backend | Verify inbound QStash signatures on the worker |
| `NEXT_PUBLIC_NOTEBOOKS_API_BASE_URL` | Client only | Backend `/api/v1` origin — used for all Client→backend calls including enqueue |

## Related files

- Backend: `src/app/api/webhooks/github/route.ts`, `src/app/api/workflows/repository-update/route.ts`, `src/app/api/v1/github/repos/[owner]/[repo]/enqueue/route.ts`, `src/lib/repository-sync.ts`, `src/lib/manifest-rebuild.ts`
- Client: `src/lib/repository-update-identity.ts`, `src/lib/repository-queue-shards.ts`, `scripts/enqueue-repository-updates.ts`
- Playbook: `PLAN.md` (E2E test playbook, Enqueuer section)
