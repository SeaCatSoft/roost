-- =============================================================================
-- Roost — 040 the plant's report on a contract pickup
--
-- Run 039_water_health_catch.sql first.
--
-- Ross (Broiler Management Handbook 2025) counts losses at processing —
-- birds dead on arrival and carcasses condemned — among the measures of how
-- a flock went. A farm's own processing runs record condemned birds already
-- (processing_runs.birds_condemned, 001). A contract flock goes to the
-- buyer's plant, and the plant reports back later; nothing kept that.
--
-- Two counts on each pickup, filled in when the plant's report comes. They
-- are a record of how the flock did: what the buyer pays is still settled
-- on the contract's terms, as before.
--
-- Everything else in this batch — stocking density from each pen's floor
-- area (houses.floor_area_m2, 001), rest between flocks, PEF and adjusted
-- FCR — is worked out on screen from what is already recorded.
-- =============================================================================


-- ---------- Dependencies ------------------------------------------------------
do $$
begin
  if to_regclass('public.v_treatments') is null then
    raise exception
      'Migration 039 has not been applied. Run 039_water_health_catch.sql before this file.';
  end if;
end $$;


alter table contract_pickups
  add column if not exists birds_doa       integer not null default 0 check (birds_doa >= 0),
  add column if not exists birds_condemned integer not null default 0 check (birds_condemned >= 0);

alter table contract_pickups drop constraint if exists contract_pickups_losses_check;
alter table contract_pickups add constraint contract_pickups_losses_check
  check (birds_doa + birds_condemned <= birds);


-- =============================================================================
-- CHECK IT WORKED
--   select picked_up_on, birds, birds_doa, birds_condemned from contract_pickups;
-- =============================================================================
