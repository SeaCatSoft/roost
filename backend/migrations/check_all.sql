-- =============================================================================
-- Roost — migration audit
--
-- Not a migration. Checks which of 001-040 have actually been applied, by
-- looking for one distinctive object each creates. Run this any time you are
-- unsure what state the database is in.
--
-- This file is shared across every branch of work regardless of who added
-- which migration, so every migration gets a row here even ones added
-- elsewhere — a gap would just be a blind spot the next person trips over.
--
-- Every row should say ok. Anything else names the migration to (re-)run.
-- =============================================================================

select * from (values
  ('001_schema',              to_regclass('public.cycles') is not null),
  ('002_views',                to_regclass('public.v_cycle_pnl') is not null),
  ('003_security',            (select count(*) from pg_policies where schemaname='public' and tablename='cycles') > 0),
  ('004_seed',                (select count(*) from farms) > 0),
  -- 015 replaces start_new_cycle's signature, so this checks for either form:
  -- with 015 applied only the 8-argument one exists.
  ('005_cycle_management',    to_regprocedure('public.start_new_cycle(bigint,text,integer,date,text,integer,bigint)') is not null
                           or to_regprocedure('public.start_new_cycle(bigint,text,integer,date,text,integer,bigint,boolean)') is not null),
  ('006_cycle_history',        to_regclass('public.v_cycle_summary') is not null),
  ('007_people',               to_regprocedure('public.farm_people(bigint)') is not null),
  ('008_viewer_role',          exists (select 1 from pg_enum e join pg_type t on t.oid=e.enumtypid where t.typname='member_role' and e.enumlabel='viewer')),
  ('009_viewer_policies',      to_regprocedure('public.is_farm_editor(bigint)') is not null),
  ('010_twice_daily_checks',   exists (select 1 from information_schema.columns where table_name='daily_checks' and column_name='session')),
  ('011_processing',           to_regprocedure('public.save_processing_run(bigint,date,integer,integer,numeric,numeric,text,text,jsonb,bigint)') is not null),
  ('012_sales',                to_regclass('public.invoices') is not null and to_regprocedure('public.save_invoice(bigint,bigint,date,date,jsonb,bigint,bigint,text,bigint,text)') is not null),
  ('013_followups',            to_regclass('public.invoice_followups') is not null and to_regclass('public.v_followup_candidates') is not null),
  ('014_check_log',            to_regprocedure('public.cycle_check_log(bigint)') is not null),
  ('015_multi_farm',           to_regprocedure('public.start_new_cycle(bigint,text,integer,date,text,integer,bigint,boolean)') is not null),
  ('016_owner_only',           to_regprocedure('public.can_own_cycle(bigint)') is not null
                           and to_regclass('public.v_unsent_invoices') is not null),
  ('017_orders_stock',         to_regclass('public.orders') is not null
                           and to_regclass('public.v_stock') is not null
                           and to_regprocedure('public.invoice_from_order(bigint)') is not null),
  ('018_forecast',             to_regclass('public.cycle_forecasts') is not null),
  ('019_forecast_opt_in',      exists (select 1 from information_schema.columns
                                        where table_name='farms' and column_name='forecast_opt_in')),
  ('020_processing_bookings',  to_regclass('public.processing_bookings') is not null
                           and to_regclass('public.v_processing_bookings') is not null
                           and to_regprocedure('public.can_own_booking(bigint)') is not null),
  ('021_partial_processing',   exists (select 1 from information_schema.columns
                                        where table_name='processing_bookings' and column_name='birds_intended')
                           and exists (select 1 from information_schema.columns
                                        where table_name='v_cycle_progress' and column_name='birds_processed_total')),
  -- No new column or function — this migration only tightens a WHERE clause
  -- inside an existing view, so the check reads the view's own SQL text
  -- rather than checking for an object that would exist either way.
  ('022_processing_effective_date',
     pg_get_viewdef('public.v_cycle_progress'::regclass) like '%processed_on <= current_date%'),
  ('023_cancel_booking',       exists (select 1 from information_schema.columns
                                        where table_name='processing_bookings' and column_name='cancelled_at')
                           and exists (select 1 from information_schema.columns
                                        where table_name='v_processing_bookings' and column_name='is_cancelled')),
  ('024_weight_uniformity',    exists (select 1 from information_schema.columns
                                        where table_name='sample_weights' and column_name='weight_cv_pct')),
  ('025_multiple_bookings',    exists (select 1 from information_schema.columns
                                        where table_name='processing_runs' and column_name='booking_id')
                           and not exists (
                             select 1 from pg_constraint con
                             join pg_class rel on rel.oid = con.conrelid
                             where rel.relname='processing_bookings' and con.contype='u'
                               and con.conkey = (select array_agg(attnum order by attnum)
                                                  from pg_attribute
                                                  where attrelid = rel.oid and attname = 'cycle_id')
                           )),
  ('026_feed_stock',           to_regclass('public.feed_stock_counts') is not null
                           and to_regclass('public.v_feed_stock') is not null),
  ('027_feed_alerts',          to_regclass('public.v_feed_alerts') is not null
                           and exists (select 1 from information_schema.columns
                                        where table_name='farms' and column_name='feed_alert_days')),
  ('028_feed_alert_emails',    to_regclass('public.feed_alert_emails') is not null
                           and to_regprocedure('public.farm_owner_emails(bigint)') is not null),
  ('029_expenses_weekly_report', to_regclass('public.v_cycle_cost_compare') is not null
                           and to_regclass('public.weekly_reports') is not null
                           and exists (select 1 from information_schema.columns
                                        where table_name='cost_lines' and column_name='bedding_kind')),
  ('030_pens_contracts',       to_regclass('public.pen_contracts') is not null
                           and to_regclass('public.v_pens') is not null
                           and to_regprocedure('public.end_pen_contract(bigint)') is not null),
  ('031_pen_feed_stores',      to_regclass('public.feed_transfers') is not null
                           and exists (select 1 from information_schema.columns
                                        where table_name='v_feed_stock' and column_name='house_id')
                           and exists (select 1 from information_schema.columns
                                        where table_name='feed_alert_emails' and column_name='house_id')),
  ('032_feed_brands',          to_regclass('public.feed_brands') is not null
                           and to_regprocedure('public.set_cycle_feed(bigint,text,bigint)') is not null
                           and exists (select 1 from information_schema.columns
                                        where table_name='feed_purchases' and column_name='brand_id')),
  ('033_contract_pnl',         exists (select 1 from information_schema.columns
                                        where table_name='v_cycle_pnl' and column_name='payout')),
  ('034_contract_pickups',     to_regclass('public.contract_pickups') is not null
                           and to_regclass('public.v_contract_settlement') is not null),
  ('035_bedding_store',        to_regclass('public.v_bedding_stock') is not null
                           and to_regclass('public.v_bedding_use_costs') is not null
                           and exists (select 1 from information_schema.columns
                                        where table_name='cycle_assumptions' and column_name='bedding_bags')),
  ('036_heating',              exists (select 1 from information_schema.columns
                                        where table_name='v_cycle_costs' and column_name='heating')
                           and exists (select 1 from information_schema.columns
                                        where table_name='farms' and column_name='heating_bottle_price')),
  ('037_weather_warning',      to_regclass('public.weather_outlooks') is not null
                           and exists (select 1 from information_schema.columns
                                        where table_name='farms' and column_name='weather_alerts')),
  ('038_chick_start',          to_regclass('public.chick_starts') is not null),
  ('039_water_health_catch',   to_regclass('public.v_treatments') is not null
                               and to_regclass('public.v_water_daily') is not null),
  ('040_plant_report',         exists (select 1 from information_schema.columns
                                        where table_name='contract_pickups' and column_name='birds_doa'))
) as t(migration, applied)
order by migration;
