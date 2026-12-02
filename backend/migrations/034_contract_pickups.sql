-- =============================================================================
-- Roost — 034 contract pickups and settlement
--
-- Run 033_contract_pnl.sql first.
--
-- 033 costs a contract flock on its terms, but only as a plan: the birds the
-- planner expects to sell, at the live weight it assumes. This records what
-- actually happened — the buyer collecting the birds, load by load, with the
-- count and the weight on the scale — and settles the contract on it.
--
-- A PICKUP is one load collected: the date, how many birds, and their live
-- weight (kept in lb; the screen takes lb or kg). A flock may go in several
-- loads. Birds collected leave the flock, the same way birds processed do.
--
-- v_contract_settlement then says, per contract flock, from the pickups and
-- what has been spent:
--   gross        live weight collected x the contract price (per lb / per kg
--                live, or per bird collected)
--   deductions   chicks the buyer supplied (birds placed x the charge) and the
--                feed deliveries logged against the flock, when the contract
--                takes them off the payout
--   payout       gross - deductions: what the buyer should hand over
--   own costs    what the farm spent itself: every expense logged against the
--                flock, plus its own feed deliveries when it supplied the feed
--   result       payout - own costs
-- alongside the plan from v_cycle_pnl, so the two can be compared, and the
-- invoice raised for the payout, if there is one.
-- =============================================================================


-- ---------- Dependencies ------------------------------------------------------
do $$
begin
  if not exists (select 1 from information_schema.columns
                 where table_name = 'v_cycle_pnl' and column_name = 'payout') then
    raise exception
      'Migration 033 has not been applied. Run 033_contract_pnl.sql before this file.';
  end if;
end $$;


-- ---------- Pickups ---------------------------------------------------------------
create table if not exists contract_pickups (
  id              bigint generated always as identity primary key,
  farm_id         bigint not null references farms(id) on delete cascade,
  cycle_id        bigint not null references cycles(id) on delete cascade,
  picked_up_on    date not null default current_date,
  birds           integer not null check (birds > 0),
  live_weight_lb  numeric(12,2) not null check (live_weight_lb > 0),
  notes           text,
  recorded_by     uuid default auth.uid(),
  created_at      timestamptz not null default now()
);

create index if not exists contract_pickups_cycle_idx on contract_pickups (cycle_id, picked_up_on);

alter table contract_pickups enable row level security;

drop policy if exists contract_pickups_read   on contract_pickups;
drop policy if exists contract_pickups_insert on contract_pickups;
drop policy if exists contract_pickups_update on contract_pickups;
drop policy if exists contract_pickups_delete on contract_pickups;

-- Loading birds onto the buyer's truck is the day's work, like a processing
-- run (016): members record it, viewers read.
create policy contract_pickups_read   on contract_pickups for select using (is_farm_member(farm_id));
create policy contract_pickups_insert on contract_pickups for insert with check (is_farm_editor(farm_id));
create policy contract_pickups_update on contract_pickups for update
  using (is_farm_editor(farm_id)) with check (is_farm_editor(farm_id));
create policy contract_pickups_delete on contract_pickups for delete using (is_farm_editor(farm_id));

-- Only a contract flock is collected live, and only into its own farm.
create or replace function public.contract_pickup_check() returns trigger
language plpgsql as $$
declare
  v_farm     bigint;
  v_contract bigint;
begin
  select farm_id, contract_id into v_farm, v_contract from cycles where id = new.cycle_id;
  if v_farm is null or v_farm <> new.farm_id then
    raise exception 'That flock is not on this farm';
  end if;
  if v_contract is null then
    raise exception 'Only a flock raised under contract is picked up live. Record your own birds on the Processing screen.';
  end if;
  return new;
end $$;

drop trigger if exists trg_contract_pickup_check on contract_pickups;
create trigger trg_contract_pickup_check
  before insert or update on contract_pickups
  for each row execute function contract_pickup_check();


-- ---------- Birds collected leave the flock -----------------------------------------
-- Same as 022, columns untouched: birds alive now also subtracts birds
-- picked up, on or before today, the way it already subtracts birds
-- processed.
create or replace view v_cycle_progress with (security_invoker = true) as
select
  c.id                as cycle_id,
  c.farm_id,
  c.label,
  c.placed_on,
  c.birds_placed,
  c.target_sale_age,
  (current_date - c.placed_on)                                 as age_days,
  greatest(c.target_sale_age - (current_date - c.placed_on), 0) as days_remaining,

  greatest(
    coalesce(l.birds_alive, c.birds_placed) - coalesce(p.birds_processed_total, 0)
      - coalesce(k.birds_picked, 0),
    0
  )                                                            as birds_alive,

  coalesce(l.cumulative_losses, 0)                             as losses,
  case when c.birds_placed > 0
       then coalesce(l.cumulative_losses, 0)::numeric / c.birds_placed
  end                                                          as mortality_to_date,

  coalesce(b.bags_opened, 0)                                   as bags_opened,
  coalesce(t.days_recorded, 0)                                 as days_recorded,
  coalesce(t.days_complete, 0)                                 as days_complete,
  c.closed_at,

  coalesce(p.birds_processed_total, 0)                         as birds_processed_total
from cycles c
left join lateral (
  select birds_alive, cumulative_losses
  from v_daily_flock f
  where f.cycle_id = c.id
  order by f.day_number desc, session_rank(f.session) desc
  limit 1
) l on true
left join lateral (
  select count(*) as bags_opened from feed_bag_openings o where o.cycle_id = c.id
) b on true
left join lateral (
  select count(*) as days_recorded,
         count(*) filter (where complete) as days_complete
  from v_daily_totals dt where dt.cycle_id = c.id
) t on true
left join lateral (
  -- Dated for the future: the run is saved, but has not happened yet as far
  -- as the flock is concerned, so it does not count against it yet.
  select sum(birds_processed) as birds_processed_total
  from processing_runs r
  where r.cycle_id = c.id and r.processed_on <= current_date
) p on true
left join lateral (
  select sum(birds) as birds_picked
  from contract_pickups cp
  where cp.cycle_id = c.id and cp.picked_up_on <= current_date
) k on true;


-- ---------- Settling a contract flock ---------------------------------------------------
create or replace view v_contract_settlement with (security_invoker = true) as
with base as (
  select
    c.id                                   as cycle_id,
    c.farm_id,
    c.label,
    c.house_id,
    c.birds_placed,
    c.closed_at,
    k.id                                   as contract_id,
    k.buyer_name,
    k.customer_id,
    k.price_basis,
    k.price,
    k.buyer_supplies_chicks,
    k.chick_charge,
    k.buyer_supplies_feed,
    k.inputs_deducted,
    coalesce(pk.loads, 0)                  as pickups,
    coalesce(pk.birds, 0)                  as birds_picked,
    coalesce(pk.lb, 0)                     as live_lb_picked,
    pk.first_on                            as first_pickup_on,
    pk.last_on                             as last_pickup_on,
    coalesce((select sum(fp.bags * fp.cost_per_bag) from feed_purchases fp
              where fp.cycle_id = c.id), 0)  as feed_bought,
    coalesce((select sum(cl.amount) from cost_lines cl
              where cl.cycle_id = c.id), 0)  as expenses_logged
  from cycles c
  join pen_contracts k on k.id = c.contract_id
  left join lateral (
    select count(*) as loads, sum(birds) as birds, sum(live_weight_lb) as lb,
           min(picked_up_on) as first_on, max(picked_up_on) as last_on
    from contract_pickups cp where cp.cycle_id = c.id
  ) pk on true
),
money as (
  select
    b.*,
    case b.price_basis
      when 'per_lb'   then b.live_lb_picked * b.price
      when 'per_kg'   then b.live_lb_picked * 0.45359237 * b.price
      when 'per_bird' then b.birds_picked * b.price
    end                                                        as gross,
    case when b.buyer_supplies_chicks and b.inputs_deducted
         then b.birds_placed * coalesce(b.chick_charge, 0) else 0 end as chick_deduction,
    case when b.buyer_supplies_feed and b.inputs_deducted
         then b.feed_bought else 0 end                         as feed_deduction,
    b.expenses_logged
      + case when b.buyer_supplies_feed then 0 else b.feed_bought end as own_costs
  from base b
)
select
  m.cycle_id, m.farm_id, m.label, m.house_id, m.birds_placed, m.closed_at,
  m.contract_id, m.buyer_name, m.customer_id, m.price_basis::text as price_basis, m.price,
  m.buyer_supplies_chicks, m.chick_charge, m.buyer_supplies_feed, m.inputs_deducted,
  m.pickups, m.birds_picked, m.live_lb_picked, m.first_pickup_on, m.last_pickup_on,
  case when m.birds_picked > 0 then m.live_lb_picked / m.birds_picked end as avg_lb_per_bird,
  m.gross,
  m.chick_deduction,
  m.feed_deduction,
  m.chick_deduction + m.feed_deduction                         as deductions,
  m.gross - m.chick_deduction - m.feed_deduction               as payout,
  m.own_costs,
  m.gross - m.chick_deduction - m.feed_deduction - m.own_costs as result,
  m.feed_bought,

  -- The plan, from 033, to set beside it.
  p.birds_sold                                                 as planned_birds,
  p.live_lb                                                    as planned_live_lb,
  p.revenue                                                    as planned_gross,
  p.deductions                                                 as planned_deductions,
  p.payout                                                     as planned_payout,
  p.total_cost - coalesce(p.deductions, 0)                     as planned_own_costs,
  p.operating_profit                                           as planned_result,

  -- The invoice for the payout, once raised (the newest one not voided).
  i.id                                                         as invoice_id,
  i.number                                                     as invoice_number,
  i.status::text                                               as invoice_status,
  i.total                                                      as invoice_total
from money m
left join v_cycle_pnl p on p.cycle_id = m.cycle_id
left join lateral (
  select vi.id, vi.number, vi.status, vi.total
  from v_invoices vi
  where vi.cycle_id = m.cycle_id and vi.status <> 'void'
  order by vi.id desc limit 1
) i on true;


-- =============================================================================
-- CHECK IT WORKED
--   select label, buyer_name, pickups, birds_picked, live_lb_picked, gross,
--          deductions, payout, own_costs, result, planned_payout
--   from v_contract_settlement;
--   -- one row per contract flock; all zeros until a pickup is recorded.
-- =============================================================================
