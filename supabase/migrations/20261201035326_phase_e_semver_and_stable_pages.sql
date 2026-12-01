alter table public.api_feature_flags
  drop constraint if exists api_feature_flags_minimum_client_version_check;

alter table public.api_feature_flags
  add constraint api_feature_flags_minimum_client_version_check
  check (
    char_length(minimum_client_version) <= 64
    and minimum_client_version ~
      '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$'
  );

create index if not exists api_client_keys_client_created_key_idx
  on public.api_client_keys (client_id, created_at desc, key_id desc);

create unique index if not exists api_client_keys_one_active_per_client_idx
  on public.api_client_keys (client_id)
  where status = 'active';

create index if not exists api_audit_events_created_id_idx
  on public.api_audit_events (created_at desc, id desc);

create or replace function public.get_api_client_keys_latest(p_client_ids text[])
returns table (
  client_id text,
  key_id text,
  public_key text,
  public_key_fingerprint text,
  status text,
  created_at timestamptz,
  revoked_at timestamptz
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    keys.client_id,
    keys.key_id,
    keys.public_key,
    keys.public_key_fingerprint,
    keys.status,
    keys.created_at,
    keys.revoked_at
  from pg_catalog.unnest(p_client_ids) as clients(client_id)
  cross join lateral (
    select
      k.client_id,
      k.key_id,
      k.public_key,
      k.public_key_fingerprint,
      k.status,
      k.created_at,
      k.revoked_at
    from public.api_client_keys k
    where k.client_id = clients.client_id
    order by k.created_at desc, k.key_id desc
    limit 10
  ) keys
  where pg_catalog.cardinality(p_client_ids) between 1 and 100
  order by keys.client_id, keys.created_at desc, keys.key_id desc;
$$;

create or replace function public.get_api_error_page(
  p_after_occurred_at timestamptz,
  p_after_request_id uuid,
  p_limit integer
)
returns table (
  request_id uuid,
  occurred_at timestamptz,
  code text,
  status smallint,
  operation_id text,
  client_id text
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    e.request_id,
    e.occurred_at,
    e.code,
    e.status,
    e.operation_id,
    e.client_id
  from public.api_error_events e
  where e.occurred_at >= now() - interval '90 days'
    and e.occurred_at <= now()
    and (
      (p_after_occurred_at is null and p_after_request_id is null)
      or (
        p_after_occurred_at is not null
        and p_after_request_id is not null
        and (e.occurred_at, e.request_id) < (p_after_occurred_at, p_after_request_id)
      )
    )
  order by e.occurred_at desc, e.request_id desc
  limit least(greatest(coalesce(p_limit, 1), 1), 101);
$$;

create or replace function public.get_api_audit_page(
  p_after_created_at timestamptz,
  p_after_id uuid,
  p_limit integer
)
returns table (
  id uuid,
  event_type text,
  actor_id text,
  client_id text,
  target_id text,
  outcome text,
  request_id text,
  created_at timestamptz
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    e.id,
    e.event_type,
    e.actor_id,
    e.client_id,
    e.target_id,
    e.outcome,
    e.request_id,
    e.created_at
  from public.api_audit_events e
  where (
    (p_after_created_at is null and p_after_id is null)
    or (
      p_after_created_at is not null
      and p_after_id is not null
      and (e.created_at, e.id) < (p_after_created_at, p_after_id)
    )
  )
  order by e.created_at desc, e.id desc
  limit least(greatest(coalesce(p_limit, 1), 1), 101);
$$;

revoke all on function public.get_api_client_keys_latest(text[])
from public, anon, authenticated;
grant execute on function public.get_api_client_keys_latest(text[])
to service_role;

revoke all on function public.get_api_error_page(timestamptz, uuid, integer)
from public, anon, authenticated;
grant execute on function public.get_api_error_page(timestamptz, uuid, integer)
to service_role;

revoke all on function public.get_api_audit_page(timestamptz, uuid, integer)
from public, anon, authenticated;
grant execute on function public.get_api_audit_page(timestamptz, uuid, integer)
to service_role;