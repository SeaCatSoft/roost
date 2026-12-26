-- =============================================================================
-- Roost — 039 water, treatments and the catch
--
-- Run 038_chick_start.sql first.
--
-- Three things from the Ross Broiler Management Handbook (2025):
--
-- 1. WATER. "Water consumption should be monitored daily using a water
--    meter", and "changes in water intake can be an early indication of
--    health and performance issues". At 21 C birds drink 1.6-1.8 litres per
--    kg of feed, about 6.5% more for each degree warmer. The daily check
--    could only say OK / Low / Empty. Now a farm can record, on each check,
--    either its water meter reading or the litres used (farms.water_tracking,
--    off until the owner turns it on). v_water_daily turns either into litres
--    a day; the comparisons with feed are made on screen.
--
-- 2. TREATMENTS. Ross: keep records of medication and vaccines, and "follow
--    statutory withdrawal periods" — no bird may be sold for meat until a
--    drug's withdrawal period has passed. health_tasks (001) is the plan;
--    treatments is what was actually given: product, how, for how many days,
--    and the label's withdrawal days. Roost works out the date the birds are
--    clear, and warns when that falls after the sale day.
--
-- 3. THE CATCH. Ross: 23 hours of light for at least 3 days before catching;
--    feed off 8-12 hours before processing, water on until catching.
--    cycles.catch_at is when catching (or processing) starts, so the
--    countdown can give clock times. Set through set_catch_time, so a farm
--    member can set it without being able to change the rest of the flock.
-- =============================================================================


-- ---------- Dependencies ------------------------------------------------------
do $$
begin
  if to_regclass('public.chick_starts') is null then
    raise exception
      'Migration 038 has not been applied. Run 038_chick_start.sql before this file.';
  end if;
end $$;


-- ---------- 1. Water -----------------------------------------------------------
alter table farms
  add column if not exists water_tracking text not null default 'off';
alter table farms drop constraint if exists farms_water_tracking_check;
alter table farms add constraint farms_water_tracking_check
  check (water_tracking in ('off', 'meter', 'litres'));

alter table daily_checks
  add column if not exists water_meter  numeric(12,1) check (water_meter >= 0),
  add column if not exists water_litres numeric(9,1)  check (water_litres >= 0);

-- Litres a day for each flock. A meter reading counts the water since the
-- reading before it (the meter can be read twice a day early on); typed
-- litres count as they are. A day with readings both ways uses both.
-- days_covered: how many days the litres span, when a reading was missed —
-- litres_per_day spreads them evenly.
create or replace view v_water_daily with (security_invoker = true) as
with readings as (
  select
    d.cycle_id, d.day_number, d.session, d.water_meter,
    lag(d.water_meter) over w  as prev_meter,
    lag(d.day_number)  over w  as prev_day
  from daily_checks d
  where d.water_meter is not null
  window w as (partition by d.cycle_id order by d.day_number, session_rank(d.session))
),
metered as (
  select
    cycle_id, day_number,
    sum(greatest(water_meter - prev_meter, 0))       as litres,   -- a meter that went back counts 0
    greatest(day_number - min(prev_day), 1)          as days_covered,
    bool_or(water_meter < prev_meter)                as meter_went_back
  from readings
  where prev_meter is not null
  group by cycle_id, day_number
),
typed as (
  select cycle_id, day_number, sum(water_litres) as litres
  from daily_checks
  where water_litres is not null
  group by cycle_id, day_number
)
select
  coalesce(m.cycle_id, t.cycle_id)                   as cycle_id,
  c.farm_id,
  coalesce(m.day_number, t.day_number)               as day_number,
  coalesce(m.litres, 0) + coalesce(t.litres, 0)      as litres,
  coalesce(m.days_covered, 1)                        as days_covered,
  round((coalesce(m.litres, 0) / coalesce(m.days_covered, 1)
         + coalesce(t.litres, 0))::numeric, 1)       as litres_per_day,
  coalesce(m.meter_went_back, false)                 as meter_went_back
from metered m
full join typed t on t.cycle_id = m.cycle_id and t.day_number = m.day_number
join cycles c on c.id = coalesce(m.cycle_id, t.cycle_id);


-- ---------- 2. Treatments ------------------------------------------------------
create table if not exists treatments (
  id               bigint generated always as identity primary key,
  cycle_id         bigint not null references cycles(id) on delete cascade,
  kind             text not null default 'medication'
                     check (kind in ('vaccine', 'medication', 'vitamin', 'other')),
  product          text not null check (length(trim(product)) > 0),
  reason           text,
  route            text check (route in ('water', 'feed', 'injection', 'spray', 'eye_drop', 'other')),
  started_on       date not null,
  days_given       smallint not null default 1 check (days_given between 1 and 60),
  dose             text,
  withdrawal_days  smallint not null default 0 check (withdrawal_days between 0 and 365),
  notes            text,
  recorded_by      uuid default auth.uid(),
  created_at       timestamptz not null default now()
);
create index if not exists treatments_cycle_idx on treatments (cycle_id, started_on);

alter table treatments enable row level security;
drop policy if exists treatments_read   on treatments;
drop policy if exists treatments_insert on treatments;
drop policy if exists treatments_update on treatments;
drop policy if exists treatments_delete on treatments;
-- Like the daily check (009): members record, viewers read.
create policy treatments_read   on treatments for select using (can_access_cycle(cycle_id));
create policy treatments_insert on treatments for insert with check (can_edit_cycle(cycle_id));
create policy treatments_update on treatments for update
  using (can_edit_cycle(cycle_id)) with check (can_edit_cycle(cycle_id));
create policy treatments_delete on treatments for delete using (can_edit_cycle(cycle_id));

-- The last day given and the first day the birds are clear of it: the day
-- after the withdrawal period ends, counted from the last day given. Erring a
-- day late is the safe side; the label always wins.
create or replace view v_treatments with (security_invoker = true) as
select
  t.*,
  c.farm_id,
  (t.started_on + (t.days_given - 1))                          as last_given_on,
  (t.started_on + (t.days_given - 1) + t.withdrawal_days + 1)  as clear_on,
  (c.placed_on + (c.target_sale_age - 1))                      as sale_on,
  (t.started_on + (t.days_given - 1) + t.withdrawal_days + 1)
    > (c.placed_on + (c.target_sale_age - 1))                  as clashes_with_sale
from treatments t
join cycles c on c.id = t.cycle_id;


-- ---------- 3. The catch -------------------------------------------------------
alter table cycles add column if not exists catch_at timestamptz;

create or replace function public.set_catch_time(p_cycle_id bigint, p_at timestamptz)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if not can_edit_cycle(p_cycle_id) then
    raise exception 'Only the farm''s owners and members can set the catch time.';
  end if;
  update cycles set catch_at = p_at where id = p_cycle_id;
end $$;

revoke all on function public.set_catch_time(bigint, timestamptz) from public;
grant execute on function public.set_catch_time(bigint, timestamptz) to authenticated;


-- =============================================================================
-- CHECK IT WORKED
--   select water_tracking from farms;          -- 'off' until turned on
--   select * from v_water_daily limit 5;       -- empty until water is recorded
--   select * from v_treatments;                -- empty until a treatment is logged
--   select id, catch_at from cycles where closed_at is null;
-- =============================================================================
