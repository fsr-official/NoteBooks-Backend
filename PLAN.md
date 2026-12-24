# NoteBooks-Backend — operating playbook

**State (2026-12-21):** `main` @ `2539195` — committed tree aligned with origin/main. **Untracked WIP exists** — do not commit it without a decision (see below). Workspace plan home: [`../plans/INDEX.md`](../plans/INDEX.md).

## State snapshot

- Server build (not a static export). Holds every `/api/v1` route; the only place that holds secrets (Supabase, Upstash, QStash, GitHub, Turnstile, Groq).
- Repo is **mid Supabase → Backend port**. Client is at `1c320c7` on `main`.
- Untracked files at root (do NOT `git add -A`): `src/app/status/` (+ `page.module.css`), `src/lib/status/`, `AGENTS.md` (untracked — likely auto-generated), `supabase/migrations/20261217000000_github_notes_access.sql`. **Need an owner decision: commit as a separate commit or remove.** See Open items in the workspace plan.
- Backend already has the GitHub OAuth/notes routes (`src/app/api/v1/auth/github/*`, `/api/v1/github/repos/*`, `/api/v1/github/notes/*`, `/api/v1/auth/captcha`, `/api/v1/feature-flags` from commit `2539195`).
- Known gap: **no** `/api/cron/repository-reconciliation` or `/api/workflows/repository-update` — the Client's cron workflow was removed on 2026-12-20 because neither endpoint exists. Revive by implementing both routes here first.

## Versions / pins

| Key | Value |
|---|---|
| Package | `notebooks-backend` |
| Version | `0.1.0` |
| packageManager | `pnpm@12.18.0` (engines: node >= 20.9.0) |
| next | `16.4.6` |
| react | `19.3.1` |
| typescript | `5.9.3` |
| `@supabase/supabase-js` | `2.100.0` — **mismatched with Client's `^2.119.0`**; reconcile before Supabase work begins |
| `@mdx-js/mdx` / katex / rehype-katex | `3.1.1` / `0.19.1` / `7.0.1` |
| Tests | vitest 3.2.4 (`vitest run --passWithNoTests`) |

Env (from `.env.example`): `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `KV_REST_API_URL`/`KV_REST_API_TOKEN`, `QSTASH_*`, `APP_BASE_URL`, `CORS_ALLOWED_ORIGINS`, `TURNSTILE_SECRET_KEY`/`TURNSTILE_SITE_KEY`, `DESMOS_API_KEY`, GitHub OAuth (`GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`/`GITHUB_REDIRECT_URI`), optional `GROQ_API_KEY_*`. Never commit `.env.local`.

## E2E test playbook

Prerequisites:
- Supabase account exists (staging/isolated); migrations applied; `supabase/migrations/20261217000000_github_notes_access.sql` (untracked) landed or decision recorded — `/api/v1/github/*` is not usable end-to-end until it is.
- `pnpm install` → `pnpm test` → `pnpm typecheck` → `pnpm build` — record counts.

Smoke (curl, against the running instance):
- Public: `GET /api/v1/health`, `/api/v1/version`, `/api/v1/catalog`, `/api/v1/public-content` (cached).
- Authenticated (disposable test user): signup → login → `GET /api/v1/me` → `PUT /api/v1/me/progress` → `GET /api/v1/me`.
- GitHub routes (after migration landed + disposable GitHub app): `/api/v1/github/oauth/url` → callback → `/api/v1/github/repos` → `/api/v1/github/notes/[owner]/[repo]`.
- Confirm CORS allowlist rejects unknown origins; confirm rate limits trigger per client.

Contract check (every E2E run): compare `src/app/api/v1/**/route.ts` route inventory and each route's response shape against `../plans/backend-contract.md` and `NoteBooks-Developers/src/api/v1/openapi.json`. Note mismatches in the Verification log.

Supabase section (deferred to a later session — stub): `supabase migration list` → `supabase test db` → migration `20261217000000_github_notes_access.sql` → verify `/api/v1/github/*`. Use Supabase MCP tools only after explicit go-ahead.

## Upgrade playbook

1. Bump `@supabase/supabase-js` last (Client is `^2.119.0`; reconcile direction + lockfile first).
2. Bump `next` → `react` → `typescript` → `pnpm` in that order.
3. `pnpm install`; refresh lockfile; verify CI frozen-lockfile install.
4. Regenerate types with `supabase generate types` later; bump lockfile; verify CI; tag.

## Verification log

| Date | Commands | Result | Notes |
|---|---|---|---|
| 2026-12-21 | `pnpm typecheck` baseline | record on first run | committed tree; WIP excluded |
| | | | |
