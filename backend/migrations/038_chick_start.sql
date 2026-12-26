-- =============================================================================
-- Roost — 038 the chick start
--
-- Run 037_weather_warning.sql first.
--
-- The Ross Broiler Management Handbook (2025) puts the first week first: "7-day
-- body weight should be a minimum of 4.5 times day-old chick weight", and
-- first-week mortality, crop fill and uniformity at day-old and day 7 tell
-- whether brooding went right. Roost could not check any of it: weighings
-- start on day 1 and nothing recorded the chicks as they arrived.
--
-- chick_starts holds what is known at placement, one row per flock:
--   * when they arrived, the hatchery, the parent flock's age (chicks from
--     parent flocks under 30 weeks want a start 1 C warmer — Ross);
--   * the day-old weight: how many were weighed, the average and the spread
--     (CV%) — Ross: individually weigh 3 boxes or 1% of the chicks;
--   * dead on arrival;
--   * crop fill — the share of chicks with full crops at 2, 8, 24 and 48
--     hours (Ross targets 75%, over 80%, over 95%, 100%);
--   * vent temperature (Ross: 39.4-40.5 C in the first days).
-- The checks themselves (the 4.5x rule, first-week mortality against 1%, the
-- change in CV from day-old to day 7) are worked out on the Weights screen
-- from this and the flock's own records.
-- =============================================================================


-- ---------- Dependencies ------------------------------------------------------
do $$
begin
  if to_regclass('public.weather_outlooks') is null then
    raise exception
      'Migration 037 has not been applied. Run 037_weather_warning.sql before this file.';
  end if;
end $$;


create table if not exists chick_starts (
  cycle_id               bigint primary key references cycles(id) on delete cascade,
  arrived_at             timestamptz,
  hatchery               text,
  parent_flock_weeks     smallint check (parent_flock_weeks between 20 and 80),
  chicks_weighed         integer check (chicks_weighed > 0),
  chick_weight_g         numeric(6,1) check (chick_weight_g between 20 and 80),
  chick_cv_pct           numeric(5,2) check (chick_cv_pct >= 0 and chick_cv_pct < 50),
  dead_on_arrival        integer not null default 0 check (dead_on_arrival >= 0),
  crop_fill_2h           numeric(4,1) check (crop_fill_2h between 0 and 100),
  crop_fill_8h           numeric(4,1) check (crop_fill_8h between 0 and 100),
  crop_fill_24h          numeric(4,1) check (crop_fill_24h between 0 and 100),
  crop_fill_48h          numeric(4,1) check (crop_fill_48h between 0 and 100),
  vent_temp_c            numeric(4,1) check (vent_temp_c between 30 and 45),
  notes                  text,
  recorded_by            uuid default auth.uid(),
  updated_at             timestamptz not null default now()
);

alter table chick_starts enable row level security;

drop policy if exists chick_starts_read   on chick_starts;
drop policy if exists chick_starts_insert on chick_starts;
drop policy if exists chick_starts_update on chick_starts;
drop policy if exists chick_starts_delete on chick_starts;

-- Placing chicks is the day's work, like the daily check (009): members
-- record it, viewers read.
create policy chick_starts_read   on chick_starts for select using (can_access_cycle(cycle_id));
create policy chick_starts_insert on chick_starts for insert with check (can_edit_cycle(cycle_id));
create policy chick_starts_update on chick_starts for update
  using (can_edit_cycle(cycle_id)) with check (can_edit_cycle(cycle_id));
create policy chick_starts_delete on chick_starts for delete using (can_edit_cycle(cycle_id));


-- =============================================================================
-- CHECK IT WORKED
--   select * from chick_starts;     -- empty until a placement is recorded
-- =============================================================================
