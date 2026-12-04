-- =============================================================================
-- Roost — 036 heating
--
-- Run 035_bedding_store.sql first.
--
-- The houses are heated with LPG (gas) bottles, $39.50 a bottle. Heating was
-- nowhere in Roost: not in the planner, not in the expenses. Now it is both.
--
--   * An EXPENSE: heating is a cost_lines category. The expenses screen logs
--     it by the bottle and fills in bottles x price; the actual heating of a
--     flock is what was logged against it.
--   * A PLAN: LPG bottles a cycle x price a bottle, on Assumptions. Every
--     existing cycle starts at 0 bottles, so no figure moves until a plan is
--     set; the 004 workbook self-test is untouched.
--   * The REPORTS: planned against actual gets a Heating row; profit, break-
--     even and contract settlements count it like any other cost.
-- =============================================================================


-- ---------- Dependencies ------------------------------------------------------
do $$
begin
  if to_regclass('public.v_bedding_stock') is null then
    raise exception
      'Migration 035 has not been applied. Run 035_bedding_store.sql before this file.';
  end if;
end $$;


-- ---------- The price of a bottle ------------------------------------------------
-- What logging "3 bottles" fills in, and the plan's starting price. Owner-set
-- on the expenses screen.
alter table farms
  add column if not exists heating_bottle_price numeric(8,2) not null default 39.50
    check (heating_bottle_price >= 0);


-- ---------- Heating is an expense ----------------------------------------------------
-- 029's list, with heating. NOT VALID as before: enforced on new rows only.
alter table cost_lines drop constraint if exists cost_lines_category_check;
alter table cost_lines add constraint cost_lines_category_check
  check (category in ('chicks', 'bedding', 'heating', 'medication', 'utilities',
                      'labour', 'processing', 'misc')) not valid;


-- ---------- The plan, in bottles -------------------------------------------------------
alter table cycle_assumptions
  add column if not exists heating_bottles     numeric(6,1)  not null default 0 check (heating_bottles >= 0),
  add column if not exists heating_bottle_cost numeric(10,2) not null default 39.50 check (heating_bottle_cost >= 0);


-- ---------- The cost stack: heating added (035 otherwise) -----------------------------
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
    -- 036: LPG bottles a cycle x price a bottle.
    coalesce(a.heating_bottles * a.heating_bottle_cost, 0)::numeric(10,2) as heating,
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
    + bedding + utilities + labour + medication + misc
    + heating                                                as total_cost,
  -- New columns can only go on the end of a view that already exists.
  heating
from base;


-- ---------- Planned against actual: a Heating row (035 otherwise) ---------------------
-- Its actual is the heating logged on the expenses screen.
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
  ('heating',    4, co.heating),
  ('medication', 5, co.medication),
  ('utilities',  6, co.utilities),
  ('labour',     7, co.labour),
  ('processing', 8, co.processing + co.whole_packaging + co.cutup_labour
                    + co.cutup_packaging + co.chilling + co.transport),
  ('misc',       9, co.misc)
) as x(category, sort_order, planned);


-- ---------- Starting a cycle: carries the heating plan over too ---------------------
-- Same as 035 (same signature), with the two heating columns copied.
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
      bedding_bags, bedding_bag_cost, heating_bottles, heating_bottle_cost)
    select v_new_id, mortality_rate, live_weight_lb, dressing_yield, shrink_loss,
           whole_bird_share, cutup_trim_loss, bag_size_kg,
           chick_cost, processing_fee, whole_packaging, cutup_labour,
           cutup_packaging_lb, chilling_fee, transport_fee,
           bedding_cost, utilities_cost, labour_cost, medication_cost, misc_cost,
           starter_bag_cost, grower_bag_cost, finisher_bag_cost,
           bedding_bags, bedding_bag_cost, heating_bottles, heating_bottle_cost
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


-- =============================================================================
-- CHECK IT WORKED
--   select heating_bottle_price from farms;                         -- 39.50
--   select category, planned, actual from v_cycle_cost_compare
--   where cycle_id = (select max(id) from cycles) order by sort_order;
--   -- a Heating row, planned 0 until bottles are set on Assumptions
--   select * from v_cycle_pnl where cycle_id = (select min(id) from cycles);
--   -- the 004 seed cycle still -1110.49
-- =============================================================================
