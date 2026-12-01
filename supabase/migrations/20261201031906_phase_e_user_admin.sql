alter table public.api_client_keys
  drop constraint if exists api_client_keys_status_check;

alter table public.api_client_keys
  add constraint api_client_keys_status_check
  check (status in ('active', 'revoked', 'superseded'));

alter table public.api_client_keys
  drop constraint if exists api_client_keys_check;

alter table public.api_client_keys
  add constraint api_client_keys_status_revoked_at_check
  check (
    (status = 'active' and revoked_at is null)
    or (status in ('revoked', 'superseded') and revoked_at is not null)
  );

alter table public.api_clients
  add column last_seen_at timestamptz;

create table public.api_user_progress (
  user_id uuid primary key references auth.users (id) on delete cascade,
  value jsonb not null check (jsonb_typeof(value) = 'object'),
  revision uuid not null default gen_random_uuid(),
  updated_at timestamptz not null default now()
);

create table public.api_user_settings (
  user_id uuid primary key references auth.users (id) on delete cascade,
  value jsonb not null check (jsonb_typeof(value) = 'object'),
  revision uuid not null default gen_random_uuid(),
  updated_at timestamptz not null default now()
);

create table public.api_feature_flags (
  singleton boolean primary key default true check (singleton),
  mdx_enabled boolean not null,
  mdx_styled_rendering boolean not null,
  minimum_client_version text not null
    check (minimum_client_version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
  updated_at timestamptz not null default now(),
  updated_by text not null check (char_length(updated_by) between 1 and 128)
);

insert into public.api_feature_flags (
  singleton,
  mdx_enabled,
  mdx_styled_rendering,
  minimum_client_version,
  updated_at,
  updated_by
)
values (true, true, false, '2.6.0', now(), 'system');

create table public.api_usage_events (
  id uuid primary key default gen_random_uuid(),
  client_id text not null,
  occurred_at timestamptz not null,
  status smallint not null check (status between 100 and 599)
);

create index api_usage_events_occurred_at_idx
  on public.api_usage_events (occurred_at desc);
create index api_usage_events_client_occurred_at_idx
  on public.api_usage_events (client_id, occurred_at desc);

create table public.api_error_events (
  request_id uuid primary key,
  occurred_at timestamptz not null,
  code text not null check (char_length(code) between 1 and 64),
  status smallint not null check (status between 400 and 599),
  operation_id text not null check (char_length(operation_id) between 1 and 128),
  client_id text check (client_id is null or char_length(client_id) <= 64)
);

create index api_error_events_occurred_at_idx
  on public.api_error_events (occurred_at desc, request_id desc);
create index api_error_events_client_occurred_at_idx
  on public.api_error_events (client_id, occurred_at desc)
  where client_id is not null;

create or replace function public.create_api_client(
  p_id text,
  p_name text,
  p_type text,
  p_scopes text[],
  p_rate_limit_requests integer,
  p_rate_limit_window_seconds integer,
  p_rate_limit_burst integer,
  p_key_id text,
  p_public_key text,
  p_public_key_fingerprint text
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  insert into public.api_clients (
    id,
    name,
    type,
    scopes,
    rate_limit_requests,
    rate_limit_window_seconds,
    rate_limit_burst
  )
  values (
    p_id,
    p_name,
    p_type,
    p_scopes,
    p_rate_limit_requests,
    p_rate_limit_window_seconds,
    p_rate_limit_burst
  );

  if p_type = 'first-party-server' then
    insert into public.api_client_keys (
      client_id,
      key_id,
      public_key,
      public_key_fingerprint
    )
    values (p_id, p_key_id, p_public_key, p_public_key_fingerprint);
  elsif p_key_id is not null or p_public_key is not null
      or p_public_key_fingerprint is not null then
    raise exception 'public clients cannot register signing keys';
  end if;
end;
$$;

create or replace function public.rotate_api_client_key(
  p_client_id text,
  p_expected_key_id text,
  p_key_id text,
  p_public_key text,
  p_public_key_fingerprint text,
  p_rotated_at timestamptz
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  active_key_id text;
  client_type text;
begin
  select c.type
  into client_type
  from public.api_clients c
  where c.id = p_client_id
  for update;

  if not found then
    raise exception 'client not found' using errcode = 'P0002';
  end if;
  if client_type <> 'first-party-server' then
    raise exception 'client does not support signing keys' using errcode = '22023';
  end if;

  select k.key_id
  into active_key_id
  from public.api_client_keys k
  where k.client_id = p_client_id and k.status = 'active'
  for update;

  if active_key_id is distinct from p_expected_key_id then
    raise exception 'active key changed during rotation' using errcode = '40001';
  end if;

  if active_key_id is not null then
    update public.api_client_keys
    set status = 'superseded', revoked_at = p_rotated_at
    where client_id = p_client_id
      and key_id = active_key_id
      and status = 'active';
  end if;

  insert into public.api_client_keys (
    client_id,
    key_id,
    public_key,
    public_key_fingerprint,
    status,
    created_at
  )
  values (
    p_client_id,
    p_key_id,
    p_public_key,
    p_public_key_fingerprint,
    'active',
    p_rotated_at
  );
end;
$$;

create or replace function public.record_api_telemetry(
  p_request_id uuid,
  p_client_id text,
  p_operation_id text,
  p_status smallint,
  p_error_code text,
  p_occurred_at timestamptz
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_status < 100 or p_status > 599
     or p_operation_id is null
     or char_length(p_operation_id) < 1
     or char_length(p_operation_id) > 128
     or (p_client_id is not null and char_length(p_client_id) > 64)
     or (p_status >= 400 and (
       p_request_id is null
       or p_error_code is null
       or char_length(p_error_code) < 1
       or char_length(p_error_code) > 64
     )) then
    raise exception 'invalid telemetry record';
  end if;

  if p_client_id is not null then
    insert into public.api_usage_events (client_id, occurred_at, status)
    values (p_client_id, p_occurred_at, p_status);

    update public.api_clients
    set last_seen_at = greatest(coalesce(last_seen_at, p_occurred_at), p_occurred_at)
    where id = p_client_id;
  end if;

  if p_status >= 400 then
    insert into public.api_error_events (
      request_id,
      occurred_at,
      code,
      status,
      operation_id,
      client_id
    )
    values (
      p_request_id,
      p_occurred_at,
      p_error_code,
      p_status,
      p_operation_id,
      p_client_id
    )
    on conflict (request_id) do nothing;
  end if;

  delete from public.api_usage_events
  where occurred_at < p_occurred_at - interval '90 days';

  delete from public.api_error_events
  where occurred_at < p_occurred_at - interval '90 days';
end;
$$;

create or replace function public.get_api_usage_page(
  p_from timestamptz,
  p_to timestamptz,
  p_after_client_id text,
  p_limit integer
)
returns table (
  client_id text,
  request_count bigint,
  error_count bigint,
  status_counts jsonb
)
language sql
stable
security invoker
set search_path = ''
as $$
  with by_status as (
    select e.client_id, e.status, count(*)::bigint as total
    from public.api_usage_events e
    where e.occurred_at >= p_from
      and e.occurred_at < p_to
      and e.occurred_at >= now() - interval '90 days'
      and (p_after_client_id is null or e.client_id > p_after_client_id)
    group by e.client_id, e.status
  )
  select
    s.client_id,
    sum(s.total)::bigint,
    sum(s.total) filter (where s.status >= 400)::bigint,
    jsonb_object_agg(s.status::text, s.total)
  from by_status s
  group by s.client_id
  order by s.client_id
  limit p_limit;
$$;

alter table public.api_user_progress enable row level security;
alter table public.api_user_progress force row level security;
alter table public.api_user_settings enable row level security;
alter table public.api_user_settings force row level security;
alter table public.api_feature_flags enable row level security;
alter table public.api_feature_flags force row level security;
alter table public.api_usage_events enable row level security;
alter table public.api_usage_events force row level security;
alter table public.api_error_events enable row level security;
alter table public.api_error_events force row level security;

revoke all on table
  public.api_user_progress,
  public.api_user_settings,
  public.api_feature_flags,
  public.api_usage_events,
  public.api_error_events
from public, anon, authenticated;

grant select, insert, update, delete on table
  public.api_user_progress,
  public.api_user_settings,
  public.api_feature_flags,
  public.api_usage_events,
  public.api_error_events
to service_role;

revoke all on function public.record_api_telemetry(
  uuid, text, text, smallint, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.record_api_telemetry(
  uuid, text, text, smallint, text, timestamptz
) to service_role;

revoke all on function public.create_api_client(
  text, text, text, text[], integer, integer, integer, text, text, text
) from public, anon, authenticated;
grant execute on function public.create_api_client(
  text, text, text, text[], integer, integer, integer, text, text, text
) to service_role;

revoke all on function public.rotate_api_client_key(
  text, text, text, text, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.rotate_api_client_key(
  text, text, text, text, text, timestamptz
) to service_role;

revoke all on function public.get_api_usage_page(
  timestamptz, timestamptz, text, integer
) from public, anon, authenticated;
grant execute on function public.get_api_usage_page(
  timestamptz, timestamptz, text, integer
) to service_role;