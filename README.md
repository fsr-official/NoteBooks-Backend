# NoteBooks Backend

The v2.6 API service for NoteBooks-Client and NoteBooks-Electron. The
normative API contract and canonical test fixtures belong to
NoteBooks-Developers; this repository owns the server implementation and its
provider-side tests.

Only this service may hold server credentials or access privileged data
services. Development and tests must use isolated non-production resources.
Do not copy production environment values into this repository.

The Git remote is `https://github.com/fsr-official/NoteBooks-Backend`. No
Vercel project, production domain, or deployment is configured in this
repository.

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
`99f331b1813036b758bfe29ab6e0c452a6785245`; they do not copy contract files
into this repository. The approved OpenAPI does not define HTTP byte-range
responses, so media requests return the complete verified representation.

The read-route suite loads `src/api/v1/openapi.json` and the canonical
fixtures from a Developers checkout at that commit:

```bash
git clone https://github.com/fsr-official/NoteBooks-Developers ../NoteBooks-Developers
git -C ../NoteBooks-Developers checkout 99f331b1813036b758bfe29ab6e0c452a6785245
```

Set `NOTEBOOKS_DEVELOPERS_ROOT` to use a different checkout location. The suite
fails fast if the checkout is missing or is at a different commit.

## v2 publication lanes

Two routes carry the v2 publication slice. Both run in the Node.js runtime and both answer
with the shared JSON error envelope and a request identifier.

### `POST /api/v1/repo-update`

The signed callback. It is outside the `X-Client-ID` scheme and outside Redis: the caller is a
GitHub workflow inside a registered repository, and it is authenticated by an HMAC-SHA256
signature over the exact raw request body, sent as `X-NoteBooks-Signature: sha256=<hex>`.

The processing order is fixed:

1. the body limit (`WEBHOOK_MAX_BODY_BYTES`) is enforced before the body is parsed;
2. the repository named by the body is resolved in the registry, and that repository's current
   and previous secrets are loaded — nothing the body says is trusted yet;
3. the signature is verified over the exact raw bytes in constant time, against either the
   current or the previous secret;
4. the envelope is validated strictly, including unknown fields, and the branch must be the
   registered default branch;
5. the delivery is applied by `apply_repository_update`, which performs the dedupe, the
   stale-run check, and the head update in one transaction.

Outcomes are stable: an accepted delivery answers `200` with `{"outcome":"updated"}`, or with
`duplicate`, `stale`, or `ignored`. A missing or invalid signature answers `401`, an oversized
body answers `413`, a malformed body or an unknown field answers `400`, and a transient
database or configuration failure answers `5xx`. An unknown repository is answered exactly like
a bad signature, so the endpoint never discloses which repositories are registered.

The endpoint needs `WEBHOOK_MAX_BODY_BYTES`, `WEBHOOK_SECRET_MASTER_KEY` (base64, 32 bytes),
and `WEBHOOK_SECRET_KEY_VERSION`. A secret stored under another key version is never used. No
secret, signature, or raw body is logged.

### `GET /api/v1/server/{path...}`

The manifest pointer. It requires a registered first-party client with the `read:catalog`
scope, and it answers with the pointer to the published manifest and never with the manifest
body or any file bytes:

```json
{
  "schemaVersion": 1,
  "path": "science",
  "repository": "fsr-official/NCERT-Science",
  "revision": "<commit sha>",
  "manifestUrl": "https://raw.githubusercontent.com/fsr-official/NCERT-Science/<commit sha>/build/files.json"
}
```

The response carries an `ETag` and `Cache-Control: public, max-age=60, s-maxage=60,
must-revalidate` for a first-party caller, and answers `304` for a matching `If-None-Match`.
The API-key lane answers `private, no-cache, must-revalidate` and is not implemented yet.

A subject that is not registered answers `404 NOT_FOUND`. A registered subject that has not
published a head yet answers `503 REPOSITORY_NOT_READY`. The requested path is read from the
raw request target: an encoded separator, a dot segment, an invalid encoding, or a query
string is rejected with `400`.

## Shared contracts and limits

Shared rules live in these modules, and feature modules do not re-declare them:

- `src/lib/limits.ts` — request body limits, pagination, cache directives and lifetimes, upstream
  size limits and timeouts, and every rate-limit table
- `src/lib/patterns.ts` — shared identifier, digest, commit, and ETag patterns
- `src/lib/raw-path.ts` — the raw request-target helpers used by the routes that accept a path,
  so an encoded separator or a dot segment is rejected before it is decoded
- `src/lib/api-v2/contracts.ts` — the frozen v2 callback envelope and pointer response contracts,
  including the strict envelope parser, the HMAC signature format, and the required
  `WEBHOOK_MAX_BODY_BYTES` configuration

Changing a value in `src/lib/limits.ts` changes the public contract, so it must update the matching
test and be recorded as a contract change.

## Database

The Postgres schema is owned by `supabase/migrations` and must be the only
source of database objects. Besides the API client registry and telemetry
tables, the schema provides the account identity, AI provider control and
usage, and page-view metric objects that the implemented routes require:

- `accounts`, `account_sessions` — provisioned by the `auth.users` signup
  trigger, read and updated by `/api/v1/me` routes
- `ai_usage_events`, `get_ai_usage_summary` — per-account AI usage
- `ai_provider_key_controls`, `ai_provider_key_metrics`,
  `get_active_ai_provider_key_slots`, `record_ai_provider_key_usage`,
  `record_ai_provider_key_rate_limit` — provider key health and metering
- `website_page_metrics`, `record_website_page_view` — page-view counters

Every one of these tables forces RLS and is reachable only through the
service-role client; `anon` and `authenticated` have no privileges. The
migration that introduces them
(`supabase/migrations/20261207120000_recover_account_ai_and_page_metrics.sql`)
is idempotent, so it can also be applied to a database that already carries
these objects.

### v2 publication slice

The v2 pointer and callback lanes use their own tables, introduced by
`supabase/migrations/20261208120000_v2_publication_slice.sql`:

- `api_content_repositories` — the approved repository registry: subject path,
  full name, default branch, manifest path, allowed workflow, and active state
- `api_repository_secrets` — the per-repository callback secret, stored as
  AES-256-GCM ciphertext with its IV and authentication tag
- `api_repository_heads` — the published head for each repository
- `api_webhook_deliveries` — the delivery log, keyed by the SHA-256 of the
  exact raw callback body

The write path is a single atomic function, `apply_repository_update`, which
performs the delivery dedupe, the stale-run check, and the head update in one
transaction, so a delayed or concurrent delivery can never move the head
backwards. `rotate_repository_secret` installs a new current secret and demotes
the old one to previous, and `prune_webhook_deliveries` applies the delivery
retention period.

The service role reads these tables and executes the functions; it never
writes the tables directly. `anon` and `authenticated` have no privileges on
either the tables or the functions.

The master key that encrypts the callback secrets exists only in the Backend
server environment (`WEBHOOK_SECRET_MASTER_KEY`, together with
`WEBHOOK_SECRET_KEY_VERSION`). It is never stored in the database, and no
environment value belongs in this repository.

### Verifying the schema locally

Verify the schema locally with an isolated stack that has its own project ID,
never the pre-existing project in `supabase/config.toml`:

```bash
cp -r supabase /tmp/nb-db-verify/supabase
sed -i 's/^project_id = .*/project_id = "notebooks-backend-verification"/' \
  /tmp/nb-db-verify/supabase/config.toml
supabase start --workdir /tmp/nb-db-verify
supabase db reset --workdir /tmp/nb-db-verify
supabase test db --workdir /tmp/nb-db-verify
```

`supabase test db` runs the pgTAP suites in `supabase/tests`, which cover
schema, RLS, privileges, and behavior for the objects above. Use only
local, generated credentials; never run these commands against a linked or
hosted project.
