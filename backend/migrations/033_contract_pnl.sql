-- =============================================================================
-- Roost — 033 costing a contract flock on its own terms
--
-- Run 032_feed_brands.sql first.
--
-- A pen under contract (030) has been costed as if the farm still processed
-- and sold the birds itself: the planner charged processing, packaging,
-- chilling and transport, and counted revenue from the farm's own price
-- list. None of that happens under contract. The buyer collects the birds
-- live and pays for their weight.
--
-- For a cycle raised under a contract (cycles.contract_id), from here on:
--
--   Gross        live weight x the contract price — per lb live, per kg live,
--                or per bird — on the birds the planner expects to sell.
--   Deductions   what the buyer supplied and takes back off the payout:
--                  chicks  birds placed x the contract's charge per chick
--                  feed    the cycle's feed cost (its brand's prices, or the
--                          deliveries logged against it when costed as bought)
--                Supplied and COVERED by the buyer, they cost the farm nothing.
--   Payout       gross - deductions. What the buyer hands over.
--   Own costs    what the farm still pays itself: chicks and feed when it
--                supplies them, bedding, electricity, labour, medication and
--                everything else. No processing, no packaging, no price list.
--   Result       payout - own costs. The same thing as gross - every cost,
--                so v_cycle_pnl keeps one meaning of "operating profit".
--   Break-even   the contract price at which the result is nil, in the
--                contract's own unit.
--
-- The farm's own flocks are untouched, so the 004 workbook self-test still
-- matches to the cent.
--
-- And a contract flock's assumptions now carry over from the last contract
-- flock (in the same pen first), an own flock's from the last own flock, so
-- the two kinds keep separate figures instead of overwriting each other.
-- =============================================================================


-- ---------- Dependencies ------------------------------------------------------
do $$
begin
  if to_regprocedure('public.set_cycle_feed(bigint,text,bigint)') is null then
    raise exception
      'Migration 032 has not been applied. Run 032_feed_brands.sql before this file.';
  end if;
end $$;


-- ---------- The cost stack ------------------------------------------------------
-- Same columns as 032. Under contract: the per-bird processing lines are
-- nil; chicks and feed follow who supplies them.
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
    a.bedding_cost                                              as bedding,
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


-- ---------- The number that matters ------------------------------------------------
-- Same columns as 002, in the same order, with the contract's figures added
-- at the end. For a contract flock the two "price per lb" columns are per lb
-- LIVE (what the buyer pays on), not per lb of dressed meat.
create or replace view v_cycle_pnl with (security_invoker = true) as
with kc as (
  select
    c.id                                                    as cycle_id,
    k.id                                                    as contract_id,
    k.price_basis,
    k.price,
    k.buyer_supplies_chicks,
    k.buyer_supplies_feed,
    k.inputs_deducted,
    y.birds_sold * a.live_weight_lb                         as live_lb,
    case k.price_basis
      when 'per_lb'   then y.birds_sold * a.live_weight_lb * k.price
      when 'per_kg'   then y.birds_sold * a.live_weight_lb * 0.45359237 * k.price
      when 'per_bird' then y.birds_sold * k.price
    end                                                     as gross
  from cycles c
  join pen_contracts k     on k.id = c.contract_id
  join cycle_assumptions a on a.cycle_id = c.id
  join v_cycle_yield y     on y.cycle_id = c.id
),
r as (
  select y.cycle_id,
         case when k.contract_id is not null then k.gross
              else coalesce(rl.revenue, 0) end              as revenue
  from v_cycle_yield y
  left join kc k on k.cycle_id = y.cycle_id
  left join (select cycle_id, sum(revenue) as revenue
             from v_cycle_revenue_lines group by cycle_id) rl on rl.cycle_id = y.cycle_id
)
select
  y.cycle_id,
  y.farm_id,
  c.label,
  c.placed_on,
  y.birds_placed,
  y.birds_sold,
  y.total_net_lb,
  ft.total_feed_kg,
  ft.total_bags,

  r.revenue,
  co.total_cost,
  r.revenue - co.total_cost                                 as operating_profit,

  case when r.revenue > 0
       then (r.revenue - co.total_cost) / r.revenue end     as margin,

  case when y.birds_sold > 0
       then r.revenue / y.birds_sold end                    as revenue_per_bird,
  case when y.birds_sold > 0
       then co.total_cost / y.birds_sold end                as cost_per_bird,

  -- Own flocks: per lb of net saleable meat. Contract flocks: per lb live.
  case when k.contract_id is not null
       then case when k.live_lb > 0 then r.revenue / k.live_lb end
       else case when y.total_net_lb > 0 then r.revenue / y.total_net_lb end
  end                                                       as blended_price_lb,
  case when k.contract_id is not null
       then case when k.live_lb > 0 then co.total_cost / k.live_lb end
       else case when y.total_net_lb > 0 then co.total_cost / y.total_net_lb end
  end                                                       as breakeven_price_lb,

  case when y.birds_sold * a.live_weight_lb > 0
       then ft.total_feed_kg / (y.birds_sold * a.live_weight_lb * 0.45359237)
  end                                                       as fcr,

  -- ---- Contract flocks only (null otherwise) ----
  k.contract_id is not null                                 as is_contract,
  k.price_basis::text                                       as price_basis,
  k.price                                                   as contract_price,
  k.live_lb,
  case when k.contract_id is not null then
    (case when k.buyer_supplies_chicks and k.inputs_deducted then co.chicks else 0 end)
    + (case when k.buyer_supplies_feed and k.inputs_deducted then coalesce(co.feed, 0) else 0 end)
  end                                                       as deductions,
  case when k.contract_id is not null then
    r.revenue
    - (case when k.buyer_supplies_chicks and k.inputs_deducted then co.chicks else 0 end)
    - (case when k.buyer_supplies_feed and k.inputs_deducted then coalesce(co.feed, 0) else 0 end)
  end                                                       as payout,
  case k.price_basis
    when 'per_lb'   then case when k.live_lb > 0 then co.total_cost / k.live_lb end
    when 'per_kg'   then case when k.live_lb > 0 then co.total_cost / (k.live_lb * 0.45359237) end
    when 'per_bird' then case when y.birds_sold > 0 then co.total_cost / y.birds_sold end
  end                                                       as breakeven_contract_price
from v_cycle_yield y
join cycles c                    on c.id = y.cycle_id
join cycle_assumptions a         on a.cycle_id = y.cycle_id
join v_cycle_costs co            on co.cycle_id = y.cycle_id
join r                           on r.cycle_id = y.cycle_id
left join kc k                   on k.cycle_id = y.cycle_id
left join v_cycle_feed_totals ft on ft.cycle_id = y.cycle_id;


-- ---------- Planned against actual ---------------------------------------------------
-- Same as 032, except for what a contract settles rather than the farm pays:
-- chicks the buyer supplied and deducts count at the contract's charge,
-- planned and actual alike; anything the buyer covers costs nothing.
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


-- ---------- Starting a cycle: carry over from the same kind of flock -------------------
-- Identical to 015 except for which cycle is the template. A pen under
-- contract (its contract is saved before the cycle starts) copies the last
-- contract flock, preferring one in the same pen; an own flock copies the
-- last own flock. Only when there is none of the same kind does it fall back
-- to the farm's most recent cycle, as before. Same signature, so nothing
-- that calls it changes.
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
    insert into cycle_assumptions
    select v_new_id, mortality_rate, live_weight_lb, dressing_yield, shrink_loss,
           whole_bird_share, cutup_trim_loss, bag_size_kg,
           chick_cost, processing_fee, whole_packaging, cutup_labour,
           cutup_packaging_lb, chilling_fee, transport_fee,
           bedding_cost, utilities_cost, labour_cost, medication_cost, misc_cost,
           starter_bag_cost, grower_bag_cost, finisher_bag_cost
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
--   select label, is_contract, price_basis, contract_price, revenue, deductions,
--          payout, total_cost, operating_profit, breakeven_contract_price
--   from v_cycle_pnl order by placed_on desc;
--   -- contract flocks: revenue is live weight x price, payout = revenue -
--   -- deductions. Own flocks: is_contract false, contract columns null.
--
--   select * from v_cycle_pnl where cycle_id = (select min(id) from cycles);
--   -- the 004 seed cycle still -1110.49
-- =============================================================================
