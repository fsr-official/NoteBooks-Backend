begin;

select plan(72);

-- ---------------------------------------------------------------------------
-- Structure, RLS, and privileges for every recovered table
-- ---------------------------------------------------------------------------

select has_table('public', 'accounts', 'accounts exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.accounts'::regclass),
  'accounts enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.accounts'::regclass),
  'accounts forces RLS'
);
select ok(not has_table_privilege('anon', 'public.accounts', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access accounts');
select ok(not has_table_privilege('authenticated', 'public.accounts', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access accounts');
select ok(has_table_privilege('service_role', 'public.accounts', 'SELECT,INSERT,UPDATE,DELETE'), 'service_role can access accounts');

select has_table('public', 'account_sessions', 'account_sessions exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.account_sessions'::regclass),
  'account_sessions enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.account_sessions'::regclass),
  'account_sessions forces RLS'
);
select ok(not has_table_privilege('anon', 'public.account_sessions', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access account_sessions');
select ok(not has_table_privilege('authenticated', 'public.account_sessions', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access account_sessions');
select ok(has_table_privilege('service_role', 'public.account_sessions', 'SELECT,INSERT,UPDATE,DELETE'), 'service_role can access account_sessions');

select has_table('public', 'ai_usage_events', 'ai_usage_events exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.ai_usage_events'::regclass),
  'ai_usage_events enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.ai_usage_events'::regclass),
  'ai_usage_events forces RLS'
);
select ok(not has_table_privilege('anon', 'public.ai_usage_events', 'SELECT,INSERT'), 'anon cannot access ai_usage_events');
select ok(not has_table_privilege('authenticated', 'public.ai_usage_events', 'SELECT,INSERT'), 'authenticated cannot access ai_usage_events');
select ok(has_table_privilege('service_role', 'public.ai_usage_events', 'SELECT,INSERT'), 'service_role can record and read ai_usage_events');

select has_table('public', 'ai_provider_key_controls', 'ai_provider_key_controls exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.ai_provider_key_controls'::regclass),
  'ai_provider_key_controls enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.ai_provider_key_controls'::regclass),
  'ai_provider_key_controls forces RLS'
);
select ok(not has_table_privilege('anon', 'public.ai_provider_key_controls', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access ai_provider_key_controls');
select ok(not has_table_privilege('authenticated', 'public.ai_provider_key_controls', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access ai_provider_key_controls');
select ok(has_table_privilege('service_role', 'public.ai_provider_key_controls', 'SELECT,INSERT,UPDATE,DELETE'), 'service_role can access ai_provider_key_controls');

select has_table('public', 'ai_provider_key_metrics', 'ai_provider_key_metrics exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.ai_provider_key_metrics'::regclass),
  'ai_provider_key_metrics enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.ai_provider_key_metrics'::regclass),
  'ai_provider_key_metrics forces RLS'
);
select ok(not has_table_privilege('anon', 'public.ai_provider_key_metrics', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access ai_provider_key_metrics');
select ok(not has_table_privilege('authenticated', 'public.ai_provider_key_metrics', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access ai_provider_key_metrics');
select ok(has_table_privilege('service_role', 'public.ai_provider_key_metrics', 'SELECT,INSERT,UPDATE,DELETE'), 'service_role can access ai_provider_key_metrics');

select has_table('public', 'website_page_metrics', 'website_page_metrics exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.website_page_metrics'::regclass),
  'website_page_metrics enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.website_page_metrics'::regclass),
  'website_page_metrics forces RLS'
);
select ok(not has_table_privilege('anon', 'public.website_page_metrics', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access website_page_metrics');
select ok(not has_table_privilege('authenticated', 'public.website_page_metrics', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access website_page_metrics');
select ok(has_table_privilege('service_role', 'public.website_page_metrics', 'SELECT,INSERT,UPDATE,DELETE'), 'service_role can access website_page_metrics');

-- ---------------------------------------------------------------------------
-- Function hardening: security definer, empty search_path, execute privileges
-- ---------------------------------------------------------------------------

select ok(
  (select prosecdef from pg_proc where oid = 'public.create_account_for_auth_user()'::regprocedure),
  'account provisioning runs as security definer'
);
select ok(
  (select proconfig @> array['search_path=""'] from pg_proc where oid = 'public.create_account_for_auth_user()'::regprocedure),
  'account provisioning pins an empty search_path'
);
select ok(
  (select prosecdef from pg_proc where oid = 'public.get_ai_usage_summary(text)'::regprocedure),
  'get_ai_usage_summary runs as security definer'
);
select ok(
  (select prosecdef from pg_proc where oid = 'public.get_active_ai_provider_key_slots()'::regprocedure),
  'get_active_ai_provider_key_slots runs as security definer'
);
select ok(
  (select prosecdef from pg_proc where oid = 'public.record_ai_provider_key_usage(text,integer,integer)'::regprocedure),
  'record_ai_provider_key_usage runs as security definer'
);
select ok(
  (select prosecdef from pg_proc where oid = 'public.record_ai_provider_key_rate_limit(text,integer)'::regprocedure),
  'record_ai_provider_key_rate_limit runs as security definer'
);
select ok(
  (select prosecdef from pg_proc where oid = 'public.record_website_page_view(text)'::regprocedure),
  'record_website_page_view runs as security definer'
);
select ok(not has_function_privilege('anon', 'public.get_ai_usage_summary(text)', 'EXECUTE'), 'anon cannot read AI usage summaries');
select ok(not has_function_privilege('authenticated', 'public.record_website_page_view(text)', 'EXECUTE'), 'authenticated cannot record page views');
select ok(has_function_privilege('service_role', 'public.get_active_ai_provider_key_slots()', 'EXECUTE'), 'service_role can list active provider slots');

-- ---------------------------------------------------------------------------
-- Account provisioning and identity rules used by src/lib/api-v1/user-data.ts
-- ---------------------------------------------------------------------------

insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
  created_at, updated_at, raw_app_meta_data, raw_user_meta_data
) values (
  '11111111-1111-4111-8111-111111111111',
  '00000000-0000-0000-0000-000000000000',
  'authenticated', 'authenticated', 'recovery-a@example.com', 'not-a-real-password',
  now(), now(), now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{}'::jsonb
);

select ok(
  exists(select 1 from public.accounts where auth_user_id = '11111111-1111-4111-8111-111111111111'),
  'auth signup provisions an account row'
);
select ok(
  (select account_id ~ '^user-[a-f0-9]{12}$' from public.accounts where auth_user_id = '11111111-1111-4111-8111-111111111111'),
  'generated account ID uses the user-<12 hex> form'
);
select ok(
  (select user_name = account_id from public.accounts where auth_user_id = '11111111-1111-4111-8111-111111111111'),
  'user_name defaults to the generated account ID'
);

insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
  created_at, updated_at, raw_app_meta_data, raw_user_meta_data
) values (
  '22222222-2222-4222-8222-222222222222',
  '00000000-0000-0000-0000-000000000000',
  'authenticated', 'authenticated', 'recovery-b@example.com', 'not-a-real-password',
  now(), now(), now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{"account_id":"student-two","user_name":"Student Two"}'::jsonb
);

select ok(
  (select account_id = 'student-two' and user_name = 'Student Two' from public.accounts where auth_user_id = '22222222-2222-4222-8222-222222222222'),
  'signup metadata sets the custom account ID and user name'
);

select throws_ok(
  $$
    insert into auth.users (
      id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
      created_at, updated_at, raw_app_meta_data, raw_user_meta_data
    ) values (
      '33333333-3333-4333-8333-333333333333',
      '00000000-0000-0000-0000-000000000000',
      'authenticated', 'authenticated', 'recovery-c@example.com', 'not-a-real-password',
      now(), now(), now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{"account_id":"INVALID ID"}'::jsonb
    )
  $$,
  'P0001',
  'A valid account_id is required',
  'signup rejects an invalid requested account ID'
);

select throws_ok(
  $$update public.accounts set account_id = 'UPPER CASE' where auth_user_id = '11111111-1111-4111-8111-111111111111'$$,
  '23514',
  null,
  'account ID format constraint rejects uppercase IDs'
);

select throws_ok(
  $$update public.accounts set account_id = 'renamed-student' where account_id = 'student-two'$$,
  'P0001',
  'User ID cannot be changed after account setup',
  'a custom account ID cannot be changed again'
);

update public.accounts
   set account_id = 'custom-student'
 where auth_user_id = '11111111-1111-4111-8111-111111111111';

select ok(
  (select account_id = 'custom-student' from public.accounts where auth_user_id = '11111111-1111-4111-8111-111111111111'),
  'a generated account ID can be customized once'
);

update public.accounts set github_user_id = 'gh-shared' where account_id = 'custom-student';

select throws_ok(
  $$update public.accounts set github_user_id = 'gh-shared' where account_id = 'student-two'$$,
  '23505',
  null,
  'a GitHub identity cannot be linked to two accounts'
);

select throws_ok(
  $$
    insert into public.account_sessions (session_id, auth_user_id)
    values ('44444444-4444-4444-8444-444444444444', '99999999-9999-4999-8999-999999999999')
  $$,
  '23503',
  null,
  'account_sessions requires an existing account'
);

insert into public.account_sessions (session_id, auth_user_id)
values ('44444444-4444-4444-8444-444444444444', '11111111-1111-4111-8111-111111111111');

select ok(
  exists(select 1 from public.account_sessions where session_id = '44444444-4444-4444-8444-444444444444'),
  'account_sessions binds a session to an account'
);

-- ---------------------------------------------------------------------------
-- AI provider control and usage behavior used by src/lib/api-v1/ai-chat.ts
-- ---------------------------------------------------------------------------

select is(
  (select count(*) from public.ai_provider_key_controls),
  5::bigint,
  'all five provider key slots are seeded'
);
select is(
  (select count(*) from public.get_active_ai_provider_key_slots()),
  5::bigint,
  'every seeded provider slot is initially active'
);

select public.record_ai_provider_key_usage('main', 10, 20);

select ok(
  (select request_count = 1 and prompt_tokens = 10 and completion_tokens = 20
     from public.ai_provider_key_metrics
    where key_slot = 'main' and bucket = date_trunc('minute', now())),
  'provider usage creates a per-minute metric bucket'
);

select public.record_ai_provider_key_usage('main', 5, 7);

select is(
  (select request_count from public.ai_provider_key_metrics
    where key_slot = 'main' and bucket = date_trunc('minute', now())),
  2::bigint,
  'provider usage aggregates within the same minute'
);

select throws_ok(
  $$select public.record_ai_provider_key_usage('main', -1, 0)$$,
  'P0001',
  'Invalid AI provider usage metric',
  'provider usage rejects negative token counts'
);
select throws_ok(
  $$select public.record_ai_provider_key_usage('unknown', 1, 1)$$,
  'P0001',
  'Invalid AI provider usage metric',
  'provider usage rejects an unknown key slot'
);

select public.record_ai_provider_key_rate_limit('science', 60);

select ok(
  (select cooldown_until > now() from public.ai_provider_key_controls where key_slot = 'science'),
  'a provider rate limit sets a future cooldown'
);
select is(
  (select count(*) from public.get_active_ai_provider_key_slots()),
  4::bigint,
  'a cooling-down provider slot is not returned as active'
);
select throws_ok(
  $$select public.record_ai_provider_key_rate_limit('science', 0)$$,
  'P0001',
  'Invalid AI provider rate-limit state',
  'provider rate limits reject a zero retry-after'
);

select ok(
  (select month_requests = 0 and month_prompt_tokens = 0 and month_completion_tokens = 0
          and all_time_requests = 0 and all_time_prompt_tokens = 0 and all_time_completion_tokens = 0
     from public.get_ai_usage_summary('nobody')),
  'AI usage summary returns zeros for an account without events'
);

insert into public.ai_usage_events (account_id, model, key_slot, prompt_tokens, completion_tokens, request_id)
values
  ('custom-student', 'test-model', 'main', 10, 20, '55555555-5555-4555-8555-555555555551'),
  ('custom-student', 'test-model', 'main', 5, 7, '55555555-5555-4555-8555-555555555552');

select ok(
  (select month_requests = 2 and month_prompt_tokens = 15 and month_completion_tokens = 27
          and all_time_requests = 2 and all_time_prompt_tokens = 15 and all_time_completion_tokens = 27
     from public.get_ai_usage_summary('custom-student')),
  'AI usage summary aggregates the account events used by /me/ai/usage'
);

-- ---------------------------------------------------------------------------
-- Page-view recording used by src/lib/api-v1/page-view.ts
-- ---------------------------------------------------------------------------

select public.record_website_page_view('/science');

select ok(
  (select view_count = 1 from public.website_page_metrics
    where route = '/science' and bucket = date_trunc('minute', now())),
  'page views create a per-minute metric bucket'
);

select public.record_website_page_view('/science');

select is(
  (select view_count from public.website_page_metrics
    where route = '/science' and bucket = date_trunc('minute', now())),
  2::bigint,
  'page views aggregate within the same minute'
);

select throws_ok(
  $$select public.record_website_page_view('/unknown')$$,
  'P0001',
  'Invalid website page route',
  'page views reject an unregistered route'
);
select throws_ok(
  $$select public.record_website_page_view(null)$$,
  'P0001',
  'Invalid website page route',
  'page views reject a null route'
);

select * from finish();

rollback;
