-- =============================================================================
-- Roost — 032 feed brands, and choosing how a cycle's feed is costed
--
-- Run 031_pen_feed_stores.sql first.
--
-- Until now a cycle's feed was costed from the planner alone: one bag size
-- and three bag prices in cycle_assumptions. That was one brand, Pinnacle
-- Feeds, though nothing said so. Now there are two, and they differ in more
-- than price — Pelican Mills comes in 25 kg bags, not 30 — so the brand
-- changes how many bags the plan needs as well as what they cost.
--
-- A FEED BRAND is a name, a bag size and a price per bag for each ration.
-- The farm keeps a list of them.
--
-- Each cycle now says how its feed is costed:
--   * on one brand  (feed_mode 'plan', feed_brand_id set) — the planner takes
--     its bag size and prices from that brand. Change the brand's prices and
--     every open cycle on it follows; closed cycles keep what they had.
--   * as bought     (feed_mode 'as_purchased') — for a flock fed on several
--     brands, where no single price list is true. The planner's feed prices
--     are not used at all: every report counts feed at what the deliveries
--     logged against the cycle actually cost.
--   * typed prices  (feed_mode 'plan', no brand) — how every cycle worked
--     before this migration, kept for farms with no brand list.
--
-- Each delivery in the feed store also says which brand it was.
-- =============================================================================


-- ---------- Dependencies ------------------------------------------------------
do $$
begin
  if to_regclass('public.feed_transfers') is null then
    raise exception
      'Migration 031 has not been applied. Run 031_pen_feed_stores.sql before this file.';
  end if;
end $$;


-- ---------- The brands ---------------------------------------------------------
create table if not exists feed_brands (
  id                 bigint generated always as identity primary key,
  farm_id            bigint not null references farms(id) on delete cascade,
  name               text not null check (trim(name) <> ''),
  bag_size_kg        numeric(6,2) not null check (bag_size_kg > 0),
  starter_bag_cost   numeric(10,2) not null check (starter_bag_cost >= 0),
  grower_bag_cost    numeric(10,2) not null check (grower_bag_cost >= 0),
  finisher_bag_cost  numeric(10,2) not null check (finisher_bag_cost >= 0),
  -- Retired rather than deleted once a cycle or delivery has used it.
  active             boolean not null default true,
  created_at         timestamptz not null default now()
);

create unique index if not exists feed_brands_farm_name
  on feed_brands (farm_id, lower(trim(name)));

alter table feed_brands enable row level security;

drop policy if exists feed_brands_read   on feed_brands;
drop policy if exists feed_brands_insert on feed_brands;
drop policy if exists feed_brands_update on feed_brands;
drop policy if exists feed_brands_delete on feed_brands;

-- Everyone reads the list (a member logging a delivery picks from it); only
-- an owner changes prices, like the rest of the planner (016).
create policy feed_brands_read   on feed_brands for select using (is_farm_member(farm_id));
create policy feed_brands_insert on feed_brands for insert with check (is_farm_owner(farm_id));
create policy feed_brands_update on feed_brands for update
  using (is_farm_owner(farm_id)) with check (is_farm_owner(farm_id));
create policy feed_brands_delete on feed_brands for delete using (is_farm_owner(farm_id));


-- ---------- Goddard's Farm's two brands -----------------------------------------
-- Farm 1 only: these are that farm's suppliers, and the other farms on this
-- database buy their own feed. A farm with no brands carries on exactly as
-- before, with prices typed into the planner.
--
-- Pinnacle Feeds is the feed the planner already describes, so its figures
-- are taken from the farm's most recent cycle rather than typed again here.
insert into feed_brands (farm_id, name, bag_size_kg, starter_bag_cost, grower_bag_cost, finisher_bag_cost)
select c.farm_id, 'Pinnacle Feeds', a.bag_size_kg, a.starter_bag_cost, a.grower_bag_cost, a.finisher_bag_cost
from cycles c
join cycle_assumptions a on a.cycle_id = c.id
where c.farm_id = 1
order by c.placed_on desc, c.id desc
limit 1
on conflict do nothing;

insert into feed_brands (farm_id, name, bag_size_kg, starter_bag_cost, grower_bag_cost, finisher_bag_cost)
select f.id, 'Pelican Mills', 25, 44.84, 43.61, 42.88
from farms f
where f.id = 1
on conflict do nothing;


-- ---------- How each cycle's feed is costed ---------------------------------------
alter table cycles
  add column if not exists feed_mode text not null default 'plan'
    check (feed_mode in ('plan', 'as_purchased')),
  add column if not exists feed_brand_id bigint references feed_brands(id) on delete set null;

-- Every Goddard's Farm cycle so far was planned on Pinnacle Feeds.
update cycles c
set feed_brand_id = b.id
from feed_brands b
where b.farm_id = c.farm_id and b.name = 'Pinnacle Feeds'
  and c.farm_id = 1 and c.feed_brand_id is null and c.feed_mode = 'plan';


-- ---------- Which brand a delivery was ----------------------------------------------
alter table feed_purchases
  add column if not exists brand_id bigint references feed_brands(id) on delete set null;

-- Deliveries already logged with a brand's name as the supplier are that brand.
update feed_purchases p
set brand_id = b.id
from feed_brands b
where b.farm_id = p.farm_id and p.brand_id is null
  and lower(trim(p.supplier)) = lower(trim(b.name));


-- ---------- Choosing a cycle's feed ---------------------------------------------------
-- One call, because choosing a brand is two writes that must agree: the
-- cycle remembers the choice, and the planner takes the brand's bag size and
-- prices. Only open cycles: a finished flock's costs are history.
-- SECURITY INVOKER: the owner-only policies on cycles and cycle_assumptions
-- (016) still decide who may.
create or replace function public.set_cycle_feed(
  p_cycle_id  bigint,
  p_mode      text,
  p_brand_id  bigint default null
)
returns void
language plpgsql
as $$
declare
  v_farm   bigint;
  v_closed timestamptz;
  b        feed_brands%rowtype;
begin
  select farm_id, closed_at into v_farm, v_closed from cycles where id = p_cycle_id;
  if v_farm is null then
    raise exception 'That cycle does not exist, or you do not have access to it';
  end if;
  if v_closed is not null then
    raise exception 'That cycle is closed; its feed costs are no longer changed';
  end if;
  if p_mode not in ('plan', 'as_purchased') then
    raise exception 'Choose one brand, or feed as bought';
  end if;

  if p_mode = 'plan' and p_brand_id is not null then
    select * into b from feed_brands where id = p_brand_id and farm_id = v_farm;
    if b.id is null then
      raise exception 'That feed brand is not on this farm''s list';
    end if;
  end if;

  update cycles
  set feed_mode = p_mode,
      feed_brand_id = case when p_mode = 'plan' then p_brand_id end
  where id = p_cycle_id;
  if not found then
    raise exception 'Only an owner can change how a cycle''s feed is costed';
  end if;

  if b.id is not null then
    update cycle_assumptions
    set bag_size_kg       = b.bag_size_kg,
        starter_bag_cost  = b.starter_bag_cost,
        grower_bag_cost   = b.grower_bag_cost,
        finisher_bag_cost = b.finisher_bag_cost
    where cycle_id = p_cycle_id;
  end if;
end $$;


-- ---------- A brand's new prices reach the open cycles on it ---------------------------
create or replace function public.feed_brands_follow() returns trigger
language plpgsql as $$
begin
  if (new.bag_size_kg, new.starter_bag_cost, new.grower_bag_cost, new.finisher_bag_cost)
     is distinct from
     (old.bag_size_kg, old.starter_bag_cost, old.grower_bag_cost, old.finisher_bag_cost) then
    update cycle_assumptions a
    set bag_size_kg       = new.bag_size_kg,
        starter_bag_cost  = new.starter_bag_cost,
        grower_bag_cost   = new.grower_bag_cost,
        finisher_bag_cost = new.finisher_bag_cost
    from cycles c
    where c.id = a.cycle_id
      and c.feed_brand_id = new.id
      and c.feed_mode = 'plan'
      and c.closed_at is null;
  end if;
  return new;
end $$;

drop trigger if exists trg_feed_brands_follow on feed_brands;
create trigger trg_feed_brands_follow
  after update on feed_brands
  for each row execute function feed_brands_follow();


-- ---------- Feed as bought: the cost stack ------------------------------------------------
-- Same view as 002, one change: a cycle fed as bought is costed at what its
-- deliveries cost, not at the planner's bags times prices. Cycles on a brand
-- or on typed prices are untouched, so the workbook self-test in 004 still
-- matches to the cent.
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
)
select
  y.cycle_id,
  y.farm_id,
  c.birds_placed * a.chick_cost              as chicks,
  fd.feed                                    as feed,
  y.birds_sold * a.processing_fee            as processing,
  y.whole_birds * a.whole_packaging          as whole_packaging,
  y.cutup_birds * a.cutup_labour             as cutup_labour,
  y.cutup_lb * a.cutup_packaging_lb          as cutup_packaging,
  y.birds_sold * a.chilling_fee              as chilling,
  y.birds_sold * a.transport_fee             as transport,
  a.bedding_cost                             as bedding,
  a.utilities_cost                           as utilities,
  a.labour_cost                              as labour,
  a.medication_cost                          as medication,
  a.misc_cost                                as misc,

  c.birds_placed * a.chick_cost
    + coalesce(fd.feed, 0)
    + y.birds_sold * a.processing_fee
    + y.whole_birds * a.whole_packaging
    + y.cutup_birds * a.cutup_labour
    + y.cutup_lb * a.cutup_packaging_lb
    + y.birds_sold * a.chilling_fee
    + y.birds_sold * a.transport_fee
    + a.bedding_cost + a.utilities_cost + a.labour_cost
    + a.medication_cost + a.misc_cost        as total_cost
from v_cycle_yield y
join cycles c                on c.id = y.cycle_id
join cycle_assumptions a     on a.cycle_id = y.cycle_id
join fd                      on fd.cycle_id = y.cycle_id;


-- ---------- Planned against actual -------------------------------------------------------
-- Same as 029, except that a cycle fed as bought has no feed plan to be
-- measured against: its planned feed is null, and the screens say "bought as
-- needed" instead of showing a plan that merely echoes the actual.
create or replace view v_cycle_cost_compare with (security_invoker = true) as
select
  co.cycle_id,
  co.farm_id,
  k.category,
  k.sort_order,
  case when k.category = 'feed' and c.feed_mode = 'as_purchased' then null
       else coalesce(k.planned, 0)
  end                    as planned,
  coalesce(
    case when k.category = 'feed'
         then (select sum(fp.bags * fp.cost_per_bag) from feed_purchases fp
               where fp.cycle_id = co.cycle_id)
         else (select sum(cl.amount) from cost_lines cl
               where cl.cycle_id = co.cycle_id and cl.category = k.category)
    end, 0)              as actual
from v_cycle_costs co
join cycles c on c.id = co.cycle_id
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
) as k(category, sort_order, planned);


-- =============================================================================
-- CHECK IT WORKED
--   select name, bag_size_kg, starter_bag_cost, grower_bag_cost, finisher_bag_cost
--   from feed_brands order by farm_id, id;
--   -- Goddard's Farm: Pinnacle Feeds (the planner's figures) and Pelican Mills.
--
--   select c.label, c.feed_mode, b.name as brand
--   from cycles c left join feed_brands b on b.id = c.feed_brand_id
--   order by c.placed_on desc;
--
--   select * from v_cycle_pnl;   -- the 004 seed cycle still -1110.49
-- =============================================================================
