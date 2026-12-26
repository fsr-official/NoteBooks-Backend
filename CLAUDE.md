# NoteBooks-Backend — agent guide

Server build (not static export): the only place that holds secrets (Supabase, Upstash, QStash, GitHub, Turnstile, Groq) and the only holder of `/api/v1` routes.

- **Do not commit the working tree as-is** (2026-12-21): untracked WIP exists — `src/app/status/` (+ `page.module.css`), `src/lib/status/`, untracked `AGENTS.md` (possibly auto-generated), `supabase/migrations/20261217000000_github_notes_access.sql`. Need an owner decision: commit as a separate commit or remove. Never `git add -A`.
- Repository reconciliation (2026-12-25, `2515194`, merged to main and pushed 2026-12-25): `POST /api/workflows/repository-update` is the QStash worker (signature-verified, replay-deduped, 5-slot Redis semaphore, 429 + `Retry-After: 30` when saturated). The old `/api/cron/repository-reconciliation` route and `src/workflows/*` (Vercel Workflow) were removed. **Nothing enqueues jobs yet** — no GitHub webhook, no QStash Schedule, no admin trigger; Client enqueue helpers have no callers. Don't claim reconciliation works end-to-end.
- `GET /api/v1/public-indexes/{group}/links` (2026-12-25): same tree index as `/tree`, decorated with `ref` (commitSha else branch), `rawUrl` (raw.githubusercontent.com) and `blobUrl` per entry. Lets the Client load file bytes directly from GitHub instead of proxying through `/api/v1/public-content`. Scope `read:catalog`; uncommitted on `main`.
- `@supabase/supabase-js` is `^2.120.1`; the Client uses `^2.119.0` — both on the 2.12x line; fine for Supabase work.
- `GITHUB_APP_TOKEN` env var drives the reconciliation Octokit client (`getOctokit()` in `src/lib/repository-sync.ts`, read per-call).
- Never commit `.env.local` / real keys. Only the publishable env in `.env.example` (placeholders).
- Frozen pins: `pnpm@12.18.0`, node >= 20.9.0, next 16.4.6, react 19.3.1, typescript 5.9.3.
- Use Supabase MCP tools only after explicit go-ahead.
- Workspace plan home: [`../plans/INDEX.md`](../plans/INDEX.md). Playbook: [`PLAN.md`](./PLAN.md).
