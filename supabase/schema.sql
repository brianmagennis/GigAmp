-- GigAmp accounts. Run once in the Supabase SQL editor (Dashboard > SQL Editor > New query).
-- Safe to run again: everything is "if not exists" or "or replace".
--
-- Sign-in is optional and exists for one reason: so stars and For You follow someone
-- between devices. Four tables, all locked to their owner by row level security.
-- The site talks to these with the project's public (anon / publishable) key, which is
-- safe to ship in docs/config.js precisely because of the policies below.

create table if not exists public.profiles (
  id             uuid primary key references auth.users (id) on delete cascade,
  email          text not null,
  city           text not null,                       -- home city slug: vancouver, belfast, glasgow
  updates_opt_in boolean not null default false,      -- ticked "email me about GigAmp". Never assumed.
  opted_in_at    timestamptz,                         -- when they ticked it: the consent record
  anon_id        uuid,                                -- the browser's gigamp:anon id at first sign-in
  created_at     timestamptz not null default now()
);

create table if not exists public.saved_shows (
  user_id    uuid not null references auth.users (id) on delete cascade,
  show_id    text not null,
  city       text,
  starred_at timestamptz not null default now(),
  primary key (user_id, show_id)
);

create table if not exists public.saved_artists (
  user_id   uuid not null references auth.users (id) on delete cascade,
  artist_id text not null,                            -- Spotify artist id (or a normalised name)
  name      text,
  saved_at  timestamptz not null default now(),
  primary key (user_id, artist_id)
);

-- The For You signal log: one row per ticket click, star, play or opened bill.
-- Same fields the browser keeps in gigamp:signals, so the two merge without translation.
create table if not exists public.events (
  user_id     uuid not null references auth.users (id) on delete cascade,
  type        text not null check (type in ('ticket', 'star', 'play', 'expand')),
  artist_id   text not null,
  show_id     text not null default '',
  at          timestamptz not null,
  artist_name text,
  city        text,
  venue_id    text,
  venue_name  text,
  genres      text[] not null default '{}',
  tier        smallint not null default 0,
  bill        text[] not null default '{}',
  primary key (user_id, type, artist_id, show_id, at)
);
create index if not exists events_user_at on public.events (user_id, at desc);

-- A one-row table the daily GitHub Action reads so the free project is never idle for
-- seven days and paused. Holds nothing about anyone.
create table if not exists public.keepalive (id int primary key default 1, note text);
insert into public.keepalive (id, note) values (1, 'read daily by the GigAmp refresh') on conflict (id) do nothing;

alter table public.profiles      enable row level security;
alter table public.saved_shows   enable row level security;
alter table public.saved_artists enable row level security;
alter table public.events        enable row level security;
alter table public.keepalive     enable row level security;

-- Each person can see and change their own rows and nobody else's.
drop policy if exists "own profile" on public.profiles;
create policy "own profile" on public.profiles for all to authenticated
  using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

drop policy if exists "own saved shows" on public.saved_shows;
create policy "own saved shows" on public.saved_shows for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop policy if exists "own saved artists" on public.saved_artists;
create policy "own saved artists" on public.saved_artists for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop policy if exists "own events" on public.events;
create policy "own events" on public.events for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop policy if exists "anyone can read keepalive" on public.keepalive;
create policy "anyone can read keepalive" on public.keepalive for select to anon, authenticated using (true);

-- Newer Supabase projects do not expose tables to the API until they are granted.
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.profiles, public.saved_shows, public.saved_artists, public.events to authenticated;
grant select on public.keepalive to anon, authenticated;

-- "Delete my account": removes the auth user, and every table above cascades from it.
create or replace function public.delete_my_account()
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  delete from auth.users where id = auth.uid();
end $$;
revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
