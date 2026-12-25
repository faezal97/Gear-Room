-- Equiption: item photos, nightly backups and overdue reminders.
-- Run in Supabase: SQL Editor > New query > paste all of this > Run. Nothing to change first.
-- Run setup.sql and username-login.sql before it on a new project.
-- Safe to run again: existing photos, backups and devices are kept.

create extension if not exists pg_cron;  -- runs jobs on a schedule
create extension if not exists pg_net;   -- lets a job call the reminder sender

-- ---------- item photos ----------
-- Kept apart from the gear records so the inventory stays quick to load.
create table if not exists public.photos (
  item_id    text primary key,
  v          bigint not null,
  thumb      text not null check (thumb like 'data:image/%' and length(thumb) < 60000),
  image      text not null check (image like 'data:image/%' and length(image) < 900000),
  updated_at timestamptz not null default now()
);
alter table public.photos enable row level security;
revoke all on public.photos from anon, authenticated;
grant select, insert, update, delete on public.photos to authenticated;
drop policy if exists "team sees photos"      on public.photos;
drop policy if exists "editors add photos"    on public.photos;
drop policy if exists "editors change photos" on public.photos;
drop policy if exists "editors remove photos" on public.photos;
create policy "team sees photos"      on public.photos for select to authenticated using (public.is_member('viewer'));
create policy "editors add photos"    on public.photos for insert to authenticated with check (public.is_member('editor'));
create policy "editors change photos" on public.photos for update to authenticated using (public.is_member('editor')) with check (public.is_member('editor'));
create policy "editors remove photos" on public.photos for delete to authenticated using (public.is_member('editor'));

-- ---------- backups ----------
-- A full copy of every gear record, taken each night and kept for 30 days.
-- The app can list and restore these but has no way to change or delete them.
create table if not exists public.backups (
  id       bigint generated always as identity primary key,
  taken_at timestamptz not null default now(),
  kind     text not null check (kind in ('nightly', 'before restore')),
  records  integer not null default 0
);
create table if not exists public.backup_rows (
  backup_id  bigint not null references public.backups (id) on delete cascade,
  collection text not null,
  id         text not null,
  data       jsonb not null,
  primary key (backup_id, collection, id)
);
alter table public.backups     enable row level security;
alter table public.backup_rows enable row level security;
revoke all on public.backups, public.backup_rows from anon, authenticated;

create or replace function public.take_backup(p_kind text default 'nightly') returns bigint
language plpgsql security definer set search_path = '' as $$
declare b bigint; n integer;
begin
  insert into public.backups (kind) values (p_kind) returning id into b;
  insert into public.backup_rows (backup_id, collection, id, data)
    select b, d.collection, d.id, d.data from public.docs d;
  get diagnostics n = row_count;
  update public.backups set records = n where id = b;
  delete from public.backups where taken_at < now() - interval '30 days';
  delete from public.backups where kind = 'before restore' and id not in
    (select x.id from public.backups x where x.kind = 'before restore' order by x.id desc limit 10);
  -- Photos of items that are gone from the inventory and from every backup.
  delete from public.photos p
    where p.updated_at < now() - interval '1 day'
      and not exists (select 1 from public.docs d where d.collection = 'items' and d.id = p.item_id)
      and not exists (select 1 from public.backup_rows r where r.collection = 'items' and r.id = p.item_id);
  return b;
end $$;

-- Each backup, with how many of its records have since been deleted or changed.
create or replace function public.list_backups() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_member('viewer') then raise exception 'permission denied' using errcode = '42501'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', b.id, 'taken_at', b.taken_at, 'kind', b.kind, 'records', b.records,
      'deleted', (select count(*) from public.backup_rows r where r.backup_id = b.id
        and not exists (select 1 from public.docs d where d.collection = r.collection and d.id = r.id)),
      'changed', (select count(*) from public.backup_rows r join public.docs d using (collection, id)
        where r.backup_id = b.id and d.data <> r.data),
      'added', (select count(*) from public.docs d where not exists
        (select 1 from public.backup_rows r where r.backup_id = b.id and r.collection = d.collection and r.id = d.id))
      ) order by b.taken_at desc) from public.backups b), '[]'::jsonb);
end $$;

-- p_all = false: only bring back records that were deleted since. Nothing else changes.
-- p_all = true:  put everything back exactly as it was that day.
-- Either way a "before restore" copy is taken first, so a restore can itself be undone.
create or replace function public.restore_backup(p_id bigint, p_all boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare back integer := 0; changed integer := 0; removed integer := 0;
begin
  if not public.is_member('editor') then raise exception 'permission denied' using errcode = '42501'; end if;
  perform pg_advisory_xact_lock(727402);
  -- Held until the restore ends, so the nightly clean-up can't remove it halfway.
  perform 1 from public.backups where id = p_id for update;
  if not found then return jsonb_build_object('status', 'gone'); end if;
  create temp table if not exists restoring (collection text, id text, data jsonb) on commit drop;
  delete from pg_temp.restoring where true;
  insert into pg_temp.restoring select r.collection, r.id, r.data from public.backup_rows r where r.backup_id = p_id;
  perform public.take_backup('before restore');
  if p_all then
    delete from public.docs d where not exists
      (select 1 from pg_temp.restoring r where r.collection = d.collection and r.id = d.id);
    get diagnostics removed = row_count;
    update public.docs d set data = r.data from pg_temp.restoring r
      where r.collection = d.collection and r.id = d.id and r.data <> d.data;
    get diagnostics changed = row_count;
  end if;
  insert into public.docs (collection, id, data)
    select r.collection, r.id, r.data from pg_temp.restoring r
    on conflict (collection, id) do nothing;
  get diagnostics back = row_count;
  return jsonb_build_object('status', 'ok', 'back', back, 'changed', changed, 'removed', removed);
end $$;

-- ---------- overdue reminders ----------
-- Phones and computers that asked for reminders. The app can't read these.
create table if not exists public.push_devices (
  endpoint   text primary key check (endpoint like 'https://%' and length(endpoint) < 2000),
  person_id  uuid not null references public.people (id) on delete cascade,
  p256dh     text not null check (length(p256dh) < 200),
  auth       text not null check (length(auth) < 100),
  test       boolean not null default false,
  created_at timestamptz not null default now()
);
-- The key pair that signs notifications. The sender makes it by itself the first time it runs.
create table if not exists public.push_keys (
  one         boolean primary key default true check (one),
  public_key  text not null,
  private_key text not null
);
create table if not exists public.reminders_sent (
  checkout_id text not null,
  person_id   uuid not null references public.people (id) on delete cascade,
  last_at     timestamptz not null default now(),
  primary key (checkout_id, person_id)
);
alter table public.push_devices   enable row level security;
alter table public.push_keys      enable row level security;
alter table public.reminders_sent enable row level security;
revoke all on public.push_devices, public.push_keys, public.reminders_sent from anon, authenticated;

create or replace function public.save_push(p_endpoint text, p_p256dh text, p_auth text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_member('viewer') then raise exception 'permission denied' using errcode = '42501'; end if;
  insert into public.push_devices (endpoint, person_id, p256dh, auth)
    values (p_endpoint, public.my_person(), p_p256dh, p_auth)
    on conflict (endpoint) do update set person_id = excluded.person_id, p256dh = excluded.p256dh, auth = excluded.auth;
end $$;

create or replace function public.remove_push(p_endpoint text) returns void
language sql security definer set search_path = '' as $$
  delete from public.push_devices where endpoint = p_endpoint and person_id = public.my_person()
$$;

-- Asks for one test notification on this device.
create or replace function public.test_push(p_endpoint text) returns void
language sql security definer set search_path = '' as $$
  update public.push_devices set test = true where endpoint = p_endpoint and person_id = public.my_person()
$$;

-- The rest is only for the sender (service_role), never for the app.
create or replace function public.push_keypair(p_public text default null, p_private text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if p_public is not null and p_private is not null then
    insert into public.push_keys (one, public_key, private_key) values (true, p_public, p_private) on conflict (one) do nothing;
  end if;
  return (select jsonb_build_object('publicKey', public_key, 'privateKey', private_key) from public.push_keys);
end $$;

-- Everything due to be sent right now, marked as sent in the same step so nobody gets it twice.
-- One reminder when a check-out becomes overdue, then one a day until it's back.
create or replace function public.claim_reminders() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare due jsonb; tests jsonb;
begin
  with late as (
    select d.id, d.data, to_timestamp((d.data ->> 'dueAt')::numeric / 1000) as due_at,
      (select jsonb_agg(coalesce(d.data -> 'itemNames' ->> i, 'An item'))
         from jsonb_array_elements_text(d.data -> 'itemIds') i
        where coalesce(d.data -> 'returned' ->> i, '0') in ('0', 'false')) as names
    from public.docs d
    where d.collection = 'checkouts'
      and case when jsonb_typeof(d.data -> 'dueAt') = 'number' and jsonb_typeof(d.data -> 'itemIds') = 'array'
               then (d.data ->> 'dueAt')::numeric > 0 and (d.data ->> 'dueAt')::numeric < extract(epoch from now()) * 1000
               else false end
  ), who as (
    -- Whoever has it. For things sent to a client, whoever sent them.
    select l.*, p.id as person_id
    from late l
    cross join lateral (
      select p.id from public.people p
      where case when l.data ->> 'kind' = 'sent'
                 then p.id::text = l.data ->> 'recordedById' or lower(p.username) = lower(l.data ->> 'recordedBy')
                 else p.id::text in (l.data ->> 'takenById', l.data ->> 'recordedById') or lower(p.username) = lower(l.data ->> 'person') end
      order by (p.id::text = l.data ->> 'takenById') desc nulls last,
               (lower(p.username) = lower(l.data ->> 'person')) desc nulls last,
               (p.id::text = l.data ->> 'recordedById') desc nulls last
      limit 1
    ) p
    where l.names is not null
      and exists (select 1 from public.push_devices x where x.person_id = p.id)
  ), claimed as (
    insert into public.reminders_sent as s (checkout_id, person_id)
      select id, person_id from who
      on conflict (checkout_id, person_id) do update set last_at = now()
        where s.last_at < now() - interval '23 hours 55 minutes'
      returning checkout_id, person_id
  )
  select jsonb_agg(jsonb_build_object('id', w.id, 'kind', w.data ->> 'kind', 'seg', w.data ->> 'seg',
      'person', w.data ->> 'person', 'shoot', w.data ->> 'shoot', 'names', w.names, 'mine', w.data ->> 'takenById' = w.person_id::text,
      'hours', floor(extract(epoch from now() - w.due_at) / 3600),
      'devices', (select jsonb_agg(jsonb_build_object('endpoint', x.endpoint, 'p256dh', x.p256dh, 'auth', x.auth))
                    from public.push_devices x where x.person_id = w.person_id)))
    into due
    from who w join claimed c on c.checkout_id = w.id and c.person_id = w.person_id;

  with t as (update public.push_devices set test = false where test returning endpoint, p256dh, auth)
  select jsonb_agg(jsonb_build_object('endpoint', endpoint, 'p256dh', p256dh, 'auth', auth)) into tests from t;

  delete from public.reminders_sent where last_at < now() - interval '30 days';
  return jsonb_build_object('due', coalesce(due, '[]'::jsonb), 'tests', coalesce(tests, '[]'::jsonb));
end $$;

-- A device that turned notifications off or removed the app.
create or replace function public.drop_push(p_endpoint text) returns void
language sql security definer set search_path = '' as $$
  delete from public.push_devices where endpoint = p_endpoint
$$;

-- ---------- who may call what ----------
revoke execute on function public.take_backup(text), public.list_backups(), public.restore_backup(bigint, boolean),
  public.save_push(text, text, text), public.remove_push(text), public.test_push(text),
  public.push_keypair(text, text), public.claim_reminders(), public.drop_push(text) from public, anon, authenticated;
grant execute on function public.list_backups(), public.restore_backup(bigint, boolean),
  public.save_push(text, text, text), public.remove_push(text), public.test_push(text) to authenticated;
grant execute on function public.push_keypair(text, text), public.claim_reminders(), public.drop_push(text) to service_role;

-- ---------- schedule ----------
select cron.schedule('equiption-backup', '15 21 * * *', $$select public.take_backup('nightly')$$);  -- every night, 21:15 UTC
select cron.schedule('equiption-reminders', '*/15 * * * *', $$
  select net.http_post(url := 'https://lbpbmvxjytiuzzkltpfz.supabase.co/functions/v1/clever-endpoint', body := '{}'::jsonb)
$$);

-- Take the first backup now.
select public.take_backup('nightly') as first_backup;
