begin;

select plan(78);

select ok(
  (select relrowsecurity from pg_class where oid = 'public.api_user_progress'::regclass),
  'api_user_progress enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.api_user_progress'::regclass),
  'api_user_progress forces RLS'
);
select ok(not has_table_privilege('anon', 'public.api_user_progress', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access progress');
select ok(not has_table_privilege('authenticated', 'public.api_user_progress', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access progress');
select ok(has_table_privilege('service_role', 'public.api_user_progress', 'SELECT,INSERT,UPDATE,DELETE'), 'service_role can access progress');

select ok(
  (select relrowsecurity from pg_class where oid = 'public.api_user_settings'::regclass),
  'api_user_settings enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.api_user_settings'::regclass),
  'api_user_settings forces RLS'
);
select ok(not has_table_privilege('anon', 'public.api_user_settings', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access settings');
select ok(not has_table_privilege('authenticated', 'public.api_user_settings', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access settings');
select ok(has_table_privilege('service_role', 'public.api_user_settings', 'SELECT,INSERT,UPDATE,DELETE'), 'service_role can access settings');

select ok(
  (select relrowsecurity from pg_class where oid = 'public.api_feature_flags'::regclass),
  'api_feature_flags enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.api_feature_flags'::regclass),
  'api_feature_flags forces RLS'
);
select ok(not has_table_privilege('anon', 'public.api_feature_flags', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access feature flags');
select ok(not has_table_privilege('authenticated', 'public.api_feature_flags', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access feature flags');
select ok(has_table_privilege('service_role', 'public.api_feature_flags', 'SELECT,INSERT,UPDATE,DELETE'), 'service_role can access feature flags');

select ok(
  (select relrowsecurity from pg_class where oid = 'public.api_admin_users'::regclass),
  'api_admin_users enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.api_admin_users'::regclass),
  'api_admin_users forces RLS'
);
select ok(not has_table_privilege('anon', 'public.api_admin_users', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access admin memberships');
select ok(not has_table_privilege('authenticated', 'public.api_admin_users', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access admin memberships');
select ok(has_table_privilege('service_role', 'public.api_admin_users', 'SELECT'), 'service_role can read admin memberships');
select ok(not has_table_privilege('service_role', 'public.api_admin_users', 'INSERT,UPDATE,DELETE'), 'service_role cannot mutate admin memberships');
select ok(
  exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'api_feature_flags'
      and column_name = 'mdx_commit_sha' and data_type = 'text'
  ),
  'MDX commit pin is stored in api_feature_flags'
);
select ok(
  exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'api_feature_flags'
      and column_name = 'trusted_mdx_repositories' and data_type = 'ARRAY'
  ),
  'trusted MDX repositories are stored in api_feature_flags'
);
select lives_ok(
  $$update public.api_feature_flags
    set mdx_commit_sha = repeat('a', 40),
        trusted_mdx_repositories = array['fsr-official/notebooks-developers']
    where singleton = true$$,
  'feature flags accept a full lowercase MDX commit pin'
);
select throws_ok(
  $$update public.api_feature_flags
    set mdx_commit_sha = 'not-a-commit'
    where singleton = true$$,
  '23514',
  'new row for relation "api_feature_flags" violates check constraint "api_feature_flags_mdx_commit_sha_check"',
  'invalid MDX commit pins are rejected'
);

select ok(
  (select relrowsecurity from pg_class where oid = 'public.api_usage_events'::regclass),
  'api_usage_events enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.api_usage_events'::regclass),
  'api_usage_events forces RLS'
);
select ok(not has_table_privilege('anon', 'public.api_usage_events', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access usage telemetry');
select ok(not has_table_privilege('authenticated', 'public.api_usage_events', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access usage telemetry');
select ok(has_table_privilege('service_role', 'public.api_usage_events', 'SELECT,INSERT,UPDATE,DELETE'), 'service_role can access usage telemetry');

select ok(
  (select relrowsecurity from pg_class where oid = 'public.api_error_events'::regclass),
  'api_error_events enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.api_error_events'::regclass),
  'api_error_events forces RLS'
);
select ok(not has_table_privilege('anon', 'public.api_error_events', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access error telemetry');
select ok(not has_table_privilege('authenticated', 'public.api_error_events', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access error telemetry');
select ok(has_table_privilege('service_role', 'public.api_error_events', 'SELECT,INSERT,UPDATE,DELETE'), 'service_role can access error telemetry');

select ok(
  not has_function_privilege(
    'anon',
    'public.create_api_client(text,text,text,text[],integer,integer,integer,text,text,text)',
    'EXECUTE'
  ),
  'anon cannot create clients'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'public.create_api_client(text,text,text,text[],integer,integer,integer,text,text,text)',
    'EXECUTE'
  ),
  'authenticated cannot create clients'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.create_api_client(text,text,text,text[],integer,integer,integer,text,text,text)',
    'EXECUTE'
  ),
  'service_role can create clients'
);

select ok(
  not has_function_privilege(
    'anon',
    'public.rotate_api_client_key(text,text,text,text,text,timestamp with time zone)',
    'EXECUTE'
  ),
  'anon cannot rotate signing keys'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'public.rotate_api_client_key(text,text,text,text,text,timestamp with time zone)',
    'EXECUTE'
  ),
  'authenticated cannot rotate signing keys'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.rotate_api_client_key(text,text,text,text,text,timestamp with time zone)',
    'EXECUTE'
  ),
  'service_role can rotate signing keys'
);

select ok(
  not has_function_privilege(
    'anon',
    'public.record_api_telemetry(uuid,text,text,smallint,text,timestamp with time zone)',
    'EXECUTE'
  ),
  'anon cannot write telemetry'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'public.record_api_telemetry(uuid,text,text,smallint,text,timestamp with time zone)',
    'EXECUTE'
  ),
  'authenticated cannot write telemetry'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.record_api_telemetry(uuid,text,text,smallint,text,timestamp with time zone)',
    'EXECUTE'
  ),
  'service_role can write telemetry'
);

select ok(
  not has_function_privilege(
    'anon',
    'public.get_api_usage_page(timestamp with time zone,timestamp with time zone,text,integer)',
    'EXECUTE'
  ),
  'anon cannot query aggregated usage'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'public.get_api_usage_page(timestamp with time zone,timestamp with time zone,text,integer)',
    'EXECUTE'
  ),
  'authenticated cannot query aggregated usage'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.get_api_usage_page(timestamp with time zone,timestamp with time zone,text,integer)',
    'EXECUTE'
  ),
  'service_role can query aggregated usage'
);

select ok(
  not has_function_privilege(
    'anon',
    'public.get_api_client_keys_latest(text[])',
    'EXECUTE'
  ),
  'anon cannot query client key metadata'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'public.get_api_client_keys_latest(text[])',
    'EXECUTE'
  ),
  'authenticated cannot query client key metadata'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.get_api_client_keys_latest(text[])',
    'EXECUTE'
  ),
  'service_role can query client key metadata'
);

select ok(
  not has_function_privilege(
    'anon',
    'public.get_api_error_page(timestamp with time zone,uuid,integer)',
    'EXECUTE'
  ),
  'anon cannot query error pages'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'public.get_api_error_page(timestamp with time zone,uuid,integer)',
    'EXECUTE'
  ),
  'authenticated cannot query error pages'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.get_api_error_page(timestamp with time zone,uuid,integer)',
    'EXECUTE'
  ),
  'service_role can query error pages'
);

select ok(
  not has_function_privilege(
    'anon',
    'public.get_api_audit_page(timestamp with time zone,uuid,integer)',
    'EXECUTE'
  ),
  'anon cannot query audit pages'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'public.get_api_audit_page(timestamp with time zone,uuid,integer)',
    'EXECUTE'
  ),
  'authenticated cannot query audit pages'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.get_api_audit_page(timestamp with time zone,uuid,integer)',
    'EXECUTE'
  ),
  'service_role can query audit pages'
);

select lives_ok(
  $$update public.api_feature_flags
    set minimum_client_version = '3.2.0-rc.1'
    where singleton = true$$,
  'feature flags accept SemVer prereleases'
);
select throws_ok(
  $$update public.api_feature_flags
    set minimum_client_version = '1.2.3-' || repeat('a', 59)
    where singleton = true$$,
  '23514',
  'new row for relation "api_feature_flags" violates check constraint "api_feature_flags_minimum_client_version_check"',
  'feature flag SemVer is limited to 64 characters'
);

insert into public.api_audit_events (
  id, event_type, actor_id, client_id, target_id, outcome, created_at
) values
  ('ffffffff-ffff-4fff-bfff-fffffffffff3', 'client.created', 'test-admin', null, 'test', 'success', now()),
  ('ffffffff-ffff-4fff-bfff-fffffffffff2', 'client.created', 'test-admin', null, 'test', 'success', now()),
  ('ffffffff-ffff-4fff-bfff-fffffffffff1', 'client.created', 'test-admin', null, 'test', 'success', now());

select is(
  array_to_string(array(
    select page.id::text
    from public.get_api_audit_page(null, null, 2) page
    order by page.created_at desc, page.id desc
  ), ','),
  'ffffffff-ffff-4fff-bfff-fffffffffff3,ffffffff-ffff-4fff-bfff-fffffffffff2',
  'audit pages sort newest first with an identifier tie-breaker'
);
select is(
  array_to_string(array(
    select page.id::text
    from public.get_api_audit_page(
      now(),
      'ffffffff-ffff-4fff-bfff-fffffffffff2',
      1
    ) page
    order by page.created_at desc, page.id desc
  ), ','),
  'ffffffff-ffff-4fff-bfff-fffffffffff1',
  'audit cursor continues after timestamp and identifier'
);

insert into public.api_error_events (
  request_id, occurred_at, code, status, operation_id, client_id
) values
  ('ffffffff-ffff-4fff-bfff-fffffffffff3', now(), 'VALIDATION_FAILED', 422, 'putMySettings', null),
  ('ffffffff-ffff-4fff-bfff-fffffffffff2', now(), 'VALIDATION_FAILED', 422, 'putMySettings', null),
  ('ffffffff-ffff-4fff-bfff-fffffffffff1', now() - interval '1 second', 'VALIDATION_FAILED', 422, 'putMySettings', null),
  ('ffffffff-ffff-4fff-bfff-fffffffffff0', now() - interval '91 days', 'VALIDATION_FAILED', 422, 'putMySettings', null),
  ('eeeeeeee-eeee-4eee-beee-eeeeeeeeeeee', now() + interval '1 second', 'VALIDATION_FAILED', 422, 'putMySettings', null);

select is(
  array_to_string(array(
    select page.request_id::text
    from public.get_api_error_page(null, null, 2) page
    order by page.occurred_at desc, page.request_id desc
  ), ','),
  'ffffffff-ffff-4fff-bfff-fffffffffff3,ffffffff-ffff-4fff-bfff-fffffffffff2',
  'error pages sort newest first with a request identifier tie-breaker'
);
select is(
  array_to_string(array(
    select page.request_id::text
    from public.get_api_error_page(
      now(),
      'ffffffff-ffff-4fff-bfff-fffffffffff2',
      1
    ) page
    order by page.occurred_at desc, page.request_id desc
  ), ','),
  'ffffffff-ffff-4fff-bfff-fffffffffff1',
  'error cursor continues after timestamp and request identifier'
);
select ok(
  not exists (
    select 1
    from public.get_api_error_page(null, null, 101) page
    where page.request_id = 'ffffffff-ffff-4fff-bfff-fffffffffff0'
  ),
  'error pages exclude telemetry older than 90 days'
);
select ok(
  not exists (
    select 1
    from public.get_api_error_page(null, null, 101) page
    where page.request_id = 'eeeeeeee-eeee-4eee-beee-eeeeeeeeeeee'
  ),
  'error pages exclude future telemetry'
);

insert into public.api_usage_events (client_id, occurred_at, status)
values
  ('usage-no-error-regression', now() - interval '2 minutes', 200),
  ('usage-no-error-regression', now() - interval '1 minute', 304);
select is(
  (
    select usage.error_count
    from public.get_api_usage_page(
      now() - interval '1 hour',
      now() + interval '1 second',
      null,
      100
    ) usage
    where usage.client_id = 'usage-no-error-regression'
  ),
  0::bigint,
  'usage aggregates return zero errors for clients with only successful requests'
);

insert into public.api_usage_events (client_id, occurred_at, status)
values ('cleanup-test', now() - interval '91 days', 200);
insert into public.api_error_events (
  request_id, occurred_at, code, status, operation_id, client_id
) values (
  'dddddddd-dddd-4ddd-bddd-dddddddddddd',
  now() - interval '91 days',
  'SERVICE_UNAVAILABLE',
  503,
  'getCatalog',
  null
);
select public.record_api_telemetry(
  null::uuid,
  null::text,
  'getCatalog'::text,
  200::smallint,
  null::text,
  now()
);
select ok(
  not exists (
    select 1 from public.api_usage_events
    where client_id = 'cleanup-test'
  ),
  'telemetry writes remove usage data older than 90 days'
);
select ok(
  not exists (
    select 1 from public.api_error_events
    where request_id = 'dddddddd-dddd-4ddd-bddd-dddddddddddd'
  ),
  'telemetry writes remove error data older than 90 days'
);

insert into public.api_usage_events (client_id, occurred_at, status)
values
  ('cleanup-phase-e-older-than-82', now() - interval '83 days', 200),
  ('cleanup-phase-e-recent-81', now() - interval '81 days', 200);
insert into public.api_error_events (
  request_id, occurred_at, code, status, operation_id, client_id
) values
  ('cccccccc-cccc-4ccc-accc-ccccccccccc1', now() - interval '83 days', 'SERVICE_UNAVAILABLE', 503, 'getCatalog', null),
  ('cccccccc-cccc-4ccc-accc-ccccccccccc2', now() - interval '81 days', 'SERVICE_UNAVAILABLE', 503, 'getCatalog', null);

select public.cleanup_api_telemetry();
select ok(
  not exists (
    select 1 from public.api_usage_events
    where client_id = 'cleanup-phase-e-older-than-82'
  ),
  'scheduled cleanup physically removes usage telemetry older than 82 days'
);
select ok(
  exists (
    select 1 from public.api_usage_events
    where client_id = 'cleanup-phase-e-recent-81'
  ),
  'scheduled cleanup retains recent usage telemetry'
);
select ok(
  not exists (
    select 1 from public.api_error_events
    where request_id = 'cccccccc-cccc-4ccc-accc-ccccccccccc1'
  ),
  'scheduled cleanup physically removes error telemetry older than 82 days'
);
select ok(
  exists (
    select 1 from public.api_error_events
    where request_id = 'cccccccc-cccc-4ccc-accc-ccccccccccc2'
  ),
  'scheduled cleanup retains recent error telemetry'
);

select is(
  (select count(*) from cron.job where jobname = 'phase-e-telemetry-retention'),
  1::bigint,
  'exactly one telemetry retention cron job is registered'
);
select is(
  (select schedule from cron.job where jobname = 'phase-e-telemetry-retention'),
  '0 0 * * *',
  'telemetry retention cron job runs daily at midnight'
);
select is(
  (select command from cron.job where jobname = 'phase-e-telemetry-retention'),
  'select public.cleanup_api_telemetry();',
  'telemetry retention cron job invokes the cleanup function'
);
select ok(
  not exists (
    select 1
    from pg_catalog.pg_proc p
    cross join lateral pg_catalog.aclexplode(
      coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) privilege
    where p.oid = 'public.cleanup_api_telemetry()'::regprocedure
      and privilege.grantee = 0
      and privilege.privilege_type = 'EXECUTE'
  ),
  'PUBLIC cannot execute the telemetry cleanup function'
);
select ok(
  not has_function_privilege(
    'anon',
    'public.cleanup_api_telemetry()',
    'EXECUTE'
  ),
  'anon cannot execute the telemetry cleanup function'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'public.cleanup_api_telemetry()',
    'EXECUTE'
  ),
  'authenticated cannot execute the telemetry cleanup function'
);
select ok(
  not has_function_privilege(
    'service_role',
    'public.cleanup_api_telemetry()',
    'EXECUTE'
  ),
  'service_role cannot execute the telemetry cleanup function'
);

select * from finish();
rollback;
