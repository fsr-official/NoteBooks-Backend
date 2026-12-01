begin;

select plan(37);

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

select * from finish();
rollback;
