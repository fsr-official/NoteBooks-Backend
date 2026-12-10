-- Recover the schema that the implemented Backend routes depend on but that no committed
-- Backend migration created:
--
--   * accounts, account_sessions            -> src/lib/api-v1/user-data.ts
--   * ai_usage_events, get_ai_usage_summary -> src/lib/api-v1/user-data.ts, src/lib/api-v1/ai-chat.ts
--   * ai_provider_key_controls/metrics and  -> src/lib/api-v1/ai-chat.ts
--     the provider-slot RPCs
--   * website_page_metrics,                 -> src/lib/api-v1/page-view.ts
--     record_website_page_view
--
-- Provenance: the canonical owner of these objects is the NoteBooks-Framework Supabase
-- project (migrations 20261113193000, 20261116100000, 20261117090000, 20261118200000,
-- 20261119120000), corroborated by the 2026-11-19 hosted schema backup in
-- /home/user/nb-backups/schema.sql. Both Framework checkouts are byte-identical for the
-- source migrations.
--
-- The statements below are deliberately idempotent so the migration can be applied to an
-- empty rebuild and to a hosted database that already carries these objects without
-- duplicating or dropping them.
--
-- Deviations from the Framework source, and why:
--   * RLS is enabled and forced, and access is granted to service_role only, matching the
--     Backend's own api_* tables. The Framework authenticated-facing policies are not
--     ported: every Backend route reaches these tables through the service-role client.
--   * accounts.role and the single-admin index are kept for parity with the hosted
--     Framework schema, but Backend administration uses public.api_admin_users.
--   * Page-view retention is split into public.prune_website_page_metrics() because the
--     Framework prune_admin_metrics() also maintained public.api_request_metrics, which
--     belongs to the Framework admin dashboard and not to this Backend.
--   * Framework-only dashboard RPCs (get_admin_dashboard_snapshot,
--     get_ai_provider_key_dashboard, set_ai_provider_key_enabled, record_api_request_metric)
--     are not ported: no Backend route calls them.

-- ---------------------------------------------------------------------------
-- Shared trigger function
-- ---------------------------------------------------------------------------

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.set_updated_at() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- accounts
-- ---------------------------------------------------------------------------

create table if not exists public.accounts (
  account_id text not null unique,
  auth_user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  role text not null default 'user',
  updated_at timestamptz not null default now()
);

alter table public.accounts add column if not exists role text not null default 'user';
alter table public.accounts add column if not exists github_user_id text;
alter table public.accounts add column if not exists github_username text;
alter table public.accounts add column if not exists user_name text;

do $$
begin
  if exists (
    select 1 from public.accounts where user_name is null
  ) then
    update public.accounts
       set user_name = coalesce(nullif(btrim(github_username), ''), account_id)
     where user_name is null;
  end if;

  if exists (
    select 1
      from information_schema.columns
     where table_schema = 'public'
       and table_name = 'accounts'
       and column_name = 'user_name'
       and is_nullable = 'YES'
  ) then
    alter table public.accounts alter column user_name set not null;
  end if;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'accounts_account_id_format'
  ) then
    alter table public.accounts
      add constraint accounts_account_id_format check (
        account_id = lower(account_id)
        and account_id ~ '^[a-z0-9][a-z0-9_-]{2,31}$'
      );
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'accounts_role_check'
  ) then
    alter table public.accounts
      add constraint accounts_role_check check (role in ('admin', 'user'));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'accounts_user_name_format'
  ) then
    alter table public.accounts
      add constraint accounts_user_name_format check (
        char_length(btrim(user_name)) between 1 and 40
      );
  end if;
end;
$$;

create unique index if not exists accounts_github_user_id_unique
  on public.accounts (github_user_id)
  where github_user_id is not null;

create unique index if not exists accounts_single_admin
  on public.accounts (role)
  where role = 'admin';

-- The account ID may be set once, from the generated form to a custom ID. After that it is
-- immutable, matching src/lib/api-v1/user-data.ts.
create or replace function public.prevent_account_id_change_after_setup()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.account_id is distinct from old.account_id
    and old.account_id !~ '^user-[a-f0-9]{12}$'
  then
    raise exception 'User ID cannot be changed after account setup';
  end if;

  return new;
end;
$$;

revoke all on function public.prevent_account_id_change_after_setup() from public, anon, authenticated;

drop trigger if exists accounts_account_id_immutable on public.accounts;

create trigger accounts_account_id_immutable
  before update of account_id on public.accounts
  for each row execute function public.prevent_account_id_change_after_setup();

drop trigger if exists accounts_set_updated_at on public.accounts;

create trigger accounts_set_updated_at
  before update on public.accounts
  for each row execute function public.set_updated_at();

-- Account provisioning happens on Supabase Auth signup; the Backend only reads and
-- updates the provisioned row.
create or replace function public.create_account_for_auth_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  requested_account_id text;
  requested_user_name text;
begin
  requested_account_id := lower(trim(new.raw_user_meta_data ->> 'account_id'));

  if requested_account_id is null or requested_account_id = '' then
    requested_account_id := 'user-' || substr(replace(new.id::text, '-', ''), 1, 12);
  end if;

  if requested_account_id !~ '^[a-z0-9][a-z0-9_-]{2,31}$' then
    raise exception 'A valid account_id is required';
  end if;

  requested_user_name := nullif(btrim(new.raw_user_meta_data ->> 'user_name'), '');
  if requested_user_name is null then
    requested_user_name := requested_account_id;
  end if;
  if char_length(requested_user_name) not between 1 and 40 then
    raise exception 'A valid user_name is required';
  end if;

  insert into public.accounts (account_id, auth_user_id, user_name)
  values (requested_account_id, new.id, requested_user_name);

  return new;
end;
$$;

revoke all on function public.create_account_for_auth_user() from public, anon, authenticated;

drop trigger if exists on_auth_user_created on auth.users;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.create_account_for_auth_user();

alter table public.accounts enable row level security;
alter table public.accounts force row level security;

revoke all on table public.accounts from public, anon, authenticated;
grant select, insert, update, delete on table public.accounts to service_role;

-- ---------------------------------------------------------------------------
-- account_sessions
-- ---------------------------------------------------------------------------

create table if not exists public.account_sessions (
  session_id uuid primary key,
  auth_user_id uuid not null references public.accounts (auth_user_id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists account_sessions_auth_user_id_idx
  on public.account_sessions (auth_user_id);

drop trigger if exists account_sessions_set_updated_at on public.account_sessions;

create trigger account_sessions_set_updated_at
  before update on public.account_sessions
  for each row execute function public.set_updated_at();

alter table public.account_sessions enable row level security;
alter table public.account_sessions force row level security;

revoke all on table public.account_sessions from public, anon, authenticated;
grant select, insert, update, delete on table public.account_sessions to service_role;

-- ---------------------------------------------------------------------------
-- ai_usage_events
-- ---------------------------------------------------------------------------

create table if not exists public.ai_usage_events (
  account_id text not null references public.accounts (account_id) on update cascade on delete cascade,
  completion_tokens integer not null check (completion_tokens >= 0),
  created_at timestamptz not null default now(),
  id bigint generated always as identity primary key,
  key_slot text not null check (key_slot in ('main', 'science', 'commerce', 'humanities', 'lower-secondary')),
  model text not null,
  prompt_tokens integer not null check (prompt_tokens >= 0),
  request_id uuid not null unique
);

create index if not exists ai_usage_events_account_created_at_idx
  on public.ai_usage_events (account_id, created_at desc);

create or replace function public.get_ai_usage_summary(p_account_id text)
returns table (
  month_requests bigint,
  month_prompt_tokens bigint,
  month_completion_tokens bigint,
  all_time_requests bigint,
  all_time_prompt_tokens bigint,
  all_time_completion_tokens bigint
)
language sql
security definer
set search_path = ''
as $$
  select
    count(*) filter (
      where usage.created_at >= (
        date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'
      )
    ),
    coalesce(sum(usage.prompt_tokens) filter (
      where usage.created_at >= (
        date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'
      )
    ), 0)::bigint,
    coalesce(sum(usage.completion_tokens) filter (
      where usage.created_at >= (
        date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'
      )
    ), 0)::bigint,
    count(*),
    coalesce(sum(usage.prompt_tokens), 0)::bigint,
    coalesce(sum(usage.completion_tokens), 0)::bigint
  from public.ai_usage_events as usage
  where usage.account_id = p_account_id;
$$;

revoke all on function public.get_ai_usage_summary(text) from public, anon, authenticated;
grant execute on function public.get_ai_usage_summary(text) to service_role;

alter table public.ai_usage_events enable row level security;
alter table public.ai_usage_events force row level security;

revoke all on table public.ai_usage_events from public, anon, authenticated;
grant select, insert on table public.ai_usage_events to service_role;
grant usage, select on sequence public.ai_usage_events_id_seq to service_role;

-- ---------------------------------------------------------------------------
-- ai_provider_key_controls / ai_provider_key_metrics
-- ---------------------------------------------------------------------------

create table if not exists public.ai_provider_key_controls (
  cooldown_until timestamptz,
  enabled boolean not null default true,
  key_slot text primary key check (key_slot in ('main', 'science', 'commerce', 'humanities', 'lower-secondary')),
  last_rate_limited_at timestamptz,
  updated_at timestamptz not null default now(),
  updated_by text references public.accounts (account_id) on update cascade on delete set null
);

insert into public.ai_provider_key_controls (key_slot)
values ('main'), ('science'), ('commerce'), ('humanities'), ('lower-secondary')
on conflict (key_slot) do nothing;

create table if not exists public.ai_provider_key_metrics (
  bucket timestamptz not null,
  completion_tokens bigint not null default 0 check (completion_tokens >= 0),
  key_slot text not null check (key_slot in ('main', 'science', 'commerce', 'humanities', 'lower-secondary')),
  prompt_tokens bigint not null default 0 check (prompt_tokens >= 0),
  rate_limited_count bigint not null default 0 check (rate_limited_count >= 0),
  request_count bigint not null default 0 check (request_count >= 0),
  primary key (bucket, key_slot)
);

create index if not exists ai_provider_key_metrics_bucket_idx
  on public.ai_provider_key_metrics (bucket desc);

create or replace function public.get_active_ai_provider_key_slots()
returns table (key_slot text)
language sql
stable
security definer
set search_path = ''
as $$
  select controls.key_slot
    from public.ai_provider_key_controls as controls
   where controls.enabled
     and (controls.cooldown_until is null or controls.cooldown_until <= now())
   order by controls.key_slot;
$$;

revoke all on function public.get_active_ai_provider_key_slots() from public, anon, authenticated;
grant execute on function public.get_active_ai_provider_key_slots() to service_role;

create or replace function public.record_ai_provider_key_usage(
  p_key_slot text,
  p_prompt_tokens integer,
  p_completion_tokens integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_key_slot is null
    or p_key_slot not in ('main', 'science', 'commerce', 'humanities', 'lower-secondary')
    or p_prompt_tokens is null or p_prompt_tokens < 0
    or p_completion_tokens is null or p_completion_tokens < 0
  then
    raise exception 'Invalid AI provider usage metric';
  end if;

  if date_part('minute', now()) = 0 and pg_catalog.pg_try_advisory_xact_lock(19483721, 3) then
    delete from public.ai_provider_key_metrics where bucket < now() - interval '30 days';
  end if;

  insert into public.ai_provider_key_metrics (
    bucket, completion_tokens, key_slot, prompt_tokens, request_count
  )
  values (
    date_trunc('minute', now()),
    p_completion_tokens,
    p_key_slot,
    p_prompt_tokens,
    1
  )
  on conflict (bucket, key_slot) do update
    set completion_tokens = public.ai_provider_key_metrics.completion_tokens + excluded.completion_tokens,
        prompt_tokens = public.ai_provider_key_metrics.prompt_tokens + excluded.prompt_tokens,
        request_count = public.ai_provider_key_metrics.request_count + 1;
end;
$$;

revoke all on function public.record_ai_provider_key_usage(text, integer, integer) from public, anon, authenticated;
grant execute on function public.record_ai_provider_key_usage(text, integer, integer) to service_role;

create or replace function public.record_ai_provider_key_rate_limit(
  p_key_slot text,
  p_retry_after_seconds integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_key_slot is null
    or p_key_slot not in ('main', 'science', 'commerce', 'humanities', 'lower-secondary')
    or p_retry_after_seconds is null or p_retry_after_seconds not between 1 and 3600
  then
    raise exception 'Invalid AI provider rate-limit state';
  end if;

  update public.ai_provider_key_controls
     set cooldown_until = greatest(
           coalesce(cooldown_until, now()),
           now() + pg_catalog.make_interval(secs => p_retry_after_seconds)
         ),
         last_rate_limited_at = now(),
         updated_at = now()
   where key_slot = p_key_slot;

  insert into public.ai_provider_key_metrics (bucket, key_slot, rate_limited_count)
  values (date_trunc('minute', now()), p_key_slot, 1)
  on conflict (bucket, key_slot) do update
    set rate_limited_count = public.ai_provider_key_metrics.rate_limited_count + 1;
end;
$$;

revoke all on function public.record_ai_provider_key_rate_limit(text, integer) from public, anon, authenticated;
grant execute on function public.record_ai_provider_key_rate_limit(text, integer) to service_role;

alter table public.ai_provider_key_controls enable row level security;
alter table public.ai_provider_key_controls force row level security;

revoke all on table public.ai_provider_key_controls from public, anon, authenticated;
grant select, insert, update, delete on table public.ai_provider_key_controls to service_role;

alter table public.ai_provider_key_metrics enable row level security;
alter table public.ai_provider_key_metrics force row level security;

revoke all on table public.ai_provider_key_metrics from public, anon, authenticated;
grant select, insert, update, delete on table public.ai_provider_key_metrics to service_role;

-- ---------------------------------------------------------------------------
-- website_page_metrics
-- ---------------------------------------------------------------------------

create table if not exists public.website_page_metrics (
  bucket timestamptz not null,
  route text not null,
  view_count bigint not null default 0 check (view_count >= 0),
  primary key (bucket, route),
  constraint website_page_metrics_route check (
    route in ('/', '/lowersecondary', '/science', '/commerce', '/humanities', '/developers')
  )
);

create or replace function public.prune_website_page_metrics()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if date_part('minute', now()) = 0 and pg_catalog.pg_try_advisory_xact_lock(19483721, 2) then
    delete from public.website_page_metrics where bucket < now() - interval '30 days';
  end if;
end;
$$;

revoke all on function public.prune_website_page_metrics() from public, anon, authenticated;
grant execute on function public.prune_website_page_metrics() to service_role;

create or replace function public.record_website_page_view(p_route text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.prune_website_page_metrics();

  if p_route is null or p_route not in ('/', '/lowersecondary', '/science', '/commerce', '/humanities', '/developers') then
    raise exception 'Invalid website page route';
  end if;

  insert into public.website_page_metrics (bucket, route, view_count)
  values (date_trunc('minute', now()), p_route, 1)
  on conflict (bucket, route) do update
    set view_count = public.website_page_metrics.view_count + 1;
end;
$$;

revoke all on function public.record_website_page_view(text) from public, anon, authenticated;
grant execute on function public.record_website_page_view(text) to service_role;

alter table public.website_page_metrics enable row level security;
alter table public.website_page_metrics force row level security;

revoke all on table public.website_page_metrics from public, anon, authenticated;
grant select, insert, update, delete on table public.website_page_metrics to service_role;
