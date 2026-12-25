-- Equiption: sign in with a username and a shared team code (no email or password).
-- Run in Supabase: SQL Editor > New query > paste all of this > Run. Run setup.sql first on a new project.
-- BEFORE RUNNING: change CHANGE-THIS-CODE on the last line to your own team code.
-- Type the real code only in Supabase. This file is public on GitHub.
-- Also turn on: Authentication > Sign In / Providers > Allow anonymous sign-ins.
-- Safe to run again: existing people, photos and gear are kept.

-- One row per person. Delete a row here to remove someone.
create table if not exists public.people (
  id         uuid primary key default gen_random_uuid(),
  username   text not null check (char_length(username) between 1 and 40),
  photo      text check (photo is null or (photo like 'data:image/%' and length(photo) < 150000)),
  role       text not null default 'editor' check (role in ('editor', 'viewer')),
  email      text unique,  -- only for people who had an email login before
  created_at timestamptz not null default now()
);
create unique index if not exists people_username_key on public.people (lower(username));

-- Which phones and computers belong to which person.
create table if not exists public.devices (
  uid       uuid primary key references auth.users (id) on delete cascade,
  person_id uuid not null references public.people (id) on delete cascade,
  added_at  timestamptz not null default now()
);

-- The team code (scrambled) and recent wrong guesses. Nobody can read these through the app.
create table if not exists public.team_code (
  one  boolean primary key default true check (one),
  hash text not null
);
create table if not exists public.join_attempts (
  uid uuid not null,
  at  timestamptz not null default now()
);

alter table public.people        enable row level security;
alter table public.devices       enable row level security;
alter table public.team_code     enable row level security;
alter table public.join_attempts enable row level security;
revoke all on public.people, public.devices, public.team_code, public.join_attempts from anon, authenticated;
grant select (id, username, photo, role) on public.people to authenticated;
grant update (username, photo)           on public.people to authenticated;

-- Bring over everyone who already had an account.
insert into public.people (username, photo, role, email)
select left(name, 36) || case when n > 1 then ' ' || n else '' end, photo, role, email
from (
  select m.email, m.role, p.photo, x.name,
         row_number() over (partition by lower(x.name) order by m.added_at, m.email) as n
  from public.members m
  left join public.profiles p on p.email = m.email
  cross join lateral (select coalesce(nullif(trim(p.username), ''), split_part(m.email, '@', 1)) as name) x
  where m.email <> 'you@example.com'
) old
on conflict do nothing;

-- Who is using this device? Old email logins keep working until they sign out.
create or replace function public.my_person() returns uuid
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select d.person_id from public.devices d where d.uid = auth.uid()),
    (select p.id from public.people p where p.email = nullif(lower(auth.jwt() ->> 'email'), ''))
  )
$$;

-- Every access rule on the gear data goes through this.
create or replace function public.is_member(min_role text default 'viewer') returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.people p
    where p.id = public.my_person() and (min_role = 'viewer' or p.role = 'editor')
  )
$$;

drop policy if exists "team sees people"  on public.people;
drop policy if exists "own person update" on public.people;
create policy "team sees people" on public.people for select to authenticated
  using (public.is_member('viewer'));
create policy "own person update" on public.people for update to authenticated
  using (id = public.my_person()) with check (id = public.my_person());

create or replace function public.whoami() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', p.id, 'username', p.username, 'photo', p.photo, 'role', p.role, 'email', p.email)
  from public.people p where p.id = public.my_person()
$$;

-- Join with a username and the team code. Wrong guesses are limited so the code can't be guessed by trying.
create or replace function public.join_team(p_username text, p_code text, p_existing boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me     uuid := auth.uid();
  name   text := trim(regexp_replace(coalesce(p_username, ''), '\s+', ' ', 'g'));
  secret text;
  person public.people;
begin
  if me is null then return jsonb_build_object('status', 'no_session'); end if;
  if char_length(name) not between 1 and 40 then return jsonb_build_object('status', 'bad_name'); end if;
  select hash into secret from public.team_code;
  if secret is null then return jsonb_build_object('status', 'no_code'); end if;

  perform pg_advisory_xact_lock(727401);  -- one at a time, so the limit can't be dodged
  delete from public.join_attempts where at < now() - interval '1 hour';
  if (select count(*) from public.join_attempts where uid = me) >= 8
     or (select count(*) from public.join_attempts) >= 40 then
    return jsonb_build_object('status', 'wait');
  end if;
  if extensions.crypt(lower(trim(coalesce(p_code, ''))), secret) <> secret then
    insert into public.join_attempts (uid) values (me);
    return jsonb_build_object('status', 'bad_code');
  end if;

  select * into person from public.people where lower(username) = lower(name);
  if found and not p_existing then
    return jsonb_build_object('status', 'exists', 'username', person.username);
  elsif not found then
    insert into public.people (username) values (name) returning * into person;
  end if;
  insert into public.devices (uid, person_id) values (me, person.id)
    on conflict (uid) do update set person_id = excluded.person_id, added_at = now();
  return jsonb_build_object('status', 'ok');
end $$;

-- Sets or changes the team code. Only works from the SQL Editor.
create or replace function public.set_team_code(code text) returns text
language plpgsql security definer set search_path = '' as $$
begin
  if code is null or char_length(trim(code)) < 6 or trim(code) = 'CHANGE-THIS-CODE' then
    raise exception 'Pick your own team code first: at least 6 characters, on the last line.';
  end if;
  insert into public.team_code (one, hash) values (true, extensions.crypt(lower(trim(code)), extensions.gen_salt('bf')))
    on conflict (one) do update set hash = excluded.hash;
  delete from public.join_attempts where true;
  return 'Team code saved';
end $$;

-- Records who changed gear data last: now their username.
create or replace function public.docs_stamp() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.updated_at := now();
  new.updated_by := (select username from public.people where id = public.my_person());
  return new;
end $$;

revoke execute on function public.my_person(), public.is_member(text), public.whoami(),
  public.join_team(text, text, boolean), public.set_team_code(text) from public, anon, authenticated;
grant execute on function public.my_person(), public.is_member(text), public.whoami(),
  public.join_team(text, text, boolean) to authenticated;

select public.set_team_code('CHANGE-THIS-CODE');
