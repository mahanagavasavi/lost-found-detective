begin;

do $$
begin
  if not exists (
    select 1 from storage.buckets
    where id = 'item-images' and public is false
  ) then
    raise exception 'A private item-images bucket must exist before applying this migration';
  end if;

  if exists (
    select 1
    from pg_catalog.pg_class
    where oid in ('storage.objects'::regclass, 'storage.buckets'::regclass)
      and not relrowsecurity
  ) then
    raise exception 'RLS must be enabled on storage.objects and storage.buckets';
  end if;
end;
$$;

create table public.profiles (
  firebase_uid text primary key check (char_length(firebase_uid) between 1 and 128),
  display_name text check (char_length(display_name) <= 100 and btrim(display_name) <> ''),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.reports (
  id uuid primary key default gen_random_uuid(),
  reporter_uid text not null references public.profiles (firebase_uid) on delete restrict,
  kind text not null check (kind in ('lost', 'found')),
  status text not null default 'draft' check (status in ('draft', 'submitted', 'withdrawn')),
  title text check (char_length(title) <= 100 and btrim(title) <> ''),
  category text check (category in (
    'Bags and luggage', 'Books and stationery', 'Clothing and accessories',
    'Documents and IDs', 'Electronics', 'Jewellery and watches', 'Keys',
    'Wallets and purses', 'Other'
  )),
  description text check (char_length(description) <= 1500 and btrim(description) <> ''),
  occurrence_date date check (isfinite(occurrence_date)),
  approximate_time time check (approximate_time < time '24:00'),
  city text check (char_length(city) <= 100 and btrim(city) <> ''),
  state_or_union_territory text check (state_or_union_territory in (
    'Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam',
    'Bihar', 'Chandigarh', 'Chhattisgarh', 'Dadra and Nagar Haveli and Daman and Diu',
    'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir',
    'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh',
    'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha',
    'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana',
    'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal'
  )),
  approximate_location text check (char_length(approximate_location) <= 200 and btrim(approximate_location) <> ''),
  private_identifying_details text check (char_length(private_identifying_details) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  submitted_at timestamptz,
  constraint reports_submission_consistency check (
    (status <> 'draft' or submitted_at is null)
    and (status <> 'submitted' or submitted_at is not null)
    and (
      submitted_at is null or (
        title is not null and category is not null and description is not null
        and occurrence_date is not null and city is not null
        and state_or_union_territory is not null and approximate_location is not null
      )
    )
  )
);

create index reports_reporter_created_idx
  on public.reports (reporter_uid, created_at desc);

create table public.report_images (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.reports (id) on delete restrict,
  object_path text collate "C" not null unique,
  content_type text check (content_type in ('image/jpeg', 'image/png', 'image/webp')),
  byte_size integer check (byte_size between 1 and 5242880),
  status text not null default 'pending' check (status in ('pending', 'ready', 'failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  ready_at timestamptz,
  constraint report_images_object_path_format
    check (object_path = report_id::text || '/' || id::text),
  constraint report_images_ready_consistency check (
    (status = 'ready') = (ready_at is not null)
    and (status <> 'ready' or (content_type is not null and byte_size is not null))
  )
);

create index report_images_report_id_idx on public.report_images (report_id);

create function public.lfd_set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := statement_timestamp();
  return new;
end;
$$;

revoke all on function public.lfd_set_updated_at() from public, anon, authenticated;

create trigger profiles_set_updated_at before update on public.profiles
  for each row execute function public.lfd_set_updated_at();
create trigger reports_set_updated_at before update on public.reports
  for each row execute function public.lfd_set_updated_at();
create trigger report_images_set_updated_at before update on public.report_images
  for each row execute function public.lfd_set_updated_at();

alter table public.profiles enable row level security;
alter table public.reports enable row level security;
alter table public.report_images enable row level security;

revoke all on table public.profiles, public.reports, public.report_images
  from public, anon, authenticated, service_role;

grant select (firebase_uid, display_name, created_at, updated_at),
  update (display_name) on public.profiles to authenticated;

grant select (
  id, reporter_uid, kind, status, title, category, description, occurrence_date,
  approximate_time, city, state_or_union_territory, approximate_location,
  created_at, updated_at, submitted_at
), update (
  title, category, description, occurrence_date, approximate_time,
  city, state_or_union_territory, approximate_location
) on public.reports to authenticated;

grant select (
  id, report_id, object_path, content_type, byte_size, status, created_at, updated_at, ready_at
) on public.report_images to authenticated;

grant select, insert, update, delete
  on public.profiles, public.reports, public.report_images to service_role;

create policy profiles_owner_select on public.profiles
  for select to authenticated
  using (firebase_uid = (select auth.jwt()->>'sub'));

create policy profiles_owner_update on public.profiles
  for update to authenticated
  using (firebase_uid = (select auth.jwt()->>'sub'))
  with check (firebase_uid = (select auth.jwt()->>'sub'));

create policy reports_owner_select on public.reports
  for select to authenticated
  using (reporter_uid = (select auth.jwt()->>'sub'));

create policy reports_owner_draft_update on public.reports
  for update to authenticated
  using (reporter_uid = (select auth.jwt()->>'sub') and status = 'draft')
  with check (reporter_uid = (select auth.jwt()->>'sub') and status = 'draft');

create policy report_images_owner_ready_select on public.report_images
  for select to authenticated
  using (
    status = 'ready'
    and exists (
      select 1 from public.reports as report
      where report.id = report_images.report_id
        and report.reporter_uid = (select auth.jwt()->>'sub')
    )
  );

-- The permissive policy grants the intended read path. The restrictive policy
-- intersects it with any existing permissive policies on storage.objects.
create policy lfd_item_images_owner_download on storage.objects
  for select to authenticated
  using (bucket_id = 'item-images');

create policy lfd_item_images_download_guard on storage.objects
  as restrictive for select to authenticated
  using (
    bucket_id is distinct from 'item-images'
    or (
      storage.allow_only_operation('object.get_authenticated')
      and exists (
        select 1 from public.report_images as image
        join public.reports as report on report.id = image.report_id
        where image.object_path = objects.name collate "C"
          and image.status = 'ready'
          and report.reporter_uid = (select auth.jwt()->>'sub')
      )
    )
  );

create policy lfd_item_images_anon_read_guard on storage.objects
  as restrictive for select to anon
  using (bucket_id is distinct from 'item-images');

create policy lfd_item_images_insert_guard on storage.objects
  as restrictive for insert to public
  with check (bucket_id is distinct from 'item-images');

create policy lfd_item_images_update_guard on storage.objects
  as restrictive for update to public
  using (bucket_id is distinct from 'item-images')
  with check (bucket_id is distinct from 'item-images');

create policy lfd_item_images_delete_guard on storage.objects
  as restrictive for delete to public
  using (bucket_id is distinct from 'item-images');

-- Prevent broad bucket policies from allowing changes to item-images itself.
create policy lfd_item_images_bucket_insert_guard on storage.buckets
  as restrictive for insert to public
  with check (id is distinct from 'item-images');

create policy lfd_item_images_bucket_update_guard on storage.buckets
  as restrictive for update to public
  using (id is distinct from 'item-images')
  with check (id is distinct from 'item-images');

create policy lfd_item_images_bucket_delete_guard on storage.buckets
  as restrictive for delete to public
  using (id is distinct from 'item-images');

commit;
