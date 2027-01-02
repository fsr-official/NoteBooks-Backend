# NoteBooks-Backend — agent guide

Server build (not static export): the only place that holds secrets (Supabase, Upstash, GitHub, Turnstile, Groq) and the only holder of `/api/v1` routes. Deployed on Vercel at `notebooks-backend.vercel.app`.

- **Webhook redesign (2027-01) is the current architecture.** `POST /api/webhooks/github` verifies a **per-repo** HMAC secret from the `github_webhook_secrets` table (`whsec_…`, generated in the admin panel `/admin`, stored plaintext because HMAC needs the shared secret). It compares the push head against `github_webhook_secrets.last_synced_commit_sha` and returns `202 changed` / `200 unchanged`. **Nothing else exists:** no QStash worker, no enqueue, no manifest rebuild call — `manifest-rebuild.ts` has zero callers, and the checkpoint column is never written (open gap, workspace `TODOME.md` #6). Do not claim reconciliation works end-to-end.
- The old global-secret flow is gone: `GITHUB_WEBHOOK_SECRET` in env is obsolete (nothing reads it); `REPOSITORY_UPDATE_WORKER_URL`, `QSTASH_*` are vestigial (status-page checklist only).
- GitHub is an **OAuth App**, not a GitHub App. Backend-mediated flows: `GET /api/v1/github/oauth/url` → callback stores AES-256-GCM-encrypted token in `api_github_tokens`. `GITHUB_APP_TOKEN` is a read-only PAT used only by the (orphaned) manifest rebuild for `raw.githubusercontent.com`/`api.github.com` reads.
- **Admin** = Supabase user JWT (`api_admin_users` row) + client credential with `admin:*` scope → `/api/v1/admin/{clients,repositories,feature-flags,usage,errors,audit}`. Admin panel at `/admin` (repositories: list/register/revoke/rotate).
- Content is served from Redis index documents `notebooks:public-index:v1:{group}-tree:*` / `github_repositories:*` and verified-bytes cache `notebooks:backend:api:v1:verified-content:{sha256}` (24h). Every public-content byte is re-verified (git blob SHA-1) before serving.
- `@supabase/supabase-js` is `^2.120.1`; the Client uses `^2.119.0` — both on the 2.12x line; fine for Supabase work.
- Never commit `.env.local` / real keys. Only the publishable env in `.env.example` (placeholders). Note: `GITHUB_TOKEN_ENCRYPTION_KEY` (AES-GCM key for `api_github_tokens`) is **not in `.env.example`** and if unset, tokens are stored **plaintext** — set it everywhere, and keep it secret.
- Frozen pins: `pnpm@12.18.0`, node >= 20.9.0, next 16.4.6, react 19.3.1, typescript 5.9.3.
- Use Supabase MCP tools only after explicit go-ahead. `github_webhook_secrets` migration (`20261228000000`) verified live 2027-01-02 (RLS enabled + forced, no policies, service-role-only DML).
- State (2027-01-02): `main` pushed, clean tree, typecheck clean, **217/217 tests across 18 files**. Playbook: [`PLAN.md`](./PLAN.md). Workspace design: [`../DESIGN.md`](../DESIGN.md).
- Branch policy: `main` is production, use task branches. Never push unreviewed WIP.
- Backend `CLIENT.md` describes the deleted QStash enqueue contract and is obsolete.
