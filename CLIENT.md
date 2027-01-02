# Client enqueue wiring — OBSOLETE (2027-01)

This document described the 2026-12 QStash enqueue contract:

- `POST /api/workflows/repository-update` (QStash worker, signature-verified, 5-slot Redis semaphore),
- `src/lib/repository-sync.ts`, `src/lib/repository-update-job.ts`, `src/lib/manifest-rebuild.ts` enqueuer wiring,
- `POST /api/webhooks/github` with a single global `GITHUB_WEBHOOK_SECRET`,
- `POST /api/v1/github/repos/[owner]/[repo]/enqueue` and `GET/POST …/webhook` (user-token webhook registration).

**All of the above were removed in the 2027-01 webhook redesign** (commit `5350b4f` and follow-ups). There is no QStash anywhere in this repository, no enqueue endpoint, and no repository-update worker. The current design:

- `POST /api/webhooks/github` verifies a **per-repo** HMAC secret from the `github_webhook_secrets` table (generated in the admin panel `/admin`, stored plaintext because HMAC needs the shared secret). It compares the push head against `github_webhook_secrets.last_synced_commit_sha` and returns `202 changed` / `200 unchanged`.
- The checkpoint column is never written today and nothing rebuilds content on push (open design gap — see workspace `TODOME.md` #6).
- GitHub is an OAuth App; the backend mediates `oauth/url` → callback; `GITHUB_APP_TOKEN` is a read-only PAT used only by the (orphaned) manifest rebuild.
- No backend endpoint enqueues rebuilds; `QSTASH_*` env vars are vestigial (status-page checklist only).

For the current picture see [`../DESIGN.md`](../DESIGN.md) at the workspace root and [`CLAUDE.md`](./CLAUDE.md). This file is kept only as a historical pointer and may be deleted.
