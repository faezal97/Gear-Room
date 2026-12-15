-- Equiption: account photos and usernames.
-- Run once in Supabase: SQL Editor > New query > paste all of this > Run.
-- (Already included in setup.sql for new projects.)

create table if not exists public.profiles (
  email      text primary key check (email = lower(email)),
  username   text check (char_length(username) between 1 and 40),
  photo      text check (photo is null or (photo like 'data:image/%' and length(photo) < 150000)),
  updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;
grant select, insert, update on public.profiles to authenticated;
revoke all on public.profiles from anon;

-- Team members can see everyone's name and photo; each person can only change their own.
drop policy if exists "team sees profiles" on public.profiles;
drop policy if exists "own profile insert" on public.profiles;
drop policy if exists "own profile update" on public.profiles;
create policy "team sees profiles" on public.profiles for select to authenticated
  using (public.is_member('viewer'));
create policy "own profile insert" on public.profiles for insert to authenticated
  with check (email = lower(auth.jwt() ->> 'email') and public.is_member('viewer'));
create policy "own profile update" on public.profiles for update to authenticated
  using (email = lower(auth.jwt() ->> 'email'))
  with check (email = lower(auth.jwt() ->> 'email') and public.is_member('viewer'));

create or replace function public.profiles_stamp() returns trigger
language plpgsql as $$ begin new.updated_at := now(); return new; end $$;
drop trigger if exists profiles_stamp on public.profiles;
create trigger profiles_stamp before insert or update on public.profiles
  for each row execute function public.profiles_stamp();
