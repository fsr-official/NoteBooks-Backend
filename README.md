# NoteBooks Backend

The v2.x API service for NoteBooks-Client and NoteBooks-App. The
normative API contract and canonical test fixtures belong to
NoteBooks-Developers; this repository owns the server implementation and its
provider-side tests.

Only this service may hold server credentials or access privileged data
services. Development and tests must use isolated non-production resources.
Do not copy production environment values into this repository.

Hosted on Vercel at `notebooks-backend.vercel.app`. The GitHub remote is
`fsr-official/NoteBooks-Backend`. Deploys via Vercel on push to `main`.

## Public read API

The Next.js App Router exposes the approved public `GET /api/v1` catalog,
note, bundle, media, health, and version routes. They run in the Node.js
runtime. Redis-backed read models are loaded from these keys:

- `notebooks:public-index:v1:{group}-tree:json|jsonl` — per-group tree index
  (`{group} ∈ commerce | developer | humanities | lowersecondary | science`),
  a map of `{key → PublicFileRecord{branch, commitSha, filePath, fileSha, repository, repositoryId, root}}`
- `notebooks:public-index:v1:github_repositories:json|jsonl` — repository index
  keyed by `owner/repo`
- `notebooks:backend:api:v1:verified-content:{sha256}` — verified file bytes,
  24h TTL, re-verified (sha256) on every read

GitHub reads are constructed only for `raw.githubusercontent.com` (file bytes,
blob SHA-1 verified against the tree index) and `api.github.com` (commit/tree
metadata, user-context contents API). Content is served only after SHA
verification and size checks. Rate limits, nonce replay protection, and the
key denylist also live in Redis. Configure `KV_REST_API_URL` and
`KV_REST_API_TOKEN` only in an isolated development or deployment environment;
no environment values are committed here.

The API contract and canonical fixtures remain owned by Developers. Backend
tests reference the pinned Developers integration worktree; they do not copy
contract files into this repository. The approved OpenAPI does not define
HTTP byte-range responses for all routes (the media route supports ranges
explicitly).

## Webhooks & admin

`POST /api/webhooks/github` verifies a **per-repo** HMAC secret stored in the
Supabase table `github_webhook_secrets` (generated in the admin panel `/admin`,
copied into the repo's GitHub webhook settings). It only acknowledges the
push (`202 changed` / `200 unchanged`); reconciliation/rebuild is not wired.
See `../DESIGN.md` for the full system design.

Admin routes live under `/api/v1/admin/*` and require a Supabase user JWT,
a membership row in `api_admin_users`, and a client credential with the
`admin:*` scope.
