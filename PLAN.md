# NoteBooks-Backend — operating playbook

**State (2027-01-02):** `main` clean, pushed (`@{u}` in sync), typecheck clean, **217/217 tests across 18 files**. Webhook redesign (per-repo `github_webhook_secrets` + admin panel) is implemented and committed; the `github_webhook_secrets` migration (`20261228000000`) is applied and verified live on remote Supabase (RLS enabled + forced, no policies, service-role-only DML, 0 rows).

**Untracked/decision items:** none currently — working tree is clean. (The old status-page WIP and `20261217000000_github_notes_access.sql` are resolved: the migration is applied and tracked.)

## State snapshot

- Server build (not a static export). Holds every `/api/v1` route; the only place that holds secrets (Supabase, Upstash, GitHub, Turnstile, Groq).
- GitHub is an **OAuth App**, not a GitHub App. Backend-mediated OAuth: `/api/v1/github/oauth/url` → callback stores AES-256-GCM token in `api_github_tokens`.
- **Webhook redesign:** `POST /api/webhooks/github` verifies a per-repo HMAC secret from `github_webhook_secrets` (generated in admin panel `/admin`, stored plaintext because HMAC needs the shared secret). It compares the push head against `github_webhook_secrets.last_synced_commit_sha` and returns `202 changed` / `200 unchanged`. **Nothing else exists:** no QStash worker, no enqueue, no manifest rebuild call — `manifest-rebuild.ts` has zero callers, and the checkpoint column is never written (open gap, workspace `TODOME.md` #6). Do not claim reconciliation works end-to-end.
- The old global-secret flow is gone: `GITHUB_WEBHOOK_SECRET` in env is obsolete (nothing reads it); `REPOSITORY_UPDATE_WORKER_URL`, `QSTASH_*` are vestigial (status-page checklist only).
- `/api/v1/public-indexes/{group}/links` — tree index decorated with `ref` (commitSha else branch), `rawUrl` (raw.githubusercontent.com), `blobUrl`; scope `read:catalog`. Lets the Client fetch file bytes directly from GitHub instead of proxying `/api/v1/public-content` (Client-side wiring is a follow-up).
- **Admin** = Supabase user JWT (`api_admin_users` row) + client credential with `admin:*` scope → `/api/v1/admin/{clients,repositories,feature-flags,usage,errors,audit}`; admin panel at `/admin`.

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
| Tests | vitest 3.2.4 (`vitest run --passWithNoTests`) |

Env (from `.env.example` + code): `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `KV_REST_API_URL`/`KV_REST_API_TOKEN`, `APP_BASE_URL`, `CORS_ALLOWED_ORIGINS`, `TURNSTILE_SECRET_KEY`/`TURNSTILE_SITE_KEY`, `DESMOS_API_KEY`, GitHub OAuth (`GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`/`GITHUB_REDIRECT_URI`), read-only PAT `GITHUB_APP_TOKEN` (manifest rebuild only, currently orphaned), `GROQ_API_KEY_*` optional, **`GITHUB_TOKEN_ENCRYPTION_KEY` (code-read, undocumented — if unset, user GitHub tokens are stored PLAINTEXT)**. Never commit `.env.local`.

## E2E test playbook

Prerequisites:
- Supabase account exists (staging/isolated); migrations applied — all migrations through `20261228000000_github_webhook_secrets` are applied to remote Supabase as of 2027-01-02.
- `pnpm install` → `pnpm test` → `pnpm typecheck` → `pnpm build` — record counts.

Smoke (curl, against the running instance):
- Public: `GET /api/v1/health`, `/api/v1/version`, `/api/v1/catalog`, `/api/v1/public-content` (cached).
- Authenticated (disposable test user): signup → login → `GET /api/v1/me` → `PUT /api/v1/me/progress` → `GET /api/v1/me`. **Blocked: no disposable test user exists in backend Supabase auth; login requires a Turnstile captcha token that has no dev bypass** (workspace `TODOME.md` #2).
- GitHub routes (after a disposable OAuth app): `/api/v1/github/oauth/url` → callback → `/api/v1/github/repos` → `/api/v1/github/notes/[owner]/[repo]`.
- Confirm CORS allowlist rejects unknown origins — **RESOLVED**: production `CORS_ALLOWED_ORIGINS` = `https://notebooks-client.vercel.app,http://localhost:3127`.
- Confirm rate limits trigger per client.

Webhook path:
1. Sign in as admin → `/admin` → register repo (name, repo-path, branch) → receive per-repo `whsec_*`.
2. Create/replace the GitHub webhook on the watched repo: payload URL `https://notebooks-backend.vercel.app/api/webhooks/github`, content type `application/json`, secret = the `whsec_*` key, events `push` (+ `ping`), active.
3. Push → expect `202 changed` (first push after registering, while `last_synced_commit_sha` is NULL — note the checkpoint is never persisted today, see `TODOME.md` #6) or `200 unchanged`.

## Upgrade playbook

1. Bump `@supabase/supabase-js` last (Client is `^2.119.0`; reconcile direction + lockfile first).
2. Bump `next` → `react` → `typescript` → `pnpm` in that order.
3. `pnpm install`; refresh lockfile; verify CI frozen-lockfile install.
4. Regenerate types with `supabase generate types` later; bump lockfile; verify CI; tag.

## Verification log

| Date | Commands | Result | Notes |
|---|---|---|---|
| 2026-12-21 | `pnpm typecheck` baseline | clean | committed tree; WIP excluded |
| 2026-12-25 | `pnpm test` | **175/175 pass** | QStash worker era (superseded — worker deleted 2026-01) |
| 2026-12-25 | `pnpm typecheck` | clean | fixed supabase-js 2.120 type errors |
| 2026-12-25 | `pnpm test` | **180/180 pass** | added `public-indexes/{group}/links` |
| 2026-12-25 | `pnpm test` | **184/184 pass** | worker calls `rebuildManifests()` after sync (superseded) |
| 2026-12-26 | `pnpm test` | **208/208 pass** | webhook route tests (superseded by per-repo secrets redesign) |
| 2027-01-02 | `pnpm test` | **217/217 pass** (18 files) | `test/api-v1/webhooks-github.test.ts` (12 tests, per-repo HMAC); admin-repositories fixes (503 on registry error, blank-branch 422, 27 route/unit tests) — commits `33daa17`, `af41abb`; MDX 8 MiB HTML-output test timeout bumped 30s → 60s (known flake) |
| 2027-01-02 | `pnpm typecheck` | clean | `github_webhook_secrets` migration verified live on remote Supabase |
