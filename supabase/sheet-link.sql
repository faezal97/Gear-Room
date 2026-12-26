-- Equiption: the link to a Google Sheet.
-- Run in Supabase: SQL Editor > New query > paste all of this > Run. Nothing to change first.
-- The result shows a link key ONCE. Copy it; the sheet asks for it. Don't share it or put it on GitHub.
-- Running this again makes a new key and stops the old one. No gear is changed.
-- To cut the link at any time, run:  delete from public.sheet_key;

-- Only a scrambled copy of the key is kept. The app can't read it.
create table if not exists public.sheet_key (
  one        boolean primary key default true check (one),
  hash       text not null,
  created_at timestamptz not null default now()
);
alter table public.sheet_key enable row level security;
revoke all on public.sheet_key from anon, authenticated;

create or replace function public.sheet_key_ok(p_key text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.sheet_key
    where hash = encode(sha256(convert_to(coalesce(p_key, ''), 'UTF8')), 'hex'))
$$;

-- A mark that changes whenever gear or a check-out is added, changed or deleted.
create or replace function public.sheet_version() returns text
language sql stable security definer set search_path = '' as $$
  select count(*) || '@' || coalesce(max(updated_at)::text, '')
  from public.docs where collection in ('items', 'checkouts')
$$;

-- What the sheet may see: gear details and who has what right now. No photos, people, logs or lists.
create or replace function public.sheet_pull(p_key text, p_since text default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v text;
begin
  if not public.sheet_key_ok(p_key) then raise exception 'wrong link key' using errcode = '42501'; end if;
  v := public.sheet_version();
  if v = p_since then return jsonb_build_object('version', v); end if;
  return jsonb_build_object('version', v,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object('id', d.id, 'u', floor(extract(epoch from d.updated_at) * 1000),
        'side', case when d.data ->> 'seg' = 'np' then case when d.data ->> 'kind' = 'panel' then 'panel' else 'np' end else 'prod' end,
        'd', (select coalesce(jsonb_object_agg(k, d.data -> k), '{}'::jsonb) from unnest(public.sheet_fields()) k where d.data ? k))
        order by d.data ->> 'category', d.data ->> 'name', d.id)
      from public.docs d where d.collection = 'items'), '[]'::jsonb),
    'held', coalesce((
      select jsonb_agg(jsonb_build_object('id', i, 'person', c.data -> 'person', 'due', c.data -> 'dueAt', 'kind', c.data -> 'kind'))
      from public.docs c
      cross join lateral jsonb_array_elements_text(case when jsonb_typeof(c.data -> 'itemIds') = 'array' then c.data -> 'itemIds' else '[]'::jsonb end) i
      where c.collection = 'checkouts' and coalesce(c.data -> 'returned' ->> i, '0') in ('0', 'false')), '[]'::jsonb));
end $$;

-- The only details the sheet can fill in.
create or replace function public.sheet_fields() returns text[]
language sql immutable set search_path = '' as $$
  select array['name', 'category', 'tag', 'serial', 'qty', 'condition', 'location', 'notes', 'owner', 'missing', 'price', 'bought',
    'capacity', 'contents', 'ram', 'disk', 'mon', 'input', 'audio', 'assigned']
$$;

-- Saves changes made in the sheet. It can add and edit gear, but never delete it, and never touch check-outs.
-- p_changes: [{"id": "...", "side": "prod|np|panel", "new": true, "set": {"name": "..."}}]
create or replace function public.sheet_push(p_key text, p_changes jsonb, p_first boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c jsonb; f text; x jsonb; good jsonb; n integer; added integer := 0; changed integer := 0; skipped jsonb := '[]';
  now_ms bigint := floor(extract(epoch from clock_timestamp()) * 1000);
begin
  if not public.sheet_key_ok(p_key) then raise exception 'wrong link key' using errcode = '42501'; end if;
  if jsonb_typeof(p_changes) is distinct from 'array' or jsonb_array_length(p_changes) > 2000 then raise exception 'bad request'; end if;
  if p_first then perform public.take_backup('nightly'); end if;  -- a safety copy before the sheet and app are first joined
  for c in select * from jsonb_array_elements(p_changes) loop
    good := '{}';
    if jsonb_typeof(c -> 'set') = 'object' then
      foreach f in array public.sheet_fields() loop
        continue when not (c -> 'set') ? f;
        x := c -> 'set' -> f;
        if f = 'qty' then
          continue when jsonb_typeof(x) <> 'number' or (x #>> '{}')::numeric not between 1 and 99999;
          x := to_jsonb(floor((x #>> '{}')::numeric)::integer);
        elsif f = 'price' then
          continue when jsonb_typeof(x) not in ('number', 'null');
          continue when jsonb_typeof(x) = 'number' and (x #>> '{}')::numeric not between 0 and 1e12;
        else
          continue when jsonb_typeof(x) <> 'string';
          x := to_jsonb(left(trim(x #>> '{}'), 1000));
          continue when f in ('name', 'category') and x = '""';
          continue when f = 'condition' and x #>> '{}' not in ('mint', 'good', 'attn', 'repair', 'retired');
          continue when f = 'bought' and x #>> '{}' !~ '^(\d{4}-\d\d-\d\d)?$';
        end if;
        good := good || jsonb_build_object(f, x);
      end loop;
    end if;
    if coalesce(c ->> 'new', '') = 'true' then
      if coalesce(c ->> 'id', '') !~ '^[a-z0-9]{20}$' or not good ? 'name' or coalesce(c ->> 'side', '') not in ('prod', 'np', 'panel') then
        skipped := skipped || jsonb_build_array(c -> 'id'); continue;
      end if;
      insert into public.docs (collection, id, data) values ('items', c ->> 'id',
        case c ->> 'side' when 'prod' then '{"category": "Other", "qty": 1}'::jsonb
                          when 'np' then '{"seg": "np", "kind": "item", "category": "Other"}'::jsonb
                          else '{"seg": "np", "kind": "panel"}'::jsonb end
        || '{"tag": "", "serial": "", "condition": "good", "location": "", "notes": ""}'::jsonb
        || good || jsonb_build_object('createdAt', now_ms, 'updatedAt', now_ms))
        on conflict (collection, id) do nothing;
      get diagnostics n = row_count; added := added + n;
    elsif good <> '{}'::jsonb then
      update public.docs set data = data || good || jsonb_build_object('updatedAt', now_ms)
        where collection = 'items' and id = c ->> 'id' and not data @> good;
      get diagnostics n = row_count; changed := changed + n;
    end if;
  end loop;
  return jsonb_build_object('added', added, 'changed', changed, 'skipped', skipped);
end $$;

create or replace function public.new_sheet_key() returns text
language plpgsql security definer set search_path = '' as $$
declare k text := 'eqs_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  insert into public.sheet_key (one, hash) values (true, encode(sha256(convert_to(k, 'UTF8')), 'hex'))
    on conflict (one) do update set hash = excluded.hash, created_at = now();
  return k;
end $$;

-- The sheet has no sign-in, so these two are open to call, but they do nothing without the key.
revoke execute on function public.sheet_key_ok(text), public.sheet_version(), public.sheet_fields(), public.new_sheet_key(),
  public.sheet_pull(text, text), public.sheet_push(text, jsonb, boolean) from public, anon, authenticated;
grant usage on schema public to anon;
grant execute on function public.sheet_pull(text, text), public.sheet_push(text, jsonb, boolean) to anon;

select public.new_sheet_key() as copy_this_link_key;
