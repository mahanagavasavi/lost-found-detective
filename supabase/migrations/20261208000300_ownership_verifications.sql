begin;

create table public.ownership_verifications (
  id uuid primary key default gen_random_uuid(),
  match_id uuid not null unique references public.match_candidates (id) on delete cascade,
  lost_report_id uuid not null references public.reports (id) on delete cascade,
  found_report_id uuid not null references public.reports (id) on delete cascade,
  claimant_uid text not null references public.profiles (firebase_uid) on delete restrict,
  reviewer_uid text not null references public.profiles (firebase_uid) on delete restrict,
  status text not null default 'pending' check (status in ('pending', 'passed', 'failed', 'manual_review', 'rejected')),
  used_private_details boolean not null default false,
  deterministic_score integer check (deterministic_score between 0 and 100),
  ai_assessment text check (ai_assessment in ('consistent', 'partial', 'inconsistent', 'uncertain', 'unavailable')),
  ai_confidence numeric(4,3) check (ai_confidence between 0 and 1),
  decision_code text check (char_length(decision_code) <= 64),
  submitted_at timestamptz,
  reviewed_at timestamptz,
  reviewed_by text references public.profiles (firebase_uid) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (claimant_uid <> reviewer_uid),
  check (lost_report_id <> found_report_id),
  check ((status = 'pending') = (submitted_at is null)),
  check (reviewed_at is null or (submitted_at is not null and reviewed_by is not null and status in ('passed', 'rejected'))),
  check (status <> 'rejected' or reviewed_at is not null),
  check (reviewed_by is null or reviewed_by = reviewer_uid)
);

create index ownership_verifications_claimant_idx
  on public.ownership_verifications (claimant_uid, created_at desc);

create index ownership_verifications_reviewer_idx
  on public.ownership_verifications (reviewer_uid, created_at desc);

create table public.verification_challenges (
  id uuid primary key default gen_random_uuid(),
  verification_id uuid not null references public.ownership_verifications (id) on delete cascade,
  position integer not null check (position between 1 and 5),
  prompt text not null check (char_length(prompt) between 5 and 300 and btrim(prompt) <> ''),
  expected_answer text not null check (char_length(expected_answer) between 1 and 500 and btrim(expected_answer) <> ''),
  match_mode text not null check (match_mode in ('exact_normalized', 'numeric_or_code', 'keyword_set', 'semantic')),
  required_tokens jsonb not null default '[]'::jsonb check (jsonb_typeof(required_tokens) = 'array'),
  claimant_answer text check (char_length(claimant_answer) between 1 and 500 and btrim(claimant_answer) <> ''),
  deterministic_verdict text check (deterministic_verdict in ('pass', 'partial', 'fail', 'uncertain')),
  ai_verdict text check (ai_verdict in ('match', 'partial', 'mismatch', 'uncertain')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (verification_id, position)
);

create index verification_challenges_verification_idx
  on public.verification_challenges (verification_id, position asc);

create trigger ownership_verifications_set_updated_at before update on public.ownership_verifications
  for each row execute function public.lfd_set_updated_at();

create trigger verification_challenges_set_updated_at before update on public.verification_challenges
  for each row execute function public.lfd_set_updated_at();

alter table public.ownership_verifications enable row level security;
alter table public.verification_challenges enable row level security;

revoke all on table public.ownership_verifications, public.verification_challenges
  from public, anon, authenticated, service_role;

grant select (id, match_id, status, submitted_at, reviewed_at, created_at, updated_at)
  on public.ownership_verifications to authenticated;

grant select, insert, update, delete
  on public.ownership_verifications, public.verification_challenges to service_role;

create policy ownership_verifications_participants_select on public.ownership_verifications
  for select to authenticated
  using (
    claimant_uid = (select auth.jwt()->>'sub')
    or reviewer_uid = (select auth.jwt()->>'sub')
  );

-- Backend-only projection: excludes expected answers, private details, internal scores and raw AI outputs.
create function public.project_user_verification(p_uid text, p_verification uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', v.id,
    'matchId', v.match_id,
    'role', case when v.claimant_uid = p_uid then 'claimant' else 'reviewer' end,
    'status', v.status,
    'category', l.category,
    'otherRegion', case when v.claimant_uid = p_uid then f.state_or_union_territory else l.state_or_union_territory end,
    'otherDate', case when v.claimant_uid = p_uid then f.occurrence_date else l.occurrence_date end,
    'createdAt', v.created_at,
    'submittedAt', v.submitted_at,
    'reviewedAt', v.reviewed_at,
    'questions', case
      when v.claimant_uid = p_uid or v.status in ('manual_review', 'passed', 'rejected') then coalesce((
        select jsonb_agg(
          jsonb_build_object('id', c.id, 'prompt', c.prompt)
          order by c.position asc
        )
        from public.verification_challenges c
        where c.verification_id = v.id
      ), '[]'::jsonb)
      else '[]'::jsonb
    end,
    'submittedAnswers', case
      when (v.claimant_uid = p_uid and v.submitted_at is not null)
        or (v.reviewer_uid = p_uid and v.status in ('manual_review', 'passed', 'rejected')) then coalesce((
        select jsonb_agg(
          jsonb_build_object('questionId', c.id, 'prompt', c.prompt, 'answer', c.claimant_answer)
          order by c.position asc
        )
        from public.verification_challenges c
        where c.verification_id = v.id
          and c.claimant_answer is not null
      ), '[]'::jsonb)
      else '[]'::jsonb
    end
  )
  from public.ownership_verifications v
  join public.reports l on l.id = v.lost_report_id
  join public.reports f on f.id = v.found_report_id
  where v.id = p_verification
    and (v.claimant_uid = p_uid or v.reviewer_uid = p_uid)
    and l.status = 'submitted'
    and f.status = 'submitted';
$$;

create function public.list_user_verifications(p_uid text, p_offset integer)
returns setof jsonb
language sql
stable
set search_path = ''
as $$
  select public.project_user_verification(p_uid, v.id)
  from public.ownership_verifications v
  join public.reports l on l.id = v.lost_report_id
  join public.reports f on f.id = v.found_report_id
  where (v.claimant_uid = p_uid or v.reviewer_uid = p_uid)
    and l.status = 'submitted'
    and f.status = 'submitted'
  order by v.created_at desc, v.id desc
  limit 21 offset greatest(0, p_offset);
$$;

create function public.get_user_verification(p_uid text, p_verification uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select public.project_user_verification(p_uid, p_verification);
$$;

create function public.get_verification_match_context(p_uid text, p_match uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'matchId', m.id,
    'matchStatus', m.status,
    'isClaimant', (l.reporter_uid = p_uid),
    'existingVerificationId', (select v.id from public.ownership_verifications v where v.match_id = m.id),
    'foundReport', case
      when l.reporter_uid = p_uid
        and m.status <> 'dismissed'
        and not exists (select 1 from public.ownership_verifications v where v.match_id = m.id)
      then jsonb_build_object(
        'id', f.id,
        'category', f.category,
        'title', f.title,
        'description', f.description,
        'occurrence_date', f.occurrence_date,
        'approximate_time', f.approximate_time,
        'city', f.city,
        'state_or_union_territory', f.state_or_union_territory,
        'approximate_location', f.approximate_location,
        'private_identifying_details', f.private_identifying_details,
        'photoPath', (
          select i.object_path
          from public.report_images i
          where i.report_id = f.id and i.status = 'ready'
          order by i.ready_at desc, i.id desc
          limit 1
        )
      )
      else null
    end,
    'lostReport', case
      when l.reporter_uid = p_uid
        and m.status <> 'dismissed'
        and not exists (select 1 from public.ownership_verifications v where v.match_id = m.id)
      then jsonb_build_object(
        'id', l.id,
        'category', l.category,
        'title', l.title,
        'description', l.description,
        'occurrence_date', l.occurrence_date
      )
      else null
    end
  )
  from public.match_candidates m
  join public.reports l on l.id = m.lost_report_id
  join public.reports f on f.id = m.found_report_id
  where m.id = p_match
    and l.status = 'submitted'
    and f.status = 'submitted'
    and l.reporter_uid <> f.reporter_uid
    and (l.reporter_uid = p_uid or f.reporter_uid = p_uid);
$$;

create function public.create_ownership_verification(
  p_uid text,
  p_match uuid,
  p_used_private_details boolean,
  p_challenges jsonb
)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_lost uuid;
  v_found uuid;
  v_reviewer text;
  v_verification_id uuid;
  v_idx integer := 0;
  v_item jsonb;
begin
  if jsonb_typeof(p_challenges) <> 'array' or jsonb_array_length(p_challenges) not between 1 and 4 then
    raise exception 'Invalid verification challenges payload';
  end if;

  select l.id, f.id, f.reporter_uid
  into v_lost, v_found, v_reviewer
  from public.match_candidates m
  join public.reports l on l.id = m.lost_report_id
  join public.reports f on f.id = m.found_report_id
  where m.id = p_match
    and l.reporter_uid = p_uid
    and f.reporter_uid <> p_uid
    and l.status = 'submitted'
    and f.status = 'submitted'
    and m.status <> 'dismissed'
  for share of m;

  if v_lost is null then
    return null;
  end if;

  insert into public.ownership_verifications (
    match_id, lost_report_id, found_report_id, claimant_uid, reviewer_uid, used_private_details
  ) values (
    p_match, v_lost, v_found, p_uid, v_reviewer, coalesce(p_used_private_details, false)
  )
  returning id into v_verification_id;

  for v_item in select value from jsonb_array_elements(p_challenges) loop
    v_idx := v_idx + 1;
    insert into public.verification_challenges (
      verification_id, position, prompt, expected_answer, match_mode, required_tokens
    ) values (
      v_verification_id,
      v_idx,
      v_item->>'prompt',
      v_item->>'expected_answer',
      v_item->>'match_mode',
      coalesce(v_item->'required_tokens', '[]'::jsonb)
    );
  end loop;

  return public.project_user_verification(p_uid, v_verification_id);
end;
$$;

create function public.get_verification_for_evaluation(p_uid text, p_verification uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', v.id,
    'isClaimant', (v.claimant_uid = p_uid),
    'status', v.status,
    'matchStatus', m.status,
    'usedPrivateDetails', v.used_private_details,
    'privateDetails', case
      when v.claimant_uid = p_uid and v.status = 'pending' and m.status <> 'dismissed'
      then f.private_identifying_details
      else null
    end,
    'challenges', case
      when v.claimant_uid = p_uid and v.status = 'pending' and m.status <> 'dismissed' then coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', c.id,
            'position', c.position,
            'prompt', c.prompt,
            'expected_answer', c.expected_answer,
            'match_mode', c.match_mode,
            'required_tokens', c.required_tokens
          )
          order by c.position asc
        )
        from public.verification_challenges c
        where c.verification_id = v.id
      ), '[]'::jsonb)
      else '[]'::jsonb
    end
  )
  from public.ownership_verifications v
  join public.match_candidates m on m.id = v.match_id
  join public.reports l on l.id = v.lost_report_id
  join public.reports f on f.id = v.found_report_id
  where v.id = p_verification
    and (v.claimant_uid = p_uid or v.reviewer_uid = p_uid)
    and l.status = 'submitted'
    and f.status = 'submitted';
$$;

create function public.record_verification_evaluation(
  p_uid text,
  p_verification uuid,
  p_status text,
  p_deterministic_score integer,
  p_ai_assessment text,
  p_ai_confidence numeric,
  p_decision_code text,
  p_results jsonb
)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_row public.ownership_verifications%rowtype;
  v_item jsonb;
  v_updated integer;
  v_expected_count integer;
begin
  if p_status not in ('passed', 'failed', 'manual_review') then
    raise exception 'Invalid automated verification status';
  end if;
  if jsonb_typeof(p_results) <> 'array' then
    raise exception 'Invalid verification results payload';
  end if;

  select v.*
  into v_row
  from public.ownership_verifications v
  join public.match_candidates m on m.id = v.match_id
  join public.reports l on l.id = v.lost_report_id
  join public.reports f on f.id = v.found_report_id
  where v.id = p_verification
    and v.claimant_uid = p_uid
    and v.status = 'pending'
    and m.status <> 'dismissed'
    and l.status = 'submitted'
    and f.status = 'submitted'
  for update of v;

  if v_row.id is null then
    return null;
  end if;

  select count(*) into v_expected_count
  from public.verification_challenges
  where verification_id = p_verification;

  if jsonb_array_length(p_results) <> v_expected_count then
    raise exception 'Result count does not match challenge count';
  end if;

  update public.ownership_verifications
  set status = p_status,
      submitted_at = now(),
      deterministic_score = p_deterministic_score,
      ai_assessment = p_ai_assessment,
      ai_confidence = p_ai_confidence,
      decision_code = p_decision_code
  where id = p_verification;

  for v_item in select value from jsonb_array_elements(p_results) loop
    update public.verification_challenges
    set claimant_answer = v_item->>'claimant_answer',
        deterministic_verdict = v_item->>'deterministic_verdict',
        ai_verdict = v_item->>'ai_verdict'
    where verification_id = p_verification
      and id = (v_item->>'question_id')::uuid
      and claimant_answer is null;
    get diagnostics v_updated = row_count;
    if v_updated <> 1 then
      raise exception 'Invalid or duplicate challenge evaluation';
    end if;
  end loop;

  if exists (
    select 1 from public.verification_challenges
    where verification_id = p_verification and claimant_answer is null
  ) then
    raise exception 'Incomplete challenge evaluation';
  end if;

  return public.project_user_verification(p_uid, p_verification);
end;
$$;

create function public.review_ownership_verification(p_uid text, p_verification uuid, p_decision text)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_row public.ownership_verifications%rowtype;
begin
  if p_decision not in ('passed', 'rejected') then
    raise exception 'Invalid manual review decision';
  end if;

  select v.*
  into v_row
  from public.ownership_verifications v
  join public.reports l on l.id = v.lost_report_id
  join public.reports f on f.id = v.found_report_id
  where v.id = p_verification
    and v.reviewer_uid = p_uid
    and v.status = 'manual_review'
    and l.status = 'submitted'
    and f.status = 'submitted'
  for update of v;

  if v_row.id is null then
    return null;
  end if;

  update public.ownership_verifications
  set status = p_decision,
      reviewed_at = now(),
      reviewed_by = p_uid,
      decision_code = case when p_decision = 'passed' then 'reviewer_approved' else 'reviewer_rejected' end
  where id = p_verification;

  return public.project_user_verification(p_uid, p_verification);
end;
$$;

revoke all on function
  public.project_user_verification(text, uuid),
  public.list_user_verifications(text, integer),
  public.get_user_verification(text, uuid),
  public.get_verification_match_context(text, uuid),
  public.create_ownership_verification(text, uuid, boolean, jsonb),
  public.get_verification_for_evaluation(text, uuid),
  public.record_verification_evaluation(text, uuid, text, integer, text, numeric, text, jsonb),
  public.review_ownership_verification(text, uuid, text)
from public, anon, authenticated;

grant execute on function
  public.list_user_verifications(text, integer),
  public.get_user_verification(text, uuid),
  public.get_verification_match_context(text, uuid),
  public.create_ownership_verification(text, uuid, boolean, jsonb),
  public.get_verification_for_evaluation(text, uuid),
  public.record_verification_evaluation(text, uuid, text, integer, text, numeric, text, jsonb),
  public.review_ownership_verification(text, uuid, text)
to service_role;

commit;
