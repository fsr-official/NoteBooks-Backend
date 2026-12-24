# NoteBooks-Backend — agent guide

Server build (not static export): the only place that holds secrets (Supabase, Upstash, QStash, GitHub, Turnstile, Groq) and the only holder of `/api/v1` routes.

- **Do not commit the working tree as-is** (2026-12-21): untracked WIP exists — `src/app/status/` (+ `page.module.css`), `src/lib/status/`, untracked `AGENTS.md` (possibly auto-generated), `supabase/migrations/20261217000000_github_notes_access.sql`. Need an owner decision: commit as a separate commit or remove. Never `git add -A`.
- Known gap: no `/api/cron/repository-reconciliation` or `/api/workflows/repository-update` — the Client's cron workflow was removed on 2026-12-20 because neither endpoint exists. Revive by implementing both routes here first.
- `@supabase/supabase-js` is `2.100.0`; the Client uses `^2.119.0` — reconcile before Supabase work begins.
- Never commit `.env.local` / real keys. Only the publishable env in `.env.example` (placeholders).
- Frozen pins: `pnpm@12.18.0`, node >= 20.9.0, next 16.4.6, react 19.3.1, typescript 5.9.3.
- Use Supabase MCP tools only after explicit go-ahead.
- Workspace plan home: [`../plans/INDEX.md`](../plans/INDEX.md). Playbook: [`PLAN.md`](./PLAN.md).
