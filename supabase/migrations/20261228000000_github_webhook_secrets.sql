-- Phase R: Per-repo GitHub webhook secrets for admin-registered repositories
-- Stores one HMAC secret per (repo_path, branch) registered via /admin.
-- The secret is presented to the admin once (at creation/rotation) and must be
-- pasted into GitHub as the repository webhook secret. Incoming webhooks at
-- /api/webhooks/github verify their x-hub-signature-256 against the stored
-- per-repo secret before anything is trusted.

create table public.github_webhook_secrets (
  id uuid primary key default gen_random_uuid(),
  repo_name text not null check (char_length(repo_name) between 1 and 100),
  repo_path text not null check (char_length(repo_path) between 1 and 200),
  branch text not null default 'main' check (char_length(branch) between 1 and 100),
  webhook_secret text not null,
  enabled boolean not null default true,
  last_synced_commit_sha text check (last_synced_commit_sha is null or char_length(last_synced_commit_sha) = 40),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (repo_path, branch)
);

alter table public.github_webhook_secrets enable row level security;
alter table public.github_webhook_secrets force row level security;

revoke all on table public.github_webhook_secrets from public, anon, authenticated;

grant select, insert, update, delete on table public.github_webhook_secrets to service_role;
