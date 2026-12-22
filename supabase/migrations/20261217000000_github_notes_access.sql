-- Phase P: GitHub-linked notes access
-- Stores per-user GitHub OAuth tokens and user-selected repos for direct notes access.

create table public.api_github_tokens (
  auth_user_id uuid primary key references auth.users (id) on delete cascade,
  encrypted_token text not null,
  github_user_id text not null check (char_length(github_user_id) between 1 and 128),
  github_username text not null check (char_length(github_username) between 1 and 39),
  updated_at timestamptz not null default now()
);

create table public.api_github_repos (
  auth_user_id uuid not null references auth.users (id) on delete cascade,
  repo_full_name text not null check (char_length(repo_full_name) between 1 and 200),
  repo_owner text not null check (char_length(repo_owner) between 1 and 100),
  repo_name text not null check (char_length(repo_name) between 1 and 100),
  is_enabled boolean not null default true,
  added_at timestamptz not null default now(),
  primary key (auth_user_id, repo_full_name)
);

alter table public.api_github_tokens enable row level security;
alter table public.api_github_tokens force row level security;
alter table public.api_github_repos enable row level security;
alter table public.api_github_repos force row level security;

revoke all on table
  public.api_github_tokens,
  public.api_github_repos
from public, anon, authenticated;

grant select, insert, update, delete on table
  public.api_github_tokens,
  public.api_github_repos
to service_role;
