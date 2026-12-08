-- Disposable local database only. Apply the foundation, matching, and ownership verification migrations first.
begin;

insert into public.profiles(firebase_uid) values ('phase7-lost'), ('phase7-found'), ('phase7-outsider');
insert into public.reports(
  id, reporter_uid, kind, status, title, category, description, occurrence_date,
  city, state_or_union_territory, approximate_location, private_identifying_details, submitted_at
) values
  ('70000000-0000-4000-8000-000000000001', 'phase7-lost', 'lost', 'submitted',
   'Lost phone', 'Electronics', 'Black smartphone', '2026-12-01', 'Pune', 'Maharashtra', 'Station', null, now()),
  ('70000000-0000-4000-8000-000000000002', 'phase7-found', 'found', 'submitted',
   'Found phone', 'Electronics', 'Black smartphone', '2026-12-02', 'Pune', 'Maharashtra', 'Platform 3', 'Serial ends in 4821', now());

set local role service_role;
do $$
declare
  match_id uuid;
  v_created jsonb;
  v_id uuid;
  v_q1 uuid;
  v_eval jsonb;
  v_updated jsonb;
  v_reviewed jsonb;
  v_payload text;
begin
  perform public.save_match_candidate(
    '70000000-0000-4000-8000-000000000001',
    '70000000-0000-4000-8000-000000000002',
    82,
    'Descriptions appear consistent.',
    now()
  );
  select id into match_id from public.match_candidates
  where lost_report_id = '70000000-0000-4000-8000-000000000001';

  if public.get_verification_match_context('phase7-outsider', match_id) is not null then
    raise exception 'Outsider received verification match context';
  end if;

  if (public.get_verification_match_context('phase7-found', match_id)->>'isClaimant')::boolean is true then
    raise exception 'Found owner was marked as claimant';
  end if;

  select public.create_ownership_verification(
    'phase7-lost',
    match_id,
    true,
    '[{"prompt":"What are the last 4 digits of the serial number?","expected_answer":"4821","match_mode":"numeric_or_code","required_tokens":["4821"]}]'::jsonb
  ) into v_created;

  v_id := (v_created->>'id')::uuid;
  v_q1 := ((v_created->'questions')->0->>'id')::uuid;

  if v_created::text ~* '4821|expected_answer|deterministic|Platform 3' then
    raise exception 'Verification creation response leaked sensitive fields';
  end if;

  begin
    perform public.create_ownership_verification(
      'phase7-lost',
      match_id,
      true,
      '[{"prompt":"Duplicate question?","expected_answer":"4821","match_mode":"numeric_or_code","required_tokens":["4821"]}]'::jsonb
    );
    raise exception 'Duplicate verification request succeeded';
  exception when unique_violation then
    null;
  end;

  select public.get_verification_for_evaluation('phase7-lost', v_id) into v_eval;
  if (v_eval->'challenges'->0->>'expected_answer') is distinct from '4821' then
    raise exception 'Backend evaluation context missing expected answer';
  end if;

  select public.record_verification_evaluation(
    'phase7-lost',
    v_id,
    'manual_review',
    70,
    'partial',
    0.65,
    'uncertain_manual_review',
    jsonb_build_array(jsonb_build_object(
      'question_id', v_q1,
      'claimant_answer', 'maybe 4821',
      'deterministic_verdict', 'partial',
      'ai_verdict', 'partial'
    ))
  ) into v_updated;

  if v_updated->>'status' <> 'manual_review' then
    raise exception 'Manual review transition failed';
  end if;

  if public.record_verification_evaluation(
    'phase7-lost',
    v_id,
    'passed',
    100,
    'consistent',
    0.99,
    'repeat',
    jsonb_build_array(jsonb_build_object(
      'question_id', v_q1,
      'claimant_answer', '4821',
      'deterministic_verdict', 'pass',
      'ai_verdict', 'match'
    ))
  ) is not null then
    raise exception 'Repeated answer submission succeeded';
  end if;

  if public.review_ownership_verification('phase7-lost', v_id, 'passed') is not null then
    raise exception 'Claimant was able to review own verification';
  end if;

  select public.review_ownership_verification('phase7-found', v_id, 'rejected') into v_reviewed;
  if v_reviewed->>'status' <> 'rejected' then
    raise exception 'Reviewer rejection failed';
  end if;

  if public.review_ownership_verification('phase7-found', v_id, 'passed') is not null then
    raise exception 'Repeated manual review succeeded';
  end if;

  select item::text into v_payload from public.list_user_verifications('phase7-lost', 0) as item;
  if v_payload is null or v_payload ~* 'expected_answer|deterministic|Platform 3|phase7-' then
    raise exception 'Participant verification listing leaked internal fields or was missing';
  end if;
end;
$$;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"phase7-lost","role":"authenticated"}', true);
do $$
begin
  if (select count(id) from public.ownership_verifications) <> 1 then
    raise exception 'Claimant RLS failed';
  end if;
  if has_table_privilege('public.verification_challenges', 'select')
    or has_column_privilege('public.ownership_verifications', 'deterministic_score', 'select')
    or has_column_privilege('public.ownership_verifications', 'ai_assessment', 'select')
    or has_column_privilege('public.ownership_verifications', 'claimant_uid', 'select')
    or has_function_privilege('public.project_user_verification(text,uuid)', 'execute')
    or has_function_privilege('public.get_verification_for_evaluation(text,uuid)', 'execute')
    or has_function_privilege('public.record_verification_evaluation(text,uuid,text,integer,text,numeric,text,jsonb)', 'execute') then
    raise exception 'Browser role has privileged access to verification secrets';
  end if;
end;
$$;

select set_config('request.jwt.claims', '{"sub":"phase7-outsider","role":"authenticated"}', true);
do $$
begin
  if (select count(id) from public.ownership_verifications) <> 0 then
    raise exception 'Outsider RLS failed';
  end if;
end;
$$;

rollback;
