-- Gear room database setup.
-- Run once in Supabase: SQL Editor > New query > paste all of this > Run.
-- Then add your team's emails at the bottom (or later in Table Editor > members).

-- Who may use Gear room. role: 'editor' can change things, 'viewer' can only look.
create table if not exists public.members (
  email    text primary key check (email = lower(email)),
  role     text not null default 'editor' check (role in ('editor', 'viewer')),
  added_at timestamptz not null default now()
);

-- All app data: gear items, check-outs and shoot lists, one row per record.
create table if not exists public.docs (
  collection text not null check (collection in ('items', 'checkouts', 'lists')),
  id         text not null,
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by text,
  primary key (collection, id)
);
alter table public.docs replica identity full;  -- so live updates include deleted rows

-- Records who changed a row last, and when.
create or replace function public.docs_stamp() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.updated_at := now();
  new.updated_by := lower(auth.jwt() ->> 'email');
  return new;
end $$;
drop trigger if exists docs_stamp on public.docs;
create trigger docs_stamp before insert or update on public.docs
  for each row execute function public.docs_stamp();

-- Is the signed-in person on the team list (with at least this role)?
create or replace function public.is_member(min_role text default 'viewer') returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.members m
    where m.email = lower(auth.jwt() ->> 'email')
      and (min_role = 'viewer' or m.role = 'editor')
  )
$$;
revoke execute on function public.is_member(text) from anon, public;
grant execute on function public.is_member(text) to authenticated;

-- Table permissions for signed-in people (newer Supabase projects grant none by default).
-- Outsiders (anon) get nothing; the policies below then limit signed-in people to the team list.
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.docs to authenticated;
grant select on public.members to authenticated;
revoke all on public.docs, public.members from anon;

-- Row-level security: nobody outside the team list can read or change anything.
alter table public.members enable row level security;
alter table public.docs    enable row level security;

drop policy if exists "see own membership" on public.members;
create policy "see own membership" on public.members
  for select to authenticated using (email = lower(auth.jwt() ->> 'email'));

drop policy if exists "team can read"   on public.docs;
drop policy if exists "editors insert"  on public.docs;
drop policy if exists "editors update"  on public.docs;
drop policy if exists "editors delete"  on public.docs;
create policy "team can read"  on public.docs for select to authenticated using (public.is_member('viewer'));
create policy "editors insert" on public.docs for insert to authenticated with check (public.is_member('editor'));
create policy "editors update" on public.docs for update to authenticated using (public.is_member('editor')) with check (public.is_member('editor'));
create policy "editors delete" on public.docs for delete to authenticated using (public.is_member('editor'));

-- Live updates: everyone sees changes as they happen.
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when duplicate_object then null;
end $$;

-- Your team. Replace these with real emails (lower case), one line each.
-- People then create their own login in the app (Create account) and confirm their email once.
insert into public.members (email, role) values
  ('you@example.com', 'editor')
on conflict (email) do nothing;
