begin;

create table public.match_candidates (
  id uuid primary key default gen_random_uuid(),
  lost_report_id uuid not null references public.reports(id) on delete cascade,
  found_report_id uuid not null references public.reports(id) on delete cascade,
  score integer not null check (score between 0 and 100),
  explanation text not null check (char_length(explanation) between 1 and 600),
  evidence_revision timestamptz not null,
  lost_response text not null default 'pending' check (lost_response in ('pending', 'interested', 'dismissed')),
  found_response text not null default 'pending' check (found_response in ('pending', 'interested', 'dismissed')),
  status text generated always as (
    case when lost_response = 'dismissed' or found_response = 'dismissed' then 'dismissed'
         when lost_response = 'interested' and found_response = 'interested' then 'both_interested'
         else 'potential' end
  ) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (lost_report_id, found_report_id),
  check (lost_report_id <> found_report_id)
);

create index match_candidates_found_idx on public.match_candidates(found_report_id);
create index reports_matching_candidates_idx
  on public.reports(kind, category, state_or_union_territory, occurrence_date)
  where status = 'submitted';

create table public.match_scan_state (
  report_id uuid primary key references public.reports(id) on delete cascade,
  scanned_revision timestamptz,
  retry_after timestamptz,
  lease_id uuid,
  leased_until timestamptz
);

alter table public.match_candidates enable row level security;
alter table public.match_scan_state enable row level security;
revoke all on public.match_candidates, public.match_scan_state from public, anon, authenticated, service_role;
grant select (id, status, score, explanation, created_at, updated_at) on public.match_candidates to authenticated;
grant select, insert, update, delete on public.match_candidates, public.match_scan_state to service_role;

create policy match_candidates_participants on public.match_candidates for select to authenticated
using (exists (
  select 1 from public.reports as report
  where report.id in (match_candidates.lost_report_id, match_candidates.found_report_id)
    and report.reporter_uid = (select auth.jwt()->>'sub')
));

-- The poller leases a revision using the existing report and ready-image timestamps.
-- Neither report creation nor photo upload depends on the matching worker.
create function public.claim_match_scan()
returns table(report_id uuid, revision timestamptz, lease_id uuid)
language sql volatile set search_path = ''
as $$
  with target as (
    select r.id, greatest(r.updated_at, photo.latest) as revision
    from public.reports r
    left join public.match_scan_state s on s.report_id = r.id
    left join lateral (
      select max(i.ready_at) as latest from public.report_images i
      where i.report_id = r.id and i.status = 'ready'
    ) photo on true
    where r.status = 'submitted'
      and (s.scanned_revision is null or s.scanned_revision < greatest(r.updated_at, photo.latest))
      and (s.leased_until is null or s.leased_until <= now())
      and (s.retry_after is null or s.retry_after <= now())
    order by greatest(r.updated_at, photo.latest), r.id
    limit 1
    for update of r skip locked
  ), claimed as (
    insert into public.match_scan_state as s (report_id, lease_id, leased_until)
    select t.id, gen_random_uuid(), now() + interval '3 minutes' from target t
    on conflict on constraint match_scan_state_pkey do update
      set lease_id = excluded.lease_id, leased_until = excluded.leased_until
      where (s.leased_until is null or s.leased_until <= now())
        and (s.retry_after is null or s.retry_after <= now())
        and (s.scanned_revision is null or s.scanned_revision < (select t.revision from target t))
    returning s.report_id, s.lease_id
  )
  select c.report_id, t.revision, c.lease_id from claimed c join target t on t.id = c.report_id;
$$;

create function public.finish_match_scan(p_report uuid, p_lease uuid, p_revision timestamptz, p_succeeded boolean)
returns void language sql volatile set search_path = ''
as $$
  update public.match_scan_state
  set scanned_revision = case when p_succeeded then p_revision else scanned_revision end,
      retry_after = case when p_succeeded then null else now() + interval '2 minutes' end,
      lease_id = null, leased_until = null
  where report_id = p_report and lease_id = p_lease and leased_until > now();
$$;

create function public.save_match_candidate(p_lost uuid, p_found uuid, p_score integer, p_explanation text, p_revision timestamptz)
returns void language sql volatile set search_path = ''
as $$
  with stale as (
    delete from public.match_candidates m
    where m.lost_report_id = p_lost and m.found_report_id = p_found and p_score is null
      and m.evidence_revision < p_revision and m.lost_response = 'pending' and m.found_response = 'pending'
  )
  insert into public.match_candidates as m (lost_report_id, found_report_id, score, explanation, evidence_revision)
  select l.id, f.id, p_score, p_explanation, p_revision
  from public.reports l cross join public.reports f
  where l.id = p_lost and f.id = p_found and l.kind = 'lost' and f.kind = 'found'
    and l.status = 'submitted' and f.status = 'submitted'
    and l.reporter_uid <> f.reporter_uid and l.category = f.category and p_score is not null
  on conflict (lost_report_id, found_report_id) do update
  set score = excluded.score, explanation = excluded.explanation,
      evidence_revision = excluded.evidence_revision, updated_at = now()
  where m.evidence_revision < excluded.evidence_revision
    and m.lost_response = 'pending' and m.found_response = 'pending';
$$;

-- Server-only API projections. Counterpart titles, detailed locations, private
-- details, image paths and owner identifiers are excluded from the result.
create function public.list_user_matches(p_uid text, p_offset integer)
returns setof jsonb language sql stable set search_path = ''
as $$
  select jsonb_build_object(
    'id', m.id, 'score', m.score, 'status', m.status, 'explanation', m.explanation,
    'response', case when l.reporter_uid = p_uid then m.lost_response else m.found_response end,
    'ownKind', case when l.reporter_uid = p_uid then 'lost' else 'found' end,
    'category', l.category,
    'otherRegion', case when l.reporter_uid = p_uid then f.state_or_union_territory else l.state_or_union_territory end,
    'otherDate', case when l.reporter_uid = p_uid then f.occurrence_date else l.occurrence_date end
  )
  from public.match_candidates m
  join public.reports l on l.id = m.lost_report_id
  join public.reports f on f.id = m.found_report_id
  where l.status = 'submitted' and f.status = 'submitted'
    and (l.reporter_uid = p_uid or f.reporter_uid = p_uid)
  order by m.created_at desc, m.id desc
  limit 21 offset greatest(0, p_offset);
$$;

create function public.respond_to_match(p_uid text, p_match uuid, p_response text)
returns boolean language sql volatile set search_path = ''
as $$
  with changed as (
    update public.match_candidates m
    set lost_response = case when l.reporter_uid = p_uid then p_response else m.lost_response end,
        found_response = case when f.reporter_uid = p_uid then p_response else m.found_response end,
        updated_at = now()
    from public.reports l, public.reports f
    where m.id = p_match and l.id = m.lost_report_id and f.id = m.found_report_id
      and l.status = 'submitted' and f.status = 'submitted' and m.status = 'potential'
      and (l.reporter_uid <> f.reporter_uid)
      and p_response in ('interested', 'dismissed')
      and ((l.reporter_uid = p_uid and m.lost_response = 'pending')
        or (f.reporter_uid = p_uid and m.found_response = 'pending'))
    returning m.id
  )
  select exists(select 1 from changed);
$$;

revoke all on function public.claim_match_scan(), public.finish_match_scan(uuid, uuid, timestamptz, boolean),
  public.save_match_candidate(uuid, uuid, integer, text, timestamptz), public.list_user_matches(text, integer),
  public.respond_to_match(text, uuid, text) from public, anon, authenticated;
grant execute on function public.claim_match_scan(), public.finish_match_scan(uuid, uuid, timestamptz, boolean),
  public.save_match_candidate(uuid, uuid, integer, text, timestamptz), public.list_user_matches(text, integer),
  public.respond_to_match(text, uuid, text) to service_role;

commit;
