# NoteBooks Backend

The v2.6 API service for NoteBooks-Client and NoteBooks-Electron. The
normative API contract and canonical test fixtures belong to
NoteBooks-Developers; this repository owns the server implementation and its
provider-side tests.

Only this service may hold server credentials or access privileged data
services. Development and tests must use isolated non-production resources.
Do not copy production environment values into this repository.

This repository is local-only during the current v2.6 work. No Git remote,
Vercel project, production domain, or deployment is configured.

## Public read API

The Next.js App Router exposes the approved public `GET /api/v1` catalog,
note, bundle, media, health, and version routes. They run in the Node.js
runtime. Redis-backed read models are loaded from these keys:

- `notebooks:backend:api:v1:catalog` — `{ revision, items, flags }`
- `notebooks:backend:api:v1:notes` — object keyed by note ID, with each record
  containing `owner`, `repository`, `commitSha`, `path`, `sha256`, and
  `updatedAt`
- `notebooks:backend:api:v1:bundles` — object keyed by bundle ID, with pinned
  source fields and `sourceRevision`, `manifestSha256`, `manifestEntry`, and
  `bundleSha256`
- `notebooks:backend:api:v1:media` — object keyed by catalog-relative media
  path, with pinned source fields and `sha256`

GitHub reads are constructed only for `raw.githubusercontent.com`; repository
names, commit SHAs, paths, MIME types, and digests are validated from the
server-side indexes. Content is served only after SHA-256 verification and
size checks. Verified bytes are cached in Redis for one day. Configure
`KV_REST_API_URL` and `KV_REST_API_TOKEN` only in an isolated development or
deployment environment; no environment values are committed here.

The API contract and canonical fixtures remain owned by Developers. Backend
tests reference the pinned Developers integration worktree at
`31e1373dde72f151eaf4ec20a856bbffb052fe92`; they do not copy contract files
into this repository. The approved OpenAPI does not define HTTP byte-range
responses, so media requests return the complete verified representation.
