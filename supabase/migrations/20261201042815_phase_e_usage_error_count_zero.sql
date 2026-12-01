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
    coalesce(sum(s.total) filter (where s.status >= 400), 0)::bigint,
    jsonb_object_agg(s.status::text, s.total)
  from by_status s
  group by s.client_id
  order by s.client_id
  limit p_limit;
$$;

revoke all on function public.get_api_usage_page(
  timestamptz, timestamptz, text, integer
) from public, anon, authenticated;
grant execute on function public.get_api_usage_page(
  timestamptz, timestamptz, text, integer
) to service_role;