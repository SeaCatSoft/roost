-- =============================================================================
-- Roost — 035 the bedding store
--
-- Run 034_contract_pickups.sql first.
--
-- Bedding was a flat $150 a cycle in the planner and, since 029, an expense
-- typed in by hand. Now it is handled like feed:
--
--   * BOUGHT into a store — by the case (4 bags, $173.28) or by the bag
--     ($43.32). bedding_purchases keeps the bags and the price per bag.
--   * COUNTED now and then, so the store's figure stays true.
--   * LAID on the daily check — a switch, like opening a feed bag: how many
--     bags went down, and whether it was a fresh bed or a top-up. Each bag
--     comes out of the store, and costs the flock what it was bought at.
--
-- Bags in the store = last count + bought since - laid since. Before any
-- count it starts from nothing, which is true: the store starts now.
--
-- The flock's bedding cost — in the plan, the profit and the settlement — is
-- what was laid at its price. The PLAN is in bags too: bedding bags a cycle x
-- price a bag, on Assumptions, replacing the flat figure. A cycle that has
-- not been given bags keeps its flat figure until it is.
--
-- The store is the farm's, not a pen's: bedding is bought for the farm and
-- carried to whichever pen needs it.
-- =============================================================================


-- ---------- Dependencies ------------------------------------------------------
do $$
begin
  if to_regclass('public.v_contract_settlement') is null then
    raise exception
      'Migration 034 has not been applied. Run 034_contract_pickups.sql before this file.';
  end if;
end $$;


-- ---------- The farm's settings ---------------------------------------------------
-- bedding_bag_price (029, 43.32) stays the price a bag before anything is
-- bought. A case is bedding_bags_per_case bags. track_bedding shows the
-- bedding switch on the daily check; an owner can turn it off.
alter table farms
  add column if not exists bedding_bags_per_case smallint not null default 4
    check (bedding_bags_per_case between 1 and 100),
  add column if not exists track_bedding boolean not null default true;


-- ---------- Buying ------------------------------------------------------------------
create table if not exists bedding_purchases (
  id            bigint generated always as identity primary key,
  farm_id       bigint not null references farms(id) on delete cascade,
  purchased_on  date not null default current_date,
  bags          numeric(8,1) not null check (bags > 0),
  cost_per_bag  numeric(10,2) not null check (cost_per_bag >= 0),
  supplier      text,
  notes         text,
  recorded_by   uuid default auth.uid(),
  created_at    timestamptz not null default now()
);
create index if not exists bedding_purchases_farm_idx on bedding_purchases (farm_id, purchased_on);


-- ---------- Counting --------------------------------------------------------------------
create table if not exists bedding_counts (
  id          bigint generated always as identity primary key,
  farm_id     bigint not null references farms(id) on delete cascade,
  counted_on  date not null,
  bags        numeric(8,1) not null check (bags >= 0),
  counted_by  uuid default auth.uid(),
  created_at  timestamptz not null default now(),
  unique (farm_id, counted_on)
);


-- ---------- Laying it down ---------------------------------------------------------------
create table if not exists bedding_uses (
  id           bigint generated always as identity primary key,
  farm_id      bigint not null references farms(id) on delete cascade,
  cycle_id     bigint not null references cycles(id) on delete cascade,
  used_on      date not null default current_date,
  bags         numeric(6,1) not null check (bags > 0),
  kind         text not null default 'top_up' check (kind in ('new', 'top_up')),
  notes        text,
  recorded_by  uuid default auth.uid(),
  created_at   timestamptz not null default now()
);
create index if not exists bedding_uses_cycle_idx on bedding_uses (cycle_id, used_on);
create index if not exists bedding_uses_farm_idx on bedding_uses (farm_id, used_on);

-- The farm comes from the flock, so the daily check need only say which flock.
create or replace function public.bedding_use_farm() returns trigger
language plpgsql as $$
declare v_farm bigint;
begin
  select farm_id into v_farm from cycles where id = new.cycle_id;
  if v_farm is null then
    raise exception 'That flock does not exist, or you do not have access to it';
  end if;
  if new.farm_id is null then
    new.farm_id := v_farm;
  elsif new.farm_id <> v_farm then
    raise exception 'That flock is not on this farm';
  end if;
  return new;
end $$;

drop trigger if exists trg_bedding_use_farm on bedding_uses;
create trigger trg_bedding_use_farm
  before insert or update on bedding_uses
  for each row execute function bedding_use_farm();


-- ---------- Who may ------------------------------------------------------------------------
-- The store is daily work, like the feed store (026): members buy, count and
-- lay; viewers read.
do $$
declare t text;
begin
  foreach t in array array['bedding_purchases', 'bedding_counts', 'bedding_uses'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists %I on %I', t || '_read', t);
    execute format('drop policy if exists %I on %I', t || '_insert', t);
    execute format('drop policy if exists %I on %I', t || '_update', t);
    execute format('drop policy if exists %I on %I', t || '_delete', t);
    execute format('create policy %I on %I for select using (is_farm_member(farm_id))', t || '_read', t);
    execute format('create policy %I on %I for insert with check (is_farm_editor(farm_id))', t || '_insert', t);
    execute format('create policy %I on %I for update using (is_farm_editor(farm_id)) with check (is_farm_editor(farm_id))', t || '_update', t);
    execute format('create policy %I on %I for delete using (is_farm_editor(farm_id))', t || '_delete', t);
  end loop;
end $$;


-- ---------- What each bag laid cost -----------------------------------------------------------
-- The price of the last purchase on or before the day it was laid; before
-- any purchase, the first one's; with none at all, the farm's set price.
create or replace view v_bedding_use_costs with (security_invoker = true) as
select
  u.id,
  u.farm_id,
  u.cycle_id,
  u.used_on,
  u.bags,
  u.kind,
  u.notes,
  u.created_at,
  p.cost_per_bag,
  u.bags * p.cost_per_bag  as cost
from bedding_uses u
join farms f on f.id = u.farm_id
cross join lateral (
  select coalesce(
    (select bp.cost_per_bag from bedding_purchases bp
     where bp.farm_id = u.farm_id and bp.purchased_on <= u.used_on
     order by bp.purchased_on desc, bp.id desc limit 1),
    (select bp.cost_per_bag from bedding_purchases bp
     where bp.farm_id = u.farm_id
     order by bp.purchased_on, bp.id limit 1),
    f.bedding_bag_price) as cost_per_bag
) p;


-- ---------- What is in the store ---------------------------------------------------------------
-- One row per farm. A count is the store at the END of its day, as with feed.
create or replace view v_bedding_stock with (security_invoker = true) as
select
  f.id                                                       as farm_id,
  lc.counted_on,
  lc.bags                                                    as counted_bags,
  coalesce(pu.bags, 0)                                       as bought_since,
  coalesce(us.bags, 0)                                       as used_since,
  coalesce(lc.bags, 0) + coalesce(pu.bags, 0) - coalesce(us.bags, 0) as on_hand,
  lp.purchased_on                                            as last_bought_on,
  coalesce(lp.cost_per_bag, f.bedding_bag_price)             as cost_per_bag,
  f.bedding_bags_per_case                                    as bags_per_case,
  coalesce(lp.cost_per_bag, f.bedding_bag_price) * f.bedding_bags_per_case as cost_per_case,
  coalesce(r.bags, 0)                                        as used_28d
from farms f
left join lateral (
  select counted_on, bags from bedding_counts c
  where c.farm_id = f.id order by counted_on desc, id desc limit 1
) lc on true
left join lateral (
  select sum(bags) as bags from bedding_purchases p
  where p.farm_id = f.id and (lc.counted_on is null or p.purchased_on > lc.counted_on)
) pu on true
left join lateral (
  select sum(bags) as bags from bedding_uses u
  where u.farm_id = f.id and (lc.counted_on is null or u.used_on > lc.counted_on)
) us on true
left join lateral (
  select purchased_on, cost_per_bag from bedding_purchases p
  where p.farm_id = f.id order by purchased_on desc, id desc limit 1
) lp on true
left join lateral (
  select sum(bags) as bags from bedding_uses u
  where u.farm_id = f.id and u.used_on > current_date - 28 and u.used_on <= current_date
) r on true;


-- ---------- The plan, in bags --------------------------------------------------------------------
alter table cycle_assumptions
  add column if not exists bedding_bags     numeric(6,1)  check (bedding_bags >= 0),
  add column if not exists bedding_bag_cost numeric(10,2) check (bedding_bag_cost >= 0);


-- ---------- The cost stack: bedding as bags x price (033 otherwise) ------------------------------
create or replace view v_cycle_costs with (security_invoker = true) as
with fd as (
  select
    y.cycle_id,
    case when c.feed_mode = 'as_purchased'
         then coalesce((select sum(fp.bags * fp.cost_per_bag) from feed_purchases fp
                        where fp.cycle_id = y.cycle_id), 0)
         else ft.total_feed_cost
    end as feed
  from v_cycle_yield y
  join cycles c on c.id = y.cycle_id
  left join v_cycle_feed_totals ft on ft.cycle_id = y.cycle_id
),
base as (
  select
    y.cycle_id,
    y.farm_id,
    case
      when k.id is null or not k.buyer_supplies_chicks then c.birds_placed * a.chick_cost
      when k.inputs_deducted then c.birds_placed * coalesce(k.chick_charge, 0)
      else 0
    end                                                         as chicks,
    case when k.buyer_supplies_feed and not k.inputs_deducted then 0
         else fd.feed end                                       as feed,
    case when k.id is null then y.birds_sold * a.processing_fee     else 0 end as processing,
    case when k.id is null then y.whole_birds * a.whole_packaging   else 0 end as whole_packaging,
    case when k.id is null then y.cutup_birds * a.cutup_labour      else 0 end as cutup_labour,
    case when k.id is null then y.cutup_lb * a.cutup_packaging_lb   else 0 end as cutup_packaging,
    case when k.id is null then y.birds_sold * a.chilling_fee       else 0 end as chilling,
    case when k.id is null then y.birds_sold * a.transport_fee      else 0 end as transport,
    -- 035: planned in bags x price per bag; the old flat figure until set.
    coalesce(a.bedding_bags * a.bedding_bag_cost, a.bedding_cost)::numeric(10,2) as bedding,
    a.utilities_cost                                            as utilities,
    a.labour_cost                                               as labour,
    a.medication_cost                                           as medication,
    a.misc_cost                                                 as misc
  from v_cycle_yield y
  join cycles c                  on c.id = y.cycle_id
  join cycle_assumptions a       on a.cycle_id = y.cycle_id
  join fd                        on fd.cycle_id = y.cycle_id
  left join pen_contracts k      on k.id = c.contract_id
)
select
  cycle_id, farm_id, chicks, feed, processing, whole_packaging, cutup_labour,
  cutup_packaging, chilling, transport, bedding, utilities, labour, medication, misc,
  chicks + coalesce(feed, 0) + processing + whole_packaging + cutup_labour
    + cutup_packaging + chilling + transport
    + bedding + utilities + labour + medication + misc       as total_cost
from base;


-- ---------- Planned against actual: bedding as laid (033 otherwise) ----------------------------
create or replace view v_cycle_cost_compare with (security_invoker = true) as
select
  co.cycle_id,
  co.farm_id,
  x.category,
  x.sort_order,
  case when x.category = 'feed' and c.feed_mode = 'as_purchased'
            and not coalesce(k.buyer_supplies_feed and not k.inputs_deducted, false) then null
       else coalesce(x.planned, 0)
  end                    as planned,
  coalesce(
    case
      when x.category = 'chicks' and k.buyer_supplies_chicks then co.chicks
      when x.category = 'feed' and k.buyer_supplies_feed and not k.inputs_deducted then 0
      when x.category = 'feed'
        then (select sum(fp.bags * fp.cost_per_bag) from feed_purchases fp
              where fp.cycle_id = co.cycle_id)
      -- 035: bedding is what was laid (daily check) at what it cost, plus
      -- any bedding logged as an expense before the store existed.
      when x.category = 'bedding'
        then coalesce((select sum(bu.cost) from v_bedding_use_costs bu
                       where bu.cycle_id = co.cycle_id), 0)
           + coalesce((select sum(cl.amount) from cost_lines cl
                       where cl.cycle_id = co.cycle_id and cl.category = 'bedding'), 0)
      else (select sum(cl.amount) from cost_lines cl
            where cl.cycle_id = co.cycle_id and cl.category = x.category)
    end, 0)              as actual
from v_cycle_costs co
join cycles c             on c.id = co.cycle_id
left join pen_contracts k on k.id = c.contract_id
cross join lateral (values
  ('chicks',     1, co.chicks),
  ('feed',       2, co.feed),
  ('bedding',    3, co.bedding),
  ('medication', 4, co.medication),
  ('utilities',  5, co.utilities),
  ('labour',     6, co.labour),
  ('processing', 7, co.processing + co.whole_packaging + co.cutup_labour
                    + co.cutup_packaging + co.chilling + co.transport),
  ('misc',       8, co.misc)
) as x(category, sort_order, planned);


-- ---------- Starting a cycle: carries the bedding plan over too ---------------------------------
-- Same as 033 (same signature), with the two bedding columns copied.
create or replace function public.start_new_cycle(
  p_farm_id      bigint,
  p_label        text,
  p_birds_placed integer,
  p_placed_on    date default current_date,
  p_breed        text default null,
  p_target_age   integer default 42,
  p_house_id     bigint default null,
  p_carry_over   boolean default true
)
returns bigint
language plpgsql
as $$
declare
  v_new_id   bigint;
  v_prev_id  bigint;
  v_house    bigint;
  v_contract boolean;
begin
  if p_birds_placed is null or p_birds_placed <= 0 then
    raise exception 'Birds placed must be a positive number';
  end if;

  -- The house is not an assumption — it is where the birds physically are, so
  -- it is found regardless of the choice below.
  v_house := coalesce(
    p_house_id,
    (select house_id from cycles
      where farm_id = p_farm_id order by placed_on desc, id desc limit 1),
    (select id from houses where farm_id = p_farm_id order by id limit 1)
  );
  v_contract := exists (select 1 from pen_contracts
                        where house_id = v_house and ended_on is null);

  -- The template: the same kind of flock, same pen first, newest first.
  -- Starting from scratch simply declines to look at it.
  if coalesce(p_carry_over, true) then
    select id into v_prev_id
    from cycles
    where farm_id = p_farm_id
    order by ((contract_id is not null) = v_contract and house_id = v_house) desc,
             ((contract_id is not null) = v_contract) desc,
             placed_on desc, id desc
    limit 1;
  end if;

  insert into cycles (farm_id, house_id, label, breed, placed_on, birds_placed, target_sale_age)
  values (
    p_farm_id,
    v_house,
    p_label,
    coalesce(p_breed, (select breed from cycles where id = v_prev_id)),
    p_placed_on,
    p_birds_placed,
    coalesce(p_target_age, 42)
  )
  returning id into v_new_id;

  -- Assumptions: carry forward, or fall back to the column defaults.
  if v_prev_id is not null then
    insert into cycle_assumptions (
      cycle_id, mortality_rate, live_weight_lb, dressing_yield, shrink_loss,
      whole_bird_share, cutup_trim_loss, bag_size_kg,
      chick_cost, processing_fee, whole_packaging, cutup_labour,
      cutup_packaging_lb, chilling_fee, transport_fee,
      bedding_cost, utilities_cost, labour_cost, medication_cost, misc_cost,
      starter_bag_cost, grower_bag_cost, finisher_bag_cost,
      bedding_bags, bedding_bag_cost)
    select v_new_id, mortality_rate, live_weight_lb, dressing_yield, shrink_loss,
           whole_bird_share, cutup_trim_loss, bag_size_kg,
           chick_cost, processing_fee, whole_packaging, cutup_labour,
           cutup_packaging_lb, chilling_fee, transport_fee,
           bedding_cost, utilities_cost, labour_cost, medication_cost, misc_cost,
           starter_bag_cost, grower_bag_cost, finisher_bag_cost,
           bedding_bags, bedding_bag_cost
    from cycle_assumptions where cycle_id = v_prev_id;
  else
    insert into cycle_assumptions (cycle_id) values (v_new_id);
  end if;

  -- Feed intake curve.
  if exists (select 1 from feed_intake_curve where cycle_id = v_prev_id) then
    insert into feed_intake_curve (cycle_id, week, phase, g_per_bird_per_day)
    select v_new_id, week, phase, g_per_bird_per_day
    from feed_intake_curve where cycle_id = v_prev_id;
  else
    insert into feed_intake_curve (cycle_id, week, phase, g_per_bird_per_day) values
      (v_new_id, 1, 'Starter',   25), (v_new_id, 2, 'Starter',   50),
      (v_new_id, 3, 'Grower',    90), (v_new_id, 4, 'Grower',   130),
      (v_new_id, 5, 'Finisher', 170), (v_new_id, 6, 'Finisher', 200);
  end if;

  -- Product mix and price list. Starting from scratch leaves this empty on
  -- purpose: an invented price list is worse than an obviously missing one.
  if exists (select 1 from cycle_product_mix where cycle_id = v_prev_id) then
    insert into cycle_product_mix (cycle_id, product_line_id, mix_share, price_per_lb)
    select v_new_id, product_line_id, mix_share, price_per_lb
    from cycle_product_mix where cycle_id = v_prev_id;
  end if;

  -- Health schedule, with completion reset — the tasks carry over, not the ticks.
  if exists (select 1 from health_tasks where cycle_id = v_prev_id) then
    insert into health_tasks (cycle_id, day_number, category, task, notes)
    select v_new_id, day_number, category, task, notes
    from health_tasks where cycle_id = v_prev_id;
  else
    insert into health_tasks (cycle_id, day_number, category, task, notes) values
      (v_new_id,  1, 'Brooding',   'Check chick quality on arrival', null),
      (v_new_id,  1, 'Health',     'Start vitamins / glucose', null),
      (v_new_id,  5, 'Vaccine',    'Newcastle / IB if used locally', 'Confirm with local vet'),
      (v_new_id,  7, 'Management', 'Weigh sample birds', null),
      (v_new_id, 14, 'Vaccine',    'Gumboro / IBD if used locally', 'Confirm with local vet'),
      (v_new_id, 14, 'Health',     'Review coccidiosis prevention', null),
      (v_new_id, 21, 'Management', 'Weigh sample birds', null),
      (v_new_id, 28, 'Health',     'Review footpad, litter, ventilation', null),
      (v_new_id, 35, 'Management', 'Check processing booking', null),
      (v_new_id, 42, 'Processing', 'Withdraw feed per processor guidance', null);
  end if;

  return v_new_id;
end $$;


-- ---------- Settling a contract: own costs include bedding laid (034 otherwise) -----------------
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
              where cl.cycle_id = c.id), 0)
      -- 035: bedding laid from the store, at what it cost.
      + coalesce((select sum(bu.cost) from v_bedding_use_costs bu
                  where bu.cycle_id = c.id), 0)  as expenses_logged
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
--   select * from v_bedding_stock;             -- on_hand 0 until bedding is bought
--   select bedding_bags_per_case, track_bedding, bedding_bag_price from farms;
--   select * from v_cycle_pnl where cycle_id = (select min(id) from cycles);
--   -- the 004 seed cycle still -1110.49 (no bedding bags set, flat figure kept)
-- =============================================================================
