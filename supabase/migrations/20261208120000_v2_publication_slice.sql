-- v2 publication vertical slice: repository registry, encrypted callback secrets,
-- repository heads, delivery dedupe, and one atomic RPC.
--
-- This is the database half of the frozen v2 contracts (D2, D3, D6, D7 in
-- /home/user/Documents/whats.md) and the Phase 1 slice in LETS.md:
--
--   * api_content_repositories  - one approved public content repository per row
--   * api_repository_secrets    - per-repository current/previous AES-256-GCM secrets
--   * api_repository_heads      - the pointer head for each repository
--   * api_webhook_deliveries    - delivery dedupe keyed by the SHA-256 of the raw body
--   * apply_repository_update() - the single atomic write path (dedupe + ordering + head)
--
-- Deliberate decisions:
--
--   * The delivery idempotency key is the SHA-256 of the exact raw callback body (D3), not a
--     GitHub delivery ID: a GitHub Actions callback carries no delivery ID.
--   * Ordering is (run id, run attempt) and the repository is the update key (D7). A delivery
--     that is not strictly newer never moves the head backwards.
--   * Secrets are stored as ciphertext produced by the Backend. The AES-256-GCM master key
--     lives only in the Backend server environment (D6) and never enters the database, so the
--     columns below hold the IV, the authentication tag, and the ciphertext only.
--   * The manifest path is server configuration held in the registry; it is never caller input.
--   * No note content, manifest body, commit history, or user credential is stored here.
--
-- Every table forces RLS and is unreachable by anon/authenticated. Only the service role may
-- read the tables, and the only write path for heads and deliveries is the atomic RPC.

-- ---------------------------------------------------------------------------
-- api_content_repositories - the approved repository registry
-- ---------------------------------------------------------------------------

-- The updated_at trigger helper is public.set_updated_at(), owned by the earlier recovery
-- migration. It is reused rather than redeclared so there is exactly one owner.

create table if not exists public.api_content_repositories (
  id uuid primary key default gen_random_uuid(),
  subject_path text not null unique
    check (subject_path ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  repository text not null unique
    check (repository ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'),
  repository_id bigint,
  installation_id bigint,
  default_branch text not null
    check (
      default_branch ~ '^[A-Za-z0-9._/-]{1,255}$'
      and default_branch !~ '\.\.'
      and default_branch !~ '^/'
      and default_branch !~ '/$'
    ),
  manifest_path text not null
    check (
      manifest_path ~ '^[A-Za-z0-9._/-]{1,255}$'
      and manifest_path !~ '\.\.'
      and manifest_path !~ '^/'
      and manifest_path !~ '/$'
    ),
  allowed_workflow_id text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists api_content_repositories_set_updated_at
  on public.api_content_repositories;

create trigger api_content_repositories_set_updated_at
  before update on public.api_content_repositories
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- api_repository_secrets - encrypted current/previous callback secrets
-- ---------------------------------------------------------------------------

create table if not exists public.api_repository_secrets (
  id uuid primary key default gen_random_uuid(),
  repository_id uuid not null
    references public.api_content_repositories (id) on delete cascade,
  role text not null
    check (role in ('current', 'previous')),
  ciphertext bytea not null
    check (octet_length(ciphertext) > 0),
  iv bytea not null
    check (octet_length(iv) = 12),
  auth_tag bytea not null
    check (octet_length(auth_tag) = 16),
  key_version integer not null
    check (key_version >= 1),
  created_at timestamptz not null default now()
);

create unique index if not exists api_repository_secrets_current_unique
  on public.api_repository_secrets (repository_id)
  where role = 'current';

create unique index if not exists api_repository_secrets_previous_unique
  on public.api_repository_secrets (repository_id)
  where role = 'previous';

-- ---------------------------------------------------------------------------
-- api_repository_heads - the pointer head per repository
-- ---------------------------------------------------------------------------

create table if not exists public.api_repository_heads (
  repository_id uuid primary key
    references public.api_content_repositories (id) on delete cascade,
  commit_sha text not null
    check (commit_sha ~ '^[0-9a-f]{40}$'),
  branch text not null,
  run_id numeric not null
    check (run_id >= 0),
  run_attempt integer not null
    check (run_attempt >= 1),
  source text not null
    check (source in ('push', 'workflow_dispatch')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists api_repository_heads_set_updated_at
  on public.api_repository_heads;

create trigger api_repository_heads_set_updated_at
  before update on public.api_repository_heads
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- api_webhook_deliveries - delivery dedupe
-- ---------------------------------------------------------------------------

create table if not exists public.api_webhook_deliveries (
  delivery_key text primary key
    check (delivery_key ~ '^[0-9a-f]{64}$'),
  repository_id uuid
    references public.api_content_repositories (id) on delete set null,
  repository text not null,
  outcome text not null
    check (outcome in ('updated', 'duplicate', 'stale', 'ignored')),
  run_id numeric not null,
  run_attempt integer not null,
  commit_sha text not null
    check (commit_sha ~ '^[0-9a-f]{40}$'),
  source text not null
    check (source in ('push', 'workflow_dispatch')),
  received_at timestamptz not null default now()
);

create index if not exists api_webhook_deliveries_repository_received_at_idx
  on public.api_webhook_deliveries (repository_id, received_at desc);

create index if not exists api_webhook_deliveries_received_at_idx
  on public.api_webhook_deliveries (received_at desc);

-- ---------------------------------------------------------------------------
-- apply_repository_update - the single atomic write path
-- ---------------------------------------------------------------------------

create or replace function public.apply_repository_update(
  p_repository_id uuid,
  p_branch text,
  p_commit_sha text,
  p_run_id numeric,
  p_run_attempt integer,
  p_source text,
  p_delivery_key text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_repository public.api_content_repositories;
  v_head public.api_repository_heads;
  v_outcome text;
begin
  if p_delivery_key is null or p_delivery_key !~ '^[0-9a-f]{64}$' then
    raise exception 'A valid delivery key is required' using errcode = '22023';
  end if;
  if p_commit_sha is null or p_commit_sha !~ '^[0-9a-f]{40}$' then
    raise exception 'A valid commit sha is required' using errcode = '22023';
  end if;
  if p_run_id is null or p_run_id < 0 then
    raise exception 'A valid run id is required' using errcode = '22023';
  end if;
  if p_run_attempt is null or p_run_attempt < 1 then
    raise exception 'A valid run attempt is required' using errcode = '22023';
  end if;
  if p_source is null or p_source not in ('push', 'workflow_dispatch') then
    raise exception 'A valid source is required' using errcode = '22023';
  end if;

  -- Lock the registry row so concurrent callbacks for the same repository serialize.
  select *
    into v_repository
    from public.api_content_repositories
   where id = p_repository_id
     for update;
  if not found then
    raise exception 'Unknown repository' using errcode = 'P0002';
  end if;

  -- Idempotency: the same raw body is processed once (D3).
  if exists (
    select 1 from public.api_webhook_deliveries where delivery_key = p_delivery_key
  ) then
    return 'duplicate';
  end if;

  if p_branch is distinct from v_repository.default_branch then
    raise exception 'The callback branch does not match the registered default branch'
      using errcode = '22023';
  end if;

  select *
    into v_head
    from public.api_repository_heads
   where repository_id = p_repository_id
     for update;

  if not v_repository.active then
    v_outcome := 'ignored';
  elsif v_head.repository_id is null then
    v_outcome := 'updated';
  elsif (p_run_id, p_run_attempt) > (v_head.run_id, v_head.run_attempt) then
    v_outcome := 'updated';
  elsif (p_run_id, p_run_attempt) = (v_head.run_id, v_head.run_attempt) then
    v_outcome := 'ignored';
  else
    v_outcome := 'stale';
  end if;

  insert into public.api_webhook_deliveries (
    delivery_key,
    repository_id,
    repository,
    outcome,
    run_id,
    run_attempt,
    commit_sha,
    source
  ) values (
    p_delivery_key,
    p_repository_id,
    v_repository.repository,
    v_outcome,
    p_run_id,
    p_run_attempt,
    p_commit_sha,
    p_source
  );

  if v_outcome = 'updated' then
    insert into public.api_repository_heads (
      repository_id,
      commit_sha,
      branch,
      run_id,
      run_attempt,
      source
    ) values (
      p_repository_id,
      p_commit_sha,
      p_branch,
      p_run_id,
      p_run_attempt,
      p_source
    )
    on conflict (repository_id) do update
      set commit_sha = excluded.commit_sha,
          branch = excluded.branch,
          run_id = excluded.run_id,
          run_attempt = excluded.run_attempt,
          source = excluded.source,
          updated_at = now();
  end if;

  return v_outcome;
end;
$$;

-- ---------------------------------------------------------------------------
-- rotate_repository_secret - admin-side secret rotation
-- ---------------------------------------------------------------------------

-- The Backend encrypts the secret with the AES-256-GCM master key that only exists in its
-- server environment; this function stores the resulting ciphertext and enforces the
-- current/previous invariant. Rotation demotes the current secret to previous, drops the
-- older previous secret, and installs the new current secret atomically.
create or replace function public.rotate_repository_secret(
  p_repository_id uuid,
  p_ciphertext bytea,
  p_iv bytea,
  p_auth_tag bytea,
  p_key_version integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_repository_id is null
    or not exists (
      select 1 from public.api_content_repositories where id = p_repository_id
    )
  then
    raise exception 'Unknown repository' using errcode = 'P0002';
  end if;
  if p_ciphertext is null or octet_length(p_ciphertext) = 0 then
    raise exception 'A ciphertext is required' using errcode = '22023';
  end if;
  if p_iv is null or octet_length(p_iv) <> 12 then
    raise exception 'A 12-byte IV is required' using errcode = '22023';
  end if;
  if p_auth_tag is null or octet_length(p_auth_tag) <> 16 then
    raise exception 'A 16-byte authentication tag is required' using errcode = '22023';
  end if;
  if p_key_version is null or p_key_version < 1 then
    raise exception 'A valid key version is required' using errcode = '22023';
  end if;

  -- The old current secret becomes the previous secret, the older previous secret is dropped,
  -- and the new secret becomes current. At most one of each role survives.
  delete from public.api_repository_secrets
   where repository_id = p_repository_id
     and role = 'previous';

  update public.api_repository_secrets
     set role = 'previous'
   where repository_id = p_repository_id
     and role = 'current';

  insert into public.api_repository_secrets (
    repository_id,
    role,
    ciphertext,
    iv,
    auth_tag,
    key_version
  ) values (
    p_repository_id,
    'current',
    p_ciphertext,
    p_iv,
    p_auth_tag,
    p_key_version
  );

  return;
end;
$$;

-- ---------------------------------------------------------------------------
-- prune_webhook_deliveries - delivery log retention
-- ---------------------------------------------------------------------------

-- The retention period is a deployment decision, so the caller passes it in rather than the
-- database hard-coding a duration. Dedupe is only meaningful inside the retained window.
create or replace function public.prune_webhook_deliveries(p_retention_seconds integer)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  if p_retention_seconds is null or p_retention_seconds < 1 then
    raise exception 'A valid retention period is required' using errcode = '22023';
  end if;

  delete from public.api_webhook_deliveries
   where received_at < now() - make_interval(secs => p_retention_seconds);
  get diagnostics v_deleted = row_count;

  return v_deleted;
end;
$$;

-- ---------------------------------------------------------------------------
-- Row level security and privileges
-- ---------------------------------------------------------------------------

alter table public.api_content_repositories enable row level security;
alter table public.api_content_repositories force row level security;
alter table public.api_repository_secrets enable row level security;
alter table public.api_repository_secrets force row level security;
alter table public.api_repository_heads enable row level security;
alter table public.api_repository_heads force row level security;
alter table public.api_webhook_deliveries enable row level security;
alter table public.api_webhook_deliveries force row level security;

revoke all on table
  public.api_content_repositories,
  public.api_repository_secrets,
  public.api_repository_heads,
  public.api_webhook_deliveries
from public, anon, authenticated, service_role;

-- The service role reads the registry, the encrypted secrets, the head, and the delivery
-- log. It never writes them directly: heads and deliveries are written only by the atomic
-- RPC, and the registry and secrets are provisioned by an administrator with direct SQL.
grant select on table
  public.api_content_repositories,
  public.api_repository_secrets,
  public.api_repository_heads,
  public.api_webhook_deliveries
to service_role;

revoke all on function public.apply_repository_update(uuid, text, text, numeric, integer, text, text)
  from public, anon, authenticated;

grant execute on function public.apply_repository_update(uuid, text, text, numeric, integer, text, text)
  to service_role;

revoke all on function public.rotate_repository_secret(uuid, bytea, bytea, bytea, integer)
  from public, anon, authenticated;

grant execute on function public.rotate_repository_secret(uuid, bytea, bytea, bytea, integer)
  to service_role;

revoke all on function public.prune_webhook_deliveries(integer)
  from public, anon, authenticated;

grant execute on function public.prune_webhook_deliveries(integer)
  to service_role;
