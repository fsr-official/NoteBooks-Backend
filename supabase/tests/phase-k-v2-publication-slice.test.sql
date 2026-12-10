begin;

select plan(86);

-- ---------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------

insert into public.api_content_repositories (
  subject_path,
  repository,
  default_branch,
  manifest_path,
  allowed_workflow_id
) values (
  'science',
  'fsr-science/NCERT-Science',
  'main',
  'build/files.json',
  'publish-content.yml'
);

insert into public.api_content_repositories (
  subject_path,
  repository,
  default_branch,
  manifest_path,
  active
) values (
  'history',
  'fsr-science/NCERT-History',
  'main',
  'build/files.json',
  false
);

-- ---------------------------------------------------------------------------
-- Structure, RLS, and privileges
-- ---------------------------------------------------------------------------

select has_table('public', 'api_content_repositories', 'api_content_repositories exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.api_content_repositories'::regclass),
  'api_content_repositories enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.api_content_repositories'::regclass),
  'api_content_repositories forces RLS'
);
select ok(not has_table_privilege('anon', 'public.api_content_repositories', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access api_content_repositories');
select ok(not has_table_privilege('authenticated', 'public.api_content_repositories', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access api_content_repositories');
select ok(has_table_privilege('service_role', 'public.api_content_repositories', 'SELECT'), 'service_role can read api_content_repositories');
select ok(not has_table_privilege('service_role', 'public.api_content_repositories', 'INSERT,UPDATE,DELETE'), 'service_role cannot write api_content_repositories directly');

select has_table('public', 'api_repository_secrets', 'api_repository_secrets exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.api_repository_secrets'::regclass),
  'api_repository_secrets enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.api_repository_secrets'::regclass),
  'api_repository_secrets forces RLS'
);
select ok(not has_table_privilege('anon', 'public.api_repository_secrets', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access api_repository_secrets');
select ok(not has_table_privilege('authenticated', 'public.api_repository_secrets', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access api_repository_secrets');
select ok(has_table_privilege('service_role', 'public.api_repository_secrets', 'SELECT'), 'service_role can read api_repository_secrets');
select ok(not has_table_privilege('service_role', 'public.api_repository_secrets', 'INSERT,UPDATE,DELETE'), 'service_role cannot write api_repository_secrets directly');

select has_table('public', 'api_repository_heads', 'api_repository_heads exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.api_repository_heads'::regclass),
  'api_repository_heads enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.api_repository_heads'::regclass),
  'api_repository_heads forces RLS'
);
select ok(not has_table_privilege('anon', 'public.api_repository_heads', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access api_repository_heads');
select ok(not has_table_privilege('authenticated', 'public.api_repository_heads', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access api_repository_heads');
select ok(has_table_privilege('service_role', 'public.api_repository_heads', 'SELECT'), 'service_role can read api_repository_heads');
select ok(not has_table_privilege('service_role', 'public.api_repository_heads', 'INSERT,UPDATE,DELETE'), 'service_role cannot write api_repository_heads directly');

select has_table('public', 'api_webhook_deliveries', 'api_webhook_deliveries exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.api_webhook_deliveries'::regclass),
  'api_webhook_deliveries enables RLS'
);
select ok(
  (select relforcerowsecurity from pg_class where oid = 'public.api_webhook_deliveries'::regclass),
  'api_webhook_deliveries forces RLS'
);
select ok(not has_table_privilege('anon', 'public.api_webhook_deliveries', 'SELECT,INSERT,UPDATE,DELETE'), 'anon cannot access api_webhook_deliveries');
select ok(not has_table_privilege('authenticated', 'public.api_webhook_deliveries', 'SELECT,INSERT,UPDATE,DELETE'), 'authenticated cannot access api_webhook_deliveries');
select ok(has_table_privilege('service_role', 'public.api_webhook_deliveries', 'SELECT'), 'service_role can read api_webhook_deliveries');
select ok(not has_table_privilege('service_role', 'public.api_webhook_deliveries', 'INSERT,UPDATE,DELETE'), 'service_role cannot write api_webhook_deliveries directly');

-- ---------------------------------------------------------------------------
-- Function hardening
-- ---------------------------------------------------------------------------

select has_function(
  'public',
  'apply_repository_update',
  array['uuid', 'text', 'text', 'numeric', 'integer', 'text', 'text'],
  'apply_repository_update exists'
);
select ok(
  (select prosecdef from pg_proc where oid = 'public.apply_repository_update(uuid, text, text, numeric, integer, text, text)'::regprocedure),
  'apply_repository_update is security definer'
);
select ok(
  (select proconfig @> array['search_path=""'] from pg_proc where oid = 'public.apply_repository_update(uuid, text, text, numeric, integer, text, text)'::regprocedure),
  'apply_repository_update pins an empty search_path'
);
select ok(has_function_privilege('service_role', 'public.apply_repository_update(uuid, text, text, numeric, integer, text, text)', 'EXECUTE'), 'service_role can execute apply_repository_update');
select ok(not has_function_privilege('anon', 'public.apply_repository_update(uuid, text, text, numeric, integer, text, text)', 'EXECUTE'), 'anon cannot execute apply_repository_update');
select ok(not has_function_privilege('authenticated', 'public.apply_repository_update(uuid, text, text, numeric, integer, text, text)', 'EXECUTE'), 'authenticated cannot execute apply_repository_update');

select has_function(
  'public',
  'rotate_repository_secret',
  array['uuid', 'bytea', 'bytea', 'bytea', 'integer'],
  'rotate_repository_secret exists'
);
select ok(
  (select prosecdef from pg_proc where oid = 'public.rotate_repository_secret(uuid, bytea, bytea, bytea, integer)'::regprocedure),
  'rotate_repository_secret is security definer'
);
select ok(
  (select proconfig @> array['search_path=""'] from pg_proc where oid = 'public.rotate_repository_secret(uuid, bytea, bytea, bytea, integer)'::regprocedure),
  'rotate_repository_secret pins an empty search_path'
);
select ok(has_function_privilege('service_role', 'public.rotate_repository_secret(uuid, bytea, bytea, bytea, integer)', 'EXECUTE'), 'service_role can execute rotate_repository_secret');
select ok(not has_function_privilege('anon', 'public.rotate_repository_secret(uuid, bytea, bytea, bytea, integer)', 'EXECUTE'), 'anon cannot execute rotate_repository_secret');

-- ---------------------------------------------------------------------------
-- Registry constraints
-- ---------------------------------------------------------------------------

select throws_ok(
  $$insert into public.api_content_repositories (subject_path, repository, default_branch, manifest_path)
    values ('Science', 'fsr-science/Other', 'main', 'build/files.json')$$,
  '23514',
  null,
  'an uppercase subject path is rejected'
);
select throws_ok(
  $$insert into public.api_content_repositories (subject_path, repository, default_branch, manifest_path)
    values ('physics', 'not-a-repository', 'main', 'build/files.json')$$,
  '23514',
  null,
  'a repository without an owner is rejected'
);
select throws_ok(
  $$insert into public.api_content_repositories (subject_path, repository, default_branch, manifest_path)
    values ('physics', 'fsr-science/Physics', '../main', 'build/files.json')$$,
  '23514',
  null,
  'a traversing default branch is rejected'
);
select throws_ok(
  $$insert into public.api_content_repositories (subject_path, repository, default_branch, manifest_path)
    values ('physics', 'fsr-science/Physics', 'main', '../files.json')$$,
  '23514',
  null,
  'a traversing manifest path is rejected'
);
select throws_ok(
  $$insert into public.api_content_repositories (subject_path, repository, default_branch, manifest_path)
    values ('science', 'fsr-science/Duplicate', 'main', 'build/files.json')$$,
  '23505',
  null,
  'a duplicate subject path is rejected'
);

-- ---------------------------------------------------------------------------
-- Secret storage and rotation
-- ---------------------------------------------------------------------------

select public.rotate_repository_secret(
  (select id from public.api_content_repositories where subject_path = 'science'),
  decode('00112233445566778899aabbccddeeff', 'hex'),
  decode('000102030405060708090a0b', 'hex'),
  decode('101112131415161718191a1b1c1d1e1f', 'hex'),
  1
);

select is(
  (select count(*) from public.api_repository_secrets where repository_id = (select id from public.api_content_repositories where subject_path = 'science')),
  1::bigint,
  'rotation installs one secret'
);
select is(
  (select role from public.api_repository_secrets where repository_id = (select id from public.api_content_repositories where subject_path = 'science')),
  'current',
  'the installed secret is current'
);
select is(
  (select octet_length(iv) from public.api_repository_secrets where repository_id = (select id from public.api_content_repositories where subject_path = 'science')),
  12,
  'the stored IV is 12 bytes'
);
select is(
  (select octet_length(auth_tag) from public.api_repository_secrets where repository_id = (select id from public.api_content_repositories where subject_path = 'science')),
  16,
  'the stored authentication tag is 16 bytes'
);
select is(
  (select key_version from public.api_repository_secrets where repository_id = (select id from public.api_content_repositories where subject_path = 'science')),
  1,
  'the stored key version is recorded'
);

select public.rotate_repository_secret(
  (select id from public.api_content_repositories where subject_path = 'science'),
  decode('ffeeddccbbaa99887766554433221100', 'hex'),
  decode('0b0a09080706050403020100', 'hex'),
  decode('1f1e1d1c1b1a19181716151413121110', 'hex'),
  1
);

select is(
  (select count(*) from public.api_repository_secrets where repository_id = (select id from public.api_content_repositories where subject_path = 'science')),
  2::bigint,
  'a second rotation keeps the current and previous secrets'
);
select is(
  (select count(*) from public.api_repository_secrets where repository_id = (select id from public.api_content_repositories where subject_path = 'science') and role = 'current'),
  1::bigint,
  'exactly one current secret survives rotation'
);
select is(
  (select count(*) from public.api_repository_secrets where repository_id = (select id from public.api_content_repositories where subject_path = 'science') and role = 'previous'),
  1::bigint,
  'exactly one previous secret survives rotation'
);
select is(
  (select octet_length(ciphertext) from public.api_repository_secrets where repository_id = (select id from public.api_content_repositories where subject_path = 'science') and role = 'current'),
  16,
  'the current secret holds the new ciphertext'
);
select is(
  (select octet_length(ciphertext) from public.api_repository_secrets where repository_id = (select id from public.api_content_repositories where subject_path = 'science') and role = 'previous'),
  16,
  'the previous secret holds the demoted ciphertext'
);
select throws_ok(
  $$select public.rotate_repository_secret(
    (select id from public.api_content_repositories where subject_path = 'science'),
    decode('00112233445566778899aabbccddeeff', 'hex'),
    decode('0001', 'hex'),
    decode('101112131415161718191a1b1c1d1e1f', 'hex'),
    1
  )$$,
  '22023',
  null,
  'a rotation with a short IV is rejected'
);
select throws_ok(
  $$select public.rotate_repository_secret(
    (select id from public.api_content_repositories where subject_path = 'science'),
    decode('00112233445566778899aabbccddeeff', 'hex'),
    decode('000102030405060708090a0b', 'hex'),
    decode('101112131415161718191a1b1c1d1e1f', 'hex'),
    0
  )$$,
  '22023',
  null,
  'a rotation with an invalid key version is rejected'
);
select throws_ok(
  $$select public.rotate_repository_secret(
    (select gen_random_uuid()),
    decode('00112233445566778899aabbccddeeff', 'hex'),
    decode('000102030405060708090a0b', 'hex'),
    decode('101112131415161718191a1b1c1d1e1f', 'hex'),
    1
  )$$,
  'P0002',
  null,
  'a rotation for an unknown repository is rejected'
);

-- ---------------------------------------------------------------------------
-- The atomic write path
-- ---------------------------------------------------------------------------

select is(
  public.apply_repository_update(
    (select id from public.api_content_repositories where subject_path = 'science'),
    'main',
    '0123456789abcdef0123456789abcdef01234567',
    100,
    1,
    'push',
    repeat('a', 64)
  ),
  'updated',
  'the first delivery updates the head'
);
select is(
  (select commit_sha from public.api_repository_heads where repository_id = (select id from public.api_content_repositories where subject_path = 'science')),
  '0123456789abcdef0123456789abcdef01234567',
  'the head records the delivered commit'
);
select is(
  (select outcome from public.api_webhook_deliveries where delivery_key = repeat('a', 64)),
  'updated',
  'the delivery is recorded as updated'
);

select is(
  public.apply_repository_update(
    (select id from public.api_content_repositories where subject_path = 'science'),
    'main',
    '0123456789abcdef0123456789abcdef01234567',
    100,
    1,
    'push',
    repeat('a', 64)
  ),
  'duplicate',
  'the same raw body is a duplicate'
);
select is(
  (select count(*) from public.api_webhook_deliveries where delivery_key = repeat('a', 64)),
  1::bigint,
  'a duplicate body is recorded once'
);

select is(
  public.apply_repository_update(
    (select id from public.api_content_repositories where subject_path = 'science'),
    'main',
    '89abcdef0123456789abcdef0123456789abcdef',
    101,
    1,
    'workflow_dispatch',
    repeat('b', 64)
  ),
  'updated',
  'a higher run id updates the head'
);
select is(
  (select commit_sha from public.api_repository_heads where repository_id = (select id from public.api_content_repositories where subject_path = 'science')),
  '89abcdef0123456789abcdef0123456789abcdef',
  'the head follows the higher run id'
);

select is(
  public.apply_repository_update(
    (select id from public.api_content_repositories where subject_path = 'science'),
    'main',
    '89abcdef0123456789abcdef0123456789abcdef',
    101,
    2,
    'workflow_dispatch',
    repeat('c', 64)
  ),
  'updated',
  'a higher attempt for the same run updates the head'
);
select is(
  (select run_attempt from public.api_repository_heads where repository_id = (select id from public.api_content_repositories where subject_path = 'science')),
  2,
  'the head records the higher attempt'
);

select is(
  public.apply_repository_update(
    (select id from public.api_content_repositories where subject_path = 'science'),
    'main',
    'fedcba9876543210fedcba9876543210fedcba98',
    99,
    1,
    'push',
    repeat('d', 64)
  ),
  'stale',
  'an older run is stale'
);
select is(
  (select commit_sha from public.api_repository_heads where repository_id = (select id from public.api_content_repositories where subject_path = 'science')),
  '89abcdef0123456789abcdef0123456789abcdef',
  'a stale delivery does not move the head'
);

select is(
  public.apply_repository_update(
    (select id from public.api_content_repositories where subject_path = 'science'),
    'main',
    '89abcdef0123456789abcdef0123456789abcdef',
    101,
    2,
    'workflow_dispatch',
    repeat('e', 64)
  ),
  'ignored',
  'the same run and attempt is ignored'
);
select is(
  (select count(*) from public.api_webhook_deliveries where delivery_key = repeat('e', 64)),
  1::bigint,
  'an ignored delivery is still recorded'
);

select throws_ok(
  $$select public.apply_repository_update(
    (select id from public.api_content_repositories where subject_path = 'science'),
    'other',
    '89abcdef0123456789abcdef0123456789abcdef',
    200,
    1,
    'push',
    repeat('f', 64)
  )$$,
  '22023',
  null,
  'a delivery on another branch is rejected'
);
select throws_ok(
  $$select public.apply_repository_update(
    (select id from public.api_content_repositories where subject_path = 'science'),
    'main',
    'not-a-commit',
    200,
    1,
    'push',
    repeat('0', 64)
  )$$,
  '22023',
  null,
  'a delivery with an invalid commit is rejected'
);
select throws_ok(
  $$select public.apply_repository_update(
    (select id from public.api_content_repositories where subject_path = 'science'),
    'main',
    '89abcdef0123456789abcdef0123456789abcdef',
    200,
    0,
    'push',
    repeat('1', 64)
  )$$,
  '22023',
  null,
  'a delivery with an invalid attempt is rejected'
);
select throws_ok(
  $$select public.apply_repository_update(
    (select id from public.api_content_repositories where subject_path = 'science'),
    'main',
    '89abcdef0123456789abcdef0123456789abcdef',
    200,
    1,
    'release',
    repeat('2', 64)
  )$$,
  '22023',
  null,
  'a delivery with an unknown source is rejected'
);
select throws_ok(
  $$select public.apply_repository_update(
    (select id from public.api_content_repositories where subject_path = 'science'),
    'main',
    '89abcdef0123456789abcdef0123456789abcdef',
    200,
    1,
    'push',
    'not-a-key'
  )$$,
  '22023',
  null,
  'a delivery with an invalid delivery key is rejected'
);
select throws_ok(
  $$select public.apply_repository_update(
    gen_random_uuid(),
    'main',
    '89abcdef0123456789abcdef0123456789abcdef',
    200,
    1,
    'push',
    repeat('3', 64)
  )$$,
  'P0002',
  null,
  'a delivery for an unknown repository is rejected'
);

select is(
  public.apply_repository_update(
    (select id from public.api_content_repositories where subject_path = 'history'),
    'main',
    '89abcdef0123456789abcdef0123456789abcdef',
    300,
    1,
    'push',
    repeat('4', 64)
  ),
  'ignored',
  'an inactive repository is ignored'
);
select is(
  (select count(*) from public.api_repository_heads where repository_id = (select id from public.api_content_repositories where subject_path = 'history')),
  0::bigint,
  'an inactive repository gets no head'
);

-- ---------------------------------------------------------------------------
-- Delivery retention
-- ---------------------------------------------------------------------------

select has_function(
  'public',
  'prune_webhook_deliveries',
  array['integer'],
  'prune_webhook_deliveries exists'
);
select ok(
  (select prosecdef from pg_proc where oid = 'public.prune_webhook_deliveries(integer)'::regprocedure),
  'prune_webhook_deliveries is security definer'
);
select ok(
  (select proconfig @> array['search_path=""'] from pg_proc where oid = 'public.prune_webhook_deliveries(integer)'::regprocedure),
  'prune_webhook_deliveries pins an empty search_path'
);
select ok(has_function_privilege('service_role', 'public.prune_webhook_deliveries(integer)', 'EXECUTE'), 'service_role can execute prune_webhook_deliveries');
select ok(not has_function_privilege('anon', 'public.prune_webhook_deliveries(integer)', 'EXECUTE'), 'anon cannot execute prune_webhook_deliveries');
select throws_ok(
  $$select public.prune_webhook_deliveries(0)$$,
  '22023',
  null,
  'a retention period of zero is rejected'
);
select is(
  public.prune_webhook_deliveries(3600),
  0,
  'pruning keeps the deliveries inside the retention window'
);
select is(
  (select count(*) from public.api_webhook_deliveries),
  (select count(*) from public.api_webhook_deliveries where received_at > now() - interval '1 hour'),
  'pruning leaves the recent deliveries in place'
);

select * from finish();
rollback;
