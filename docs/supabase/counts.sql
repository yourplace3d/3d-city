-- How much Your Place and Your Place · Data are used, counted per day: a day, an app, an event, sometimes
-- one word of detail, and a number. Nothing about the visitor: no ID, no internet address, no place, no
-- time of day, nothing kept in the browser. Written only through count_app(), which knows the events the
-- apps send, drops anything else, and stops counting for the rest of a minute once an app has sent 600
-- counts in it (from everyone together: nobody is told apart, so nobody is limited on their own).
--
-- The same file is on both branches of yourplace3d/3d-city: `main` (Your Place) and `v2` (Your Place · Data).
-- It lives in its own Supabase project, "yourplace-counts" (qutcoxmxujtnicbmdqqv, Frankfurt), apart from
-- 3DA's, so the games' database is never touched by it. Applied there on 6 December 2026 as the migration
-- "app_counts" (without the begin/commit below, as a migration runs in a transaction of its own).
-- To set it up again (a new project): Supabase dashboard → SQL Editor → New query → paste this file → Run.
-- Running it again is safe: it creates what is missing and replaces the function. Until it is applied,
-- the apps' calls get an error, which they ignore.
-- The dashboard's security advisor flags count_app() as a SECURITY DEFINER function anyone may call, and
-- the two tables as having no policies. Both are meant: calling count_app() is the only way in.
--
-- Events:
--   app 'yourplace' (Your Place, yourplace3d.github.io/3d-city):
--     open     the app opened, counted once a page load when it is first touched, clicked, scrolled or
--              typed in (link checkers and search engines that run the page touch nothing)
--     model    a model finished building: a place opened, or opened again at another size; detail '4km' when
--              it was 4 km across or more (the largest area), else empty: sum both for all models
--     poster   a poster saved; detail 'view' (the 3D view) or 'map' (the street map)
--     print    a 3D print file saved, one square, tiles or a whole map; detail 'stl' or '3mf' (colour)
--   app 'data' (Your Place · Data, yourplace3d.github.io/3dcitydata):
--     open     as above
--     layer    a data layer shown on a place, once a page load for each layer; detail its name:
--              steep, traffic, transit, homes, income, people, noise, air or flights ('other' for a layer added later and not yet here)
--   both:
--     limited  a minute in which the app sent more than 600 counts; the rest of that minute was not counted
-- An open is a page load, not a person: someone who reloads or comes back tomorrow is counted again.
--
-- Read it with:
--   select day, app, event, detail, n from public.app_counts order by day desc, app, event, detail;
-- the last seven days, per app and event:
--   select app, event, detail, sum(n) as n from public.app_counts
--   where day >= (now() at time zone 'utc')::date - 6 group by 1, 2, 3 order by 1, 2, 3;
-- per week:
--   select date_trunc('week', day)::date as week, app, event, sum(n) as n from public.app_counts
--   group by 1, 2, 3 order by 1 desc, 2, 3;

begin;

create table if not exists public.app_counts (
  day date not null default ((now() at time zone 'utc'))::date,
  app text not null,
  event text not null,
  detail text not null default '',
  n bigint not null default 0,
  constraint app_counts_pkey primary key (day, app, event, detail)
);
comment on table public.app_counts is
  'Per day (UTC), how much Your Place (app yourplace: open, model ''/4km, poster view/map, print stl/3mf) and Your Place · Data (app data: open, layer steep/traffic/transit/homes/income/people/noise/air/flights/other) are used; limited: a minute over the rate limit. Counts only, nothing about the visitor. Written through count_app(); see docs/supabase/counts.sql in yourplace3d/3d-city.';

-- the rate limit's tally: calls per app and minute, kept for an hour
create table if not exists public.app_count_minutes (
  app text not null,
  minute timestamptz not null,
  n integer not null default 0,
  constraint app_count_minutes_pkey primary key (app, minute)
);
comment on table public.app_count_minutes is
  'Calls to count_app() per app and minute, for its rate limit of 600 a minute. Rows older than an hour are deleted.';

alter table public.app_counts enable row level security;
alter table public.app_count_minutes enable row level security;
-- no policies and no grants: browsers cannot read or write the tables, only call count_app()
revoke all on table public.app_counts, public.app_count_minutes from anon, authenticated;

create or replace function public.count_app(app text, event text, detail text default '')
returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  a text := count_app.app;
  e text := count_app.event;
  d text := coalesce(count_app.detail, '');
  today date := (now() at time zone 'utc')::date;
  this_minute timestamptz := date_trunc('minute', now());
  calls integer;
begin
  -- only the apps and events the apps send; anything else is dropped
  if a = 'yourplace' then
    if e is null or e not in ('open', 'model', 'poster', 'print') then return; end if;
    if e = 'poster' and d not in ('view', 'map') then d := 'other'; end if;
    if e = 'print' and d not in ('stl', '3mf') then d := 'other'; end if;
    if e = 'model' and d <> '4km' then d := ''; end if;
    if e = 'open' then d := ''; end if;
  elsif a = 'data' then
    if e is null or e not in ('open', 'layer') then return; end if;
    if e = 'layer' and d not in ('steep', 'traffic', 'transit', 'homes', 'income', 'people', 'noise', 'air', 'flights') then d := 'other'; end if;
    if e = 'open' then d := ''; end if;
  else
    return;
  end if;

  -- the rate limit: 600 counts a minute for each app, from everyone together
  insert into public.app_count_minutes as m (app, minute, n) values (a, this_minute, 1)
  on conflict on constraint app_count_minutes_pkey do update set n = m.n + 1
  returning m.n into calls;
  -- the first call of a minute forgets the minutes more than an hour old
  if calls = 1 then
    delete from public.app_count_minutes x where x.minute < this_minute - interval '1 hour';
  end if;
  if calls > 600 then
    -- the first call over the limit is counted as 'limited', the rest of the minute not at all
    if calls > 601 then return; end if;
    e := 'limited';
    d := '';
  end if;

  -- the constraint by name: "app", "event" and "detail" are both this function's arguments and columns
  insert into public.app_counts as c (day, app, event, detail, n) values (today, a, e, d, 1)
  on conflict on constraint app_counts_pkey do update set n = c.n + 1;
end $$;

revoke all on function public.count_app(text, text, text) from public, anon, authenticated;
grant execute on function public.count_app(text, text, text) to anon;

commit;
