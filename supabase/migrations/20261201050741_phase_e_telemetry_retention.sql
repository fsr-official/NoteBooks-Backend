create extension if not exists pg_cron;

create or replace function public.cleanup_api_telemetry()
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  delete from public.api_usage_events
  where occurred_at < pg_catalog.now() - interval '82 days';

  delete from public.api_error_events
  where occurred_at < pg_catalog.now() - interval '82 days';
end;
$$;


revoke all on function public.cleanup_api_telemetry()
  from public, anon, authenticated, service_role;

do $$
declare
  existing_job record;
begin
  for existing_job in
    select j.jobid
    from cron.job j
    where j.jobname = 'phase-e-telemetry-retention'
  loop
    perform cron.unschedule(existing_job.jobid);
  end loop;

  perform cron.schedule(
    'phase-e-telemetry-retention',
    '0 0 * * *',
    'select public.cleanup_api_telemetry();'
  );
end;
$$;