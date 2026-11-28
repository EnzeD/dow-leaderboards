begin;

-- Relic's public "Custom" leaderboard (id 0) is never ranked and its per-player
-- value goes stale. The rating players actually see after a custom game is the
-- oldrating/newrating carried on each match history row, which the crawler
-- already stores. This migration builds an unofficial custom ladder from it.

-- Relic also reports the player's running custom record (wins/losses) on every
-- match history row. Store it so the ladder can show an exact record instead
-- of only the games we happened to crawl.
alter table public.match_participants
  add column if not exists wins integer,
  add column if not exists losses integer;

create table if not exists public.custom_ladder (
  profile_id bigint primary key,
  rank integer,                       -- null when the player does not qualify
  rating integer not null,
  peak_rating integer not null,
  games_tracked integer not null,
  wins integer not null,
  losses integer not null,
  record_exact boolean not null,      -- true when wins/losses come from Relic
  main_race_id smallint,
  last_match_at timestamptz not null,
  previous_rank integer,              -- rank on the latest earlier day, if any
  refreshed_at timestamptz not null
);

create index if not exists custom_ladder_rank_idx
  on public.custom_ladder (rank) where rank is not null;

create table if not exists public.custom_ladder_history (
  captured_on date not null,
  profile_id bigint not null,
  rank integer not null,
  rating integer not null,
  constraint custom_ladder_history_pkey primary key (captured_on, profile_id)
);

alter table public.custom_ladder enable row level security;
drop policy if exists custom_ladder_read on public.custom_ladder;
create policy custom_ladder_read on public.custom_ladder
  for select using (true);

alter table public.custom_ladder_history enable row level security;
drop policy if exists custom_ladder_history_read on public.custom_ladder_history;
create policy custom_ladder_history_read on public.custom_ladder_history
  for select using (true);

create or replace function public.refresh_custom_ladder(
  min_games integer default 20,
  active_days integer default 90
)
returns integer
language plpgsql
security definer
set search_path = public
set statement_timeout = 0
as $$
declare
  now_ts constant timestamptz := clock_timestamp();
  today constant date := (now_ts at time zone 'UTC')::date;
  ranked_count integer;
begin
  drop table if exists pg_temp._custom_ladder;
  create temp table _custom_ladder on commit drop as
  with games as (
    select
      mp.profile_id,
      mp.match_id,
      m.started_at,
      mp.new_rating,
      mp.outcome,
      mp.race_id,
      mp.wins,
      mp.losses
    from public.match_participants mp
    join public.matches m on m.match_id = mp.match_id
    where m.match_type_id = 0
      and m.started_at is not null
      and mp.is_computer is not true
      and mp.new_rating > 0
  ),
  per_player as (
    select
      profile_id,
      (array_agg(new_rating order by started_at desc, match_id desc))[1] as rating,
      max(new_rating) as peak_rating,
      count(*)::integer as games_tracked,
      count(*) filter (where outcome = 'win')::integer as tracked_wins,
      count(*) filter (where outcome = 'loss')::integer as tracked_losses,
      (array_agg(wins order by started_at desc, match_id desc))[1] as latest_wins,
      (array_agg(losses order by started_at desc, match_id desc))[1] as latest_losses,
      mode() within group (order by race_id) as main_race_id,
      max(started_at) as last_match_at
    from games
    group by profile_id
  ),
  ranked as (
    select
      p.*,
      case
        when p.games_tracked >= min_games
          and p.last_match_at >= now_ts - make_interval(days => active_days)
        then row_number() over (
          partition by (p.games_tracked >= min_games
            and p.last_match_at >= now_ts - make_interval(days => active_days))
          order by p.rating desc, p.peak_rating desc, p.last_match_at desc, p.profile_id
        )
      end as rank
    from per_player p
  ),
  previous as (
    select h.profile_id, h.rank
    from public.custom_ladder_history h
    where h.captured_on = (
      select max(captured_on) from public.custom_ladder_history where captured_on < today
    )
  )
  select
    r.profile_id,
    r.rank::integer as rank,
    r.rating,
    r.peak_rating,
    r.games_tracked,
    case when r.latest_wins is not null and r.latest_losses is not null
      then r.latest_wins else r.tracked_wins end as wins,
    case when r.latest_wins is not null and r.latest_losses is not null
      then r.latest_losses else r.tracked_losses end as losses,
    (r.latest_wins is not null and r.latest_losses is not null) as record_exact,
    r.main_race_id,
    r.last_match_at,
    prev.rank as previous_rank
  from ranked r
  left join previous prev on prev.profile_id = r.profile_id;

  delete from public.custom_ladder;
  insert into public.custom_ladder (
    profile_id, rank, rating, peak_rating, games_tracked, wins, losses,
    record_exact, main_race_id, last_match_at, previous_rank, refreshed_at
  )
  select
    profile_id, rank, rating, peak_rating, games_tracked, wins, losses,
    record_exact, main_race_id, last_match_at, previous_rank, now_ts
  from _custom_ladder;

  -- Keep one snapshot per UTC day; later runs on the same day overwrite it.
  delete from public.custom_ladder_history where captured_on = today;
  insert into public.custom_ladder_history (captured_on, profile_id, rank, rating)
  select today, profile_id, rank, rating
  from _custom_ladder
  where rank is not null;

  delete from public.custom_ladder_history where captured_on < today - 400;

  select count(*) into ranked_count from _custom_ladder where rank is not null;
  return ranked_count;
end;
$$;

comment on function public.refresh_custom_ladder is
  'Rebuilds the unofficial custom-game ladder from crawled custom match history.';

revoke all on function public.refresh_custom_ladder(integer, integer) from public;
revoke all on function public.refresh_custom_ladder(integer, integer) from anon, authenticated;
grant execute on function public.refresh_custom_ladder(integer, integer) to service_role;

-- The daily crawl lands around 08:00-09:30 UTC; an hourly refresh keeps the
-- ladder current whenever new custom games arrive. The job is pure SQL.
select cron.schedule(
  'refresh-custom-ladder',
  '20 * * * *',
  'select public.refresh_custom_ladder();'
);

select public.refresh_custom_ladder();

commit;
