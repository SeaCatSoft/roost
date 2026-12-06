-- =============================================================================
-- Roost — 037 extreme weather warning
--
-- Run 036_heating.sql first.
--
-- Each morning a job (backend/alerts/weather_alerts.py, run by
-- .github/workflows/weather-alerts.yml) reads the next 24 hours of forecast
-- for the farm's location from MET Norway, works out what the air inside a
-- coop with no cooling is likely to reach, sets that against the ideal for
-- the age of the birds in each pen, and emails the owners when it looks too
-- hot or too cold.
--
-- This migration holds what the job needs from the farm, and what it found:
--   * on farms: the on/off switch, the location, its time zone, and an
--     owner's correction for how much warmer this coop runs than the model
--     assumes;
--   * weather_outlooks: one row per farm per day — the hourly forecast and
--     the result for each pen — so the app can show the day's outlook and the
--     job never emails the same day twice.
-- =============================================================================


-- ---------- Dependencies ------------------------------------------------------
do $$
begin
  if not exists (select 1 from information_schema.columns
                 where table_name = 'farms' and column_name = 'heating_bottle_price') then
    raise exception
      'Migration 036 has not been applied. Run 036_heating.sql before this file.';
  end if;
end $$;


-- ---------- The farm's settings -----------------------------------------------------
-- Off until an owner turns it on and sets the location. Owner-set through
-- the existing farms_write policy (009).
alter table farms
  add column if not exists weather_alerts     boolean not null default false,
  add column if not exists weather_lat        numeric(8,5) check (weather_lat between -90 and 90),
  add column if not exists weather_lon        numeric(8,5) check (weather_lon between -180 and 180),
  add column if not exists weather_place      text,
  add column if not exists weather_tz         text,
  -- Degrees to add to (or take from) the model's coop temperature, for a
  -- coop known to run warmer or cooler than it assumes.
  add column if not exists coop_offset_adjust numeric(3,1) not null default 0
    check (coop_offset_adjust between -5 and 5),
  -- Email at a warning, or only at danger. In a hot climate grown birds in a
  -- coop with no cooling reach "warning" on many afternoons; an owner who
  -- finds that too often can keep the emails for the worst days.
  add column if not exists weather_email_level text not null default 'warning'
    check (weather_email_level in ('warning', 'danger'));


-- ---------- What the job found ---------------------------------------------------------
-- Written only by the job, with the service role. No write policy: from the
-- browser it is read-only.
create table if not exists weather_outlooks (
  id           bigint generated always as identity primary key,
  farm_id      bigint not null references farms(id) on delete cascade,
  for_date     date not null,                 -- the farm's local date
  issued_at    timestamptz not null default now(),
  place        text,
  -- [{ t, out, rh, cloud, coop, feels }] for the next 24 hours, local time
  hours        jsonb not null default '[]'::jsonb,
  -- [{ house_id, pen, cycle, day, ideal, hot_at, cold_at, max_feels, max_at,
  --    min_coop, min_at, level, kind, hours }]
  pens         jsonb not null default '[]'::jsonb,
  worst        text not null default 'ok'
                 check (worst in ('ok', 'watch', 'warning', 'danger')),
  emailed_at   timestamptz,
  recipients   integer,
  unique (farm_id, for_date)
);

alter table weather_outlooks enable row level security;
drop policy if exists weather_outlooks_read on weather_outlooks;
create policy weather_outlooks_read on weather_outlooks
  for select using (is_farm_member(farm_id));


-- =============================================================================
-- CHECK IT WORKED
--   select weather_alerts, weather_lat, weather_lon, coop_offset_adjust from farms;
--   -- false, null, null, 0 until an owner turns it on
--   select * from weather_outlooks;   -- empty until the first morning's run
-- =============================================================================
