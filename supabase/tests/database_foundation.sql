-- Run only on disposable local Supabase after migration review and application.
-- Fixtures are limited to application rows and synthetic Firebase claims.
-- Run the separate Storage API verification guide for object access.
\set ON_ERROR_STOP on
begin;

insert into public.profiles (firebase_uid, display_name)
values ('phase3a-owner-a', 'Owner A'), ('phase3a-owner-b', 'Owner B');

insert into public.reports (id, reporter_uid, kind, private_identifying_details)
values
  ('30000000-0000-4000-8000-000000000001', 'phase3a-owner-a', 'found', 'Private fixture'),
  ('30000000-0000-4000-8000-000000000002', 'phase3a-owner-b', 'lost', null);

insert into public.reports (
  id, reporter_uid, kind, status, submitted_at, title, category, description,
  occurrence_date, city, state_or_union_territory, approximate_location
) values (
  '30000000-0000-4000-8000-000000000003', 'phase3a-owner-a', 'lost', 'submitted',
  now(), 'Keys', 'Keys', 'A ring of keys', date '2026-12-01', 'Pune', 'Maharashtra', 'Station'
);

insert into public.report_images (
  id, report_id, object_path, status, content_type, byte_size, ready_at
)
select image_id, report_id, report_id::text || '/' || image_id::text,
  image_status, 'image/png', 5242880, case when image_status = 'ready' then now() end
from (values
  ('30000000-0000-4000-8000-000000000011'::uuid, '30000000-0000-4000-8000-000000000001'::uuid, 'ready'),
  ('30000000-0000-4000-8000-000000000012'::uuid, '30000000-0000-4000-8000-000000000001'::uuid, 'pending'),
  ('30000000-0000-4000-8000-000000000013'::uuid, '30000000-0000-4000-8000-000000000002'::uuid, 'ready')
) as fixtures(image_id, report_id, image_status);

do $$
begin
  begin
    update public.report_images set byte_size = 5242881
    where id = '30000000-0000-4000-8000-000000000011';
    raise exception 'Image byte size above 5 MiB was accepted';
  exception when check_violation then
    null;
  end;
end;
$$;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"phase3a-owner-a","role":"authenticated"}', true);

do $$
declare
  rows_changed integer;
  forbidden_sql text;
begin
  if (select array_agg(firebase_uid) from public.profiles) is distinct from array['phase3a-owner-a']
    or (select array_agg(id::text order by id) from public.reports) is distinct from array[
      '30000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000003'
    ]
    or (select array_agg(id::text) from public.report_images) is distinct from array[
      '30000000-0000-4000-8000-000000000011'
    ] then
    raise exception 'Expected only the owner profile, reports and ready image metadata';
  end if;

  update public.profiles set display_name = 'Updated owner A' where firebase_uid = 'phase3a-owner-a';
  get diagnostics rows_changed = row_count;
  if rows_changed <> 1 then raise exception 'Owner profile update failed'; end if;

  update public.profiles set display_name = 'Forbidden' where firebase_uid = 'phase3a-owner-b';
  get diagnostics rows_changed = row_count;
  if rows_changed <> 0 then raise exception 'Cross-user profile update succeeded'; end if;

  update public.reports set title = 'Updated draft' where id = '30000000-0000-4000-8000-000000000001';
  get diagnostics rows_changed = row_count;
  if rows_changed <> 1 then raise exception 'Owner draft update failed'; end if;

  update public.reports set title = 'Forbidden' where id in (
    '30000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000003'
  );
  get diagnostics rows_changed = row_count;
  if rows_changed <> 0 then raise exception 'Cross-user or submitted report update succeeded'; end if;

  foreach forbidden_sql in array array[
    'select private_identifying_details from public.reports',
    'select * from public.reports',
    'update public.profiles set firebase_uid = firebase_uid',
    'update public.profiles set updated_at = now()',
    'update public.reports set reporter_uid = reporter_uid',
    'update public.reports set id = id',
    'update public.reports set kind = kind',
    'update public.reports set submitted_at = now()',
    'update public.reports set private_identifying_details = null',
    'update public.reports set status = ''submitted''',
    'update public.reports set status = ''withdrawn''',
    'insert into public.reports (reporter_uid, kind) values (''phase3a-owner-a'', ''lost'')',
    'delete from public.reports',
    'update public.report_images set status = ''ready'''
  ] loop
    begin
      execute forbidden_sql;
      raise exception 'Unauthorized statement succeeded: %', forbidden_sql;
    exception when insufficient_privilege then
      null;
    end;
  end loop;
end;
$$;

select set_config('request.jwt.claims', '{"sub":"phase3a-owner-b","role":"authenticated"}', true);

do $$
begin
  if (select array_agg(id::text) from public.reports) is distinct from array[
    '30000000-0000-4000-8000-000000000002'
  ] then
    raise exception 'Changing Firebase UID did not change ownership scope';
  end if;
end;
$$;

reset role;
set local role anon;
select set_config('request.jwt.claims', '{}', true);

do $$
begin
  if has_any_column_privilege('public.profiles', 'select')
    or has_any_column_privilege('public.reports', 'select')
    or has_any_column_privilege('public.report_images', 'select') then
    raise exception 'Anonymous access to application data';
  end if;
end;
$$;

rollback;
