-- Disposable local database only. Apply the foundation and matching migrations first.
begin;

insert into public.profiles(firebase_uid) values ('phase6-lost'), ('phase6-found'), ('phase6-outsider');
insert into public.reports(
  id, reporter_uid, kind, status, title, category, description, occurrence_date,
  city, state_or_union_territory, approximate_location, private_identifying_details, submitted_at
) values
  ('60000000-0000-4000-8000-000000000001', 'phase6-lost', 'lost', 'submitted',
   'Fixture wallet', 'Wallets and purses', 'Leather wallet', '2026-12-01', 'Pune', 'Maharashtra', 'Private location', 'Private mark', now()),
  ('60000000-0000-4000-8000-000000000002', 'phase6-found', 'found', 'submitted',
   'Other title', 'Wallets and purses', 'Leather wallet', '2026-12-02', 'Pune', 'Maharashtra', 'Other private location', 'Other private mark', now());

set local role service_role;
do $$
declare
  claimed record;
  match_id uuid;
  payload text;
begin
  select * into claimed from public.claim_match_scan();
  if claimed.lease_id is null then raise exception 'No scan claimed'; end if;
  perform public.finish_match_scan(claimed.report_id, claimed.lease_id, claimed.revision, true);
  if (select scanned_revision from public.match_scan_state where report_id = claimed.report_id) is distinct from claimed.revision then
    raise exception 'Scan completion not recorded';
  end if;

  -- Simulate ready image metadata only. This is a revision-selection test.
  insert into public.report_images(id, report_id, object_path, status, content_type, byte_size, ready_at)
  values ('60000000-0000-4000-8000-000000000003', claimed.report_id,
    claimed.report_id::text || '/60000000-0000-4000-8000-000000000003', 'ready', 'image/png', 1, now() + interval '1 second');
  select * into claimed from public.claim_match_scan();
  perform public.finish_match_scan(claimed.report_id, claimed.lease_id, claimed.revision, true);
  select * into claimed from public.claim_match_scan();
  if claimed.lease_id is null then raise exception 'Ready image did not cause a new scan'; end if;

  perform public.save_match_candidate('60000000-0000-4000-8000-000000000001',
    '60000000-0000-4000-8000-000000000002', 80, 'Descriptions appear consistent.', now());
  perform public.save_match_candidate('60000000-0000-4000-8000-000000000001',
    '60000000-0000-4000-8000-000000000002', 90, 'Second same-revision explanation.', now());

  select id into match_id from public.match_candidates where score = 80;
  if match_id is null or (select count(*) from public.match_candidates) <> 1 then
    raise exception 'Canonical pair was duplicated or the same revision was overwritten';
  end if;
  perform public.save_match_candidate('60000000-0000-4000-8000-000000000001',
    '60000000-0000-4000-8000-000000000002', null, null, now() + interval '1 second');
  if exists (select 1 from public.match_candidates) then raise exception 'Stale unreviewed match was retained'; end if;
  perform public.save_match_candidate('60000000-0000-4000-8000-000000000001',
    '60000000-0000-4000-8000-000000000002', 80, 'Descriptions appear consistent.', now());
  select id into match_id from public.match_candidates;

  select item::text into payload from public.list_user_matches('phase6-found', 0) as item;
  if payload is null or payload ~* 'private|Other title|Fixture wallet|phase6-' then
    raise exception 'Participant listing leaked raw report data or was missing';
  end if;
  if exists (select 1 from public.list_user_matches('phase6-outsider', 0))
    or public.respond_to_match('phase6-outsider', match_id, 'interested') then
    raise exception 'An outsider could read or respond';
  end if;

  if not public.respond_to_match('phase6-lost', match_id, 'interested') then
    raise exception 'Lost report owner could not respond';
  end if;
  perform public.save_match_candidate('60000000-0000-4000-8000-000000000001',
    '60000000-0000-4000-8000-000000000002', null, null, now() + interval '1 second');
  if not public.respond_to_match('phase6-found', match_id, 'interested') then
    raise exception 'Found report owner could not respond';
  end if;
  if (select status from public.match_candidates where id = match_id) <> 'both_interested'
    or public.respond_to_match('phase6-found', match_id, 'dismissed') then
    raise exception 'Unexpected response transition';
  end if;
end;
$$;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"phase6-lost","role":"authenticated"}', true);
do $$
begin
  if (select count(id) from public.match_candidates) <> 1 then raise exception 'Owner RLS failed'; end if;
  if has_column_privilege('public.match_candidates','found_report_id','select')
    or has_table_privilege('public.match_scan_state','select')
    or has_function_privilege('public.respond_to_match(text,uuid,text)','execute') then
    raise exception 'Browser has privileged access';
  end if;
end;
$$;
select set_config('request.jwt.claims', '{"sub":"phase6-outsider","role":"authenticated"}', true);
do $$ begin
  if (select count(id) from public.match_candidates) <> 0 then raise exception 'Outsider RLS failed'; end if;
end $$;
rollback;
