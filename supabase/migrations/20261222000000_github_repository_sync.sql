-- Phase Q: GitHub repository sync for content indexing
-- Stores per-user selected GitHub repositories and tracks sync state.

create table public.github_repositories (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid not null references auth.users (id) on delete cascade,
  owner text not null check (char_length(owner) between 1 and 100),
  repo text not null check (char_length(repo) between 1 and 100),
  branch text not null default 'main' check (char_length(branch) between 1 and 100),
  class_or_stream text not null
    check (class_or_stream in ('commerce', 'developer', 'humanities', 'lowersecondary', 'science')),
  lfs boolean not null default false,
  mdx_styled_rendering boolean not null default true,
  is_enabled boolean not null default true,
  last_synced_commit_sha text,
  last_synced_at timestamptz,
  added_at timestamptz not null default now(),
  unique (auth_user_id, owner, repo, branch)
);

create table public.github_commits (
  repo_id uuid not null references public.github_repositories (id) on delete cascade,
  sha text not null check (char_length(sha) = 40),
  message text not null,
  author_name text,
  author_email text,
  author_date timestamptz not null,
  committer_name text,
  committer_email text,
  committer_date timestamptz not null,
  url text,
  parents text[] not null default '{}',
  primary key (repo_id, sha)
);

create table public.github_commit_files (
  repo_id uuid not null,
  commit_sha text not null,
  filename text not null check (char_length(filename) between 1 and 1024),
  status text not null check (status in ('added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'type_changed')),
  additions integer not null default 0,
  deletions integer not null default 0,
  changes integer not null default 0,
  blob_url text,
  raw_url text,
  patch text,
  primary key (repo_id, commit_sha, filename)
);

alter table public.github_commit_files
  add constraint github_commit_files_repo_commit_fkey
  foreign key (repo_id, commit_sha) references public.github_commits (repo_id, sha) on delete cascade;

create index github_repositories_auth_user_id_idx on public.github_repositories (auth_user_id);
create index github_repositories_is_enabled_idx on public.github_repositories (is_enabled) where is_enabled;
create index github_commits_repo_id_idx on public.github_commits (repo_id);
create index github_commit_files_repo_id_idx on public.github_commit_files (repo_id);
create index github_commit_files_commit_sha_idx on public.github_commit_files (commit_sha);

alter table public.github_repositories enable row level security;
alter table public.github_repositories force row level security;
alter table public.github_commits enable row level security;
alter table public.github_commits force row level security;
alter table public.github_commit_files enable row level security;
alter table public.github_commit_files force row level security;

revoke all on table
  public.github_repositories,
  public.github_commits,
  public.github_commit_files
from public, anon, authenticated;

grant select, insert, update, delete on table
  public.github_repositories,
  public.github_commits,
  public.github_commit_files
to service_role;

-- RPC function to reconcile repositories for a user
create or replace function public.reconcile_github_repositories(p_user_id uuid)
returns table (
  repo_id uuid,
  owner text,
  repo text,
  branch text,
  class_or_stream text,
  synced_commits integer,
  status text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  rec record;
  commit_count integer;
begin
  -- This function will be called from the workflow to process each repository
  -- The actual GitHub API calls happen in the workflow step functions
  -- This RPC serves as a marker/trigger and returns the repos to sync

  for rec in
    select id, owner, repo, branch, class_or_stream, last_synced_commit_sha
    from public.github_repositories
    where auth_user_id = p_user_id
      and is_enabled = true
  loop
    -- Return the repo info for the workflow to process
    -- The workflow will do the actual GitHub API calls and upsert commits
    commit_count := 0;
    return next;
  end loop;
end;
$$;
