alter table public.api_feature_flags
  add column mdx_commit_sha text
    check (mdx_commit_sha is null or mdx_commit_sha ~ '^[0-9a-f]{40}$'),
  add column trusted_mdx_repositories text[] not null default '{}'
    check (
      array_position(trusted_mdx_repositories, null) is null
      and not ('' = any(trusted_mdx_repositories))
    );

create table public.api_admin_users (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table public.api_admin_users enable row level security;
alter table public.api_admin_users force row level security;

revoke all on table public.api_admin_users from public, anon, authenticated, service_role;
grant select on table public.api_admin_users to service_role;