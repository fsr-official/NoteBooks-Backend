create table public.api_clients (
  id text primary key
    check (id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$'),
  name text not null
    check (char_length(btrim(name)) between 1 and 128),
  type text not null
    check (type in ('first-party-public', 'first-party-server')),
  scopes text[] not null default '{}'
    check (scopes <@ array[
      'read:catalog',
      'read:notes',
      'read:media',
      'user:data',
      'admin:*'
    ]::text[]),
  rate_limit_requests integer not null default 120
    check (rate_limit_requests between 1 and 100000),
  rate_limit_window_seconds integer not null default 60
    check (rate_limit_window_seconds between 1 and 86400),
  rate_limit_burst integer not null default 30
    check (rate_limit_burst between 1 and 10000),
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (type <> 'first-party-public' or not ('admin:*' = any(scopes)))
);

create table public.api_client_keys (
  client_id text not null
    references public.api_clients (id) on delete cascade,
  key_id text not null
    check (key_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$'),
  public_key text not null
    check (public_key ~ '^[A-Za-z0-9+/]{43}=$'),
  public_key_fingerprint text not null
    check (public_key_fingerprint ~ '^sha256:[a-f0-9]{64}$'),
  status text not null default 'active'
    check (status in ('active', 'revoked')),
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  primary key (client_id, key_id),
  check (
    (status = 'active' and revoked_at is null)
    or (status = 'revoked' and revoked_at is not null)
  )
);

create table public.api_audit_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null
    check (event_type in (
      'auth.failure',
      'client.created',
      'client.updated',
      'client.disabled',
      'client.enabled',
      'key.rotated',
      'key.revoked',
      'rate-limit.updated',
      'feature-flags.updated'
    )),
  actor_id text not null
    check (char_length(actor_id) between 1 and 128),
  client_id text
    check (client_id is null or client_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$'),
  target_id text
    check (target_id is null or char_length(target_id) between 1 and 64),
  outcome text not null
    check (outcome in ('success', 'denied', 'failure')),
  request_id text
    check (request_id is null or char_length(request_id) between 1 and 128),
  created_at timestamptz not null default now()
);

create index api_audit_events_created_at_idx
  on public.api_audit_events (created_at desc);
create index api_audit_events_client_created_at_idx
  on public.api_audit_events (client_id, created_at desc)
  where client_id is not null;

alter table public.api_clients enable row level security;
alter table public.api_clients force row level security;
alter table public.api_client_keys enable row level security;
alter table public.api_client_keys force row level security;
alter table public.api_audit_events enable row level security;
alter table public.api_audit_events force row level security;

revoke all on table
  public.api_clients,
  public.api_client_keys,
  public.api_audit_events
from public, anon, authenticated;

grant select, insert, update, delete on table
  public.api_clients,
  public.api_client_keys,
  public.api_audit_events
to service_role;