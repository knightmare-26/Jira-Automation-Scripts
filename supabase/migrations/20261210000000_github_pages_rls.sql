-- Jira Version Manager: database rules for the GitHub Pages version.
-- Safe to run more than once (Supabase dashboard -> SQL Editor -> paste -> Run).
--
-- The browser talks to Supabase with the public anon key plus the user's login, so every table
-- must only let a user see and change their own rows. Jira tokens are never readable from the
-- browser at all: only the Edge Function (service role) reads or writes jira_credentials.

-- Make sure the columns the app relies on exist (no-op on the current schema).
alter table public.user_settings add column if not exists managed_projects jsonb not null default '[]'::jsonb;
alter table public.user_settings add column if not exists shortcuts jsonb not null default '{}'::jsonb;
alter table public.user_settings add column if not exists updated_at timestamptz not null default now();

-- One settings row and one credentials row per user (upserts rely on it).
do $$
begin
  if not exists (
    select 1 from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
    where i.indrelid = 'public.user_settings'::regclass and i.indisunique and i.indnatts = 1 and a.attname = 'user_id'
  ) then
    create unique index user_settings_user_id_key on public.user_settings(user_id);
  end if;
  if not exists (
    select 1 from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
    where i.indrelid = 'public.jira_credentials'::regclass and i.indisunique and i.indnatts = 1 and a.attname = 'user_id'
  ) then
    create unique index jira_credentials_user_id_key on public.jira_credentials(user_id);
  end if;
end $$;

alter table public.profiles enable row level security;
alter table public.user_settings enable row level security;
alter table public.jira_credentials enable row level security;

-- profiles: read your own row. Sign-up and username lookups go through the Edge Function.
drop policy if exists "profiles: read own" on public.profiles;
create policy "profiles: read own" on public.profiles
  for select to authenticated using (id = auth.uid());

-- user_settings: full access to your own row only.
drop policy if exists "user_settings: read own" on public.user_settings;
drop policy if exists "user_settings: insert own" on public.user_settings;
drop policy if exists "user_settings: update own" on public.user_settings;
drop policy if exists "user_settings: delete own" on public.user_settings;
create policy "user_settings: read own" on public.user_settings
  for select to authenticated using (user_id = auth.uid());
create policy "user_settings: insert own" on public.user_settings
  for insert to authenticated with check (user_id = auth.uid());
create policy "user_settings: update own" on public.user_settings
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "user_settings: delete own" on public.user_settings
  for delete to authenticated using (user_id = auth.uid());

-- jira_credentials: no policies for anon/authenticated = no access from the browser.
-- Drop any older permissive policies so only the service role (Edge Function) can touch it.
do $$
declare p record;
begin
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'jira_credentials' loop
    execute format('drop policy %I on public.jira_credentials', p.policyname);
  end loop;
end $$;
revoke all on public.jira_credentials from anon, authenticated;

-- Older versions of the app were reachable with the anon key alone: take that away.
revoke insert, update, delete on public.profiles from anon;
revoke all on public.user_settings from anon;
