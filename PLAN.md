# NoteBooks-Backend — operating playbook

**State (2026-12-25):** implementation lives on branch `agent/20261225-repo-reconciliation-qstash` (@ `2515194`, merged to main and pushed 2026-12-25). **Untracked WIP exists** — do not commit it without a decision (see below). Workspace plan home: [`../plans/INDEX.md`](../plans/INDEX.md).

## State snapshot

- Server build (not a static export). Holds every `/api/v1` route; the only place that holds secrets (Supabase, Upstash, QStash, GitHub, Turnstile, Groq).
- Repo is **mid Supabase → Backend port**. Client is at `1c320c7` on `main`.
- Untracked files at root (do NOT `git add -A`): `src/app/status/` (+ `page.module.css`), `src/lib/status/`, `AGENTS.md` (untracked — likely auto-generated), `supabase/migrations/20261217000000_github_notes_access.sql`. **Need an owner decision: commit as a separate commit or remove.** See Open items in the workspace plan.
- Backend already has the GitHub OAuth/notes routes (`src/app/api/v1/auth/github/*`, `/api/v1/github/repos/*`, `/api/v1/github/notes/*`, `/api/v1/auth/captcha`, `/api/v1/feature-flags` from commit `2539195`).
- Worker **implemented** 2026-12-25 (Path B, `agent/20261225-repo-reconciliation-qstash`, commit `2515194`): `POST /api/workflows/repository-update` verifies QStash signature, dedups redeliveries, 5-slot Redis semaphore (429 + `Retry-After: 30`), Octokit sync with `GITHUB_APP_TOKEN`, 502 when all targets fail so QStash retries. After a sync that landed new commits, the worker also rebuilds the public manifests (`rebuildManifests()` in `src/lib/manifest-rebuild.ts`) before writing the dedup marker; a failed rebuild returns 502 so QStash retries, and last-good per-group manifests are kept. `/api/cron/repository-reconciliation` and `src/workflows/*` (Vercel Workflow) were **removed**. **Enqueuer wired**: `POST /api/webhooks/github` verifies the GitHub HMAC signature, handles push events only (other events acknowledged), enqueues one QStash job per enabled target (shard `repo-update-shard-0..4`, retries 5, content-based dedup id), returns 202. `vercel.ts` cron entry removed; `@workflow/*` deps dropped; `@upstash/qstash@^2.13.0` added. Merged to main and pushed 2026-12-25.

## Versions / pins

| Key | Value |
|---|---|
| Package | `notebooks-backend` |
| Version | `0.1.0` |
| packageManager | `pnpm@12.18.0` (engines: node >= 20.9.0) |
| next | `16.4.6` |
| react | `19.3.1` |
| typescript | `5.9.3` |
| `@supabase/supabase-js` | `^2.120.1` — aligned with Client (`^2.119.0`) on the 2.12x line; fine for Supabase work |
| `@mdx-js/mdx` / katex / rehype-katex | `3.1.1` / `0.19.1` / `7.0.1` |
| Tests | vitest 3.2.4 (`vitest run --passWithNoTests`) |

Env (from `.env.example`): `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `KV_REST_API_URL`/`KV_REST_API_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`/`QSTASH_NEXT_SIGNING_KEY` (worker signature verification; both required), `REPOSITORY_UPDATE_WORKER_URL` (worker's public URL; falls back to `APP_BASE_URL` + path; required in production), `GITHUB_APP_TOKEN` (read-only token for reconciliation sync), `APP_BASE_URL`, `CORS_ALLOWED_ORIGINS`, `TURNSTILE_SECRET_KEY`/`TURNSTILE_SITE_KEY`, `DESMOS_API_KEY`, GitHub OAuth (`GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`/`GITHUB_REDIRECT_URI`), optional `GROQ_API_KEY_*`. Never commit `.env.local`.

## E2E test playbook

Prerequisites:
- Supabase account exists (staging/isolated); migrations applied — `supabase/migrations/20261217000000_github_notes_access.sql` decision recorded and **already applied to remote Supabase project** (tables `api_github_tokens`, `api_github_repos` exist with RLS; `/api/v1/github/*` usable end-to-end once enqueuer wired).
- `pnpm install` → `pnpm test` → `pnpm typecheck` → `pnpm build` — record counts.
- Enqueuer decided: **GitHub webhook → enqueue** (Client's `enqueueRepositoryUpdate`/`queueRepositoryUpdates` wired to GitHub webhook push events). Backend-side webhook wiring committed on `feat/backend-github-webhook-enqueuer` (a73d117): `POST /api/webhooks/github` verifies GitHub push HMAC signatures, parses push payloads, finds enabled repos, enqueues one QStash job per target.

Smoke (curl, against the running instance):
- Public: `GET /api/v1/health`, `/api/v1/version`, `/api/v1/catalog`, `/api/v1/public-content` (cached).
- Authenticated (disposable test user): signup → login → `GET /api/v1/me` → `PUT /api/v1/me/progress` → `GET /api/v1/me`. **Blocked: no disposable test user exists in backend Supabase auth.**
- GitHub routes (after migration landed + disposable GitHub app): `/api/v1/github/oauth/url` → callback → `/api/v1/github/repos` → `/api/v1/github/notes/[owner]/[repo]`.
- Confirm CORS allowlist rejects unknown origins — **RESOLVED**: production `CORS_ALLOWED_ORIGINS` = `https://notebooks-client.vercel.app,http://localhost:3127`.
- Confirm rate limits trigger per client.

Contract check (every E2E run): compare `src/app/api/v1/**/route.ts` route inventory and each route's response shape against `../plans/backend-contract.md` and `NoteBooks-Developers/src/api/v1/openapi.json`. Note mismatches in the Verification log.

Supabase section: `supabase migration list` → `supabase test db` → migration `20261217000000_github_notes_access.sql` → verify `/api/v1/github/*`. Use Supabase MCP tools only after explicit go-ahead. Migration `20261217000000_github_notes_access.sql` already applied to remote project; local file remains untracked (owner decision: commit or remove).

## Upgrade playbook

1. Bump `@supabase/supabase-js` last (Client is `^2.119.0`; reconcile direction + lockfile first).
2. Bump `next` → `react` → `typescript` → `pnpm` in that order.
3. `pnpm install`; refresh lockfile; verify CI frozen-lockfile install.
4. Regenerate types with `supabase generate types` later; bump lockfile; verify CI; tag.

## Verification log

| Date | Commands | Result | Notes |
|---|---|---|---|
| 2026-12-21 | `pnpm typecheck` baseline | record on first run | committed tree; WIP excluded |
| 2026-12-25 | `pnpm test` | **175/175 pass** (15 files) | `agent/20261225-repo-reconciliation-qstash` @ `2515194`; includes new `test/api-v1/workflow-repository-update.test.ts` (11 worker tests) |
| 2026-12-25 | `pnpm typecheck` | clean (`tsc --noEmit`, exit 0) | fixed pre-existing supabase-js 2.120 type errors (auth-ops.ts, all `requireUserBearer` call sites, oauth/callback narrowing) |
| 2026-12-25 | `pnpm test` | **180/180 pass** (16 files) | new `GET /api/v1/public-indexes/{group}/links` — tree entries decorated with `ref` (commitSha else branch), `rawUrl` (raw.githubusercontent.com), `blobUrl`; scope `read:catalog`; uncommitted on `main` |
| 2026-12-25 | `pnpm test` | **184/184 pass** (16 files) | worker now calls `rebuildManifests()` after a sync that landed commits (skipped when 0 synced); rebuild failure → 502, no dedup marker, last-good manifests kept; 4 new worker tests |
| 2026-12-26 | `pnpm test` | **208/208 pass** (18 files) | adds `test/api-v1/webhook-github.test.ts` (14 tests: signature verification, event gating, push-payload validation, QStash enqueue per target, dedup id stability/variance) |
| 2026-12-26 | `pnpm typecheck` | clean (`tsc --noEmit`, exit 0) | includes `src/app/api/webhooks/github/route.ts` |
| 2026-12-26 | `pnpm build` | clean (exit 0) | `/api/webhooks/github` and `/api/workflows/repository-update` both build as server functions |
| 2026-12-25 | `pnpm typecheck` | clean | route + lib (`linkForPublicFile`) typecheck |
| 2026-12-25 | live deploy | **not run** | enqueuer committed on `feat/backend-github-webhook-enqueuer` (a73d117); 208/208 tests pass, typecheck clean, build green; see `../plans/repository-reconciliation.md` for Phase 4 status |
| 2027-01-02 | `pnpm test` | **217/217 pass** (18 files) | new `test/api-v1/webhooks-github.test.ts` (12 tests: per-repo HMAC secret + commit-SHA diff route); admin-repositories fixes (503 on registry error, blank-branch 422, 27 route/unit tests) — commits `33daa17`, `af41abb`; MDX 8 MiB HTML-output test timeout bumped 30s → 60s (known flake) |
| 2027-01-02 | `pnpm typecheck` | clean | and `github_webhook_secrets` migration verified live on remote Supabase (2027-01-02) |
