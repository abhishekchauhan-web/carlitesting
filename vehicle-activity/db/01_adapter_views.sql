--------------------------------------------------------------------------------
-- 01_adapter_views.sql
--------------------------------------------------------------------------------
-- THE ONLY FILE YOU NEED TO EDIT.
--
-- Everything else in this project (the PL/SQL API, the ORDS modules, the APEX
-- pages) reads and writes three canonical objects:
--
--     VW_VEHICLE           one row per vehicle
--     VW_VEHICLE_ACTIVITY  append-only history of what happened to a vehicle
--     VW_VEHICLE_ACTION    the work items / actions raised against a vehicle
--
-- Your real tables almost certainly have different names and different column
-- names. Map them here once and nothing downstream has to change.
--
-- Every place that needs your input is marked with  ">>> EDIT".
--
-- Run as the schema that will own the REST API.
--------------------------------------------------------------------------------

set define off
whenever sqlerror exit failure


--------------------------------------------------------------------------------
-- 1. VW_VEHICLE
--------------------------------------------------------------------------------
-- Canonical columns are on the left of each AS; your columns go on the right.
-- If you do not have a column, leave the CAST(NULL AS ...) placeholder — the API
-- and the UI both tolerate nulls.
--------------------------------------------------------------------------------
create or replace view vw_vehicle as
select
    -- >>> EDIT: a stable numeric primary key for the vehicle.
    v.vehicle_id                              as vehicle_id,
    v.stock_no                                as stock_no,
    v.vin                                     as vin,
    substr(v.vin, -8)                         as short_vin,
    v.model_year                              as model_year,
    v.make                                    as make,
    v.model                                   as model,
    v.trim_level                              as trim_level,
    v.ext_color                               as ext_color,
    v.int_color                               as int_color,
    v.status_code                             as status_code,
    v.status_name                             as status_name,
    v.work_area_code                          as work_area_code,
    v.work_area_name                          as work_area_name,
    v.recon_wflow                             as recon_wflow,
    v.technician                              as technician,
    v.org_code                                as org_code,
    v.location_code                           as location_code,
    nvl(v.offsite_flag, 'N')                  as offsite_flag,
    v.eta_dt                                  as eta_dt,
    v.days_in_repair                          as days_in_repair,
    v.acquired_dt                             as acquired_dt
-- >>> EDIT: your vehicle table / view.
from   vehicle v;

comment on table vw_vehicle is
  'Adapter view: canonical vehicle attributes consumed by PKG_VEHICLE_ACTIVITY.';


--------------------------------------------------------------------------------
-- 2. VW_VEHICLE_ACTIVITY
--------------------------------------------------------------------------------
-- One row per thing that HAPPENED (status change, scan, inspection completed,
-- part received, note added...). Read-mostly; the API appends to it through the
-- INSTEAD OF trigger defined in 02_adapter_triggers.sql.
--------------------------------------------------------------------------------
create or replace view vw_vehicle_activity as
select
    a.activity_id                             as activity_id,
    a.vehicle_id                              as vehicle_id,
    a.activity_ts                             as activity_ts,
    a.activity_type_code                      as activity_type_code,
    a.activity_type_name                      as activity_type_name,
    a.activity_desc                           as activity_desc,
    a.from_status_code                        as from_status_code,
    a.to_status_code                          as to_status_code,
    a.work_area_code                          as work_area_code,
    a.actor                                   as actor,
    a.actor_name                              as actor_name,
    nvl(a.source_system, 'UNKNOWN')           as source_system,
    a.duration_mins                           as duration_mins,
    a.ref_type                                as ref_type,
    a.ref_id                                  as ref_id
-- >>> EDIT: your activity / history / audit table.
from   vehicle_activity a;

comment on table vw_vehicle_activity is
  'Adapter view: canonical vehicle activity timeline.';


--------------------------------------------------------------------------------
-- 3. VW_VEHICLE_ACTION
--------------------------------------------------------------------------------
-- One row per action to be taken (or already taken) on a vehicle: a repair op,
-- a diagnostic, a parts order, a hold, an approval.
--
-- ACTION_STATUS must normalise to one of: OPEN, IN_PROGRESS, BLOCKED, COMPLETE,
-- CANCELLED. If your source uses different codes, translate them here with a
-- CASE — that keeps the status vocabulary consistent across the API and UI.
--------------------------------------------------------------------------------
create or replace view vw_vehicle_action as
select
    a.action_id                               as action_id,
    a.vehicle_id                              as vehicle_id,
    a.action_code                             as action_code,
    a.action_name                             as action_name,
    a.action_category                         as action_category,
    -- >>> EDIT: map your status values onto the canonical five.
    case upper(a.action_status)
      when 'NEW'         then 'OPEN'
      when 'OPEN'        then 'OPEN'
      when 'STARTED'     then 'IN_PROGRESS'
      when 'IN_PROGRESS' then 'IN_PROGRESS'
      when 'HOLD'        then 'BLOCKED'
      when 'BLOCKED'     then 'BLOCKED'
      when 'DONE'        then 'COMPLETE'
      when 'COMPLETE'    then 'COMPLETE'
      when 'CANCELLED'   then 'CANCELLED'
      else 'OPEN'
    end                                       as action_status,
    nvl(a.priority, 3)                        as priority,
    a.assigned_to                             as assigned_to,
    a.notes                                   as notes,
    a.est_hours                               as est_hours,
    a.actual_hours                            as actual_hours,
    a.cost_amt                                as cost_amt,
    a.due_ts                                  as due_ts,
    a.started_ts                              as started_ts,
    a.completed_ts                            as completed_ts,
    a.created_ts                              as created_ts,
    a.created_by                              as created_by,
    a.updated_ts                              as updated_ts,
    a.updated_by                              as updated_by
-- >>> EDIT: your action / work-item / repair-order-line table.
from   vehicle_action a;

comment on table vw_vehicle_action is
  'Adapter view: canonical vehicle actions. Writable via INSTEAD OF triggers.';


--------------------------------------------------------------------------------
-- 4. Reference lists
--------------------------------------------------------------------------------
-- Used to populate dropdowns in APEX and the /lookups endpoints. Point these at
-- your reference tables, or leave them as the DISTINCT-over-data versions below
-- (correct, just slower on large volumes).
--------------------------------------------------------------------------------
create or replace view vw_activity_type as
select distinct
       activity_type_code                     as type_code,
       nvl(activity_type_name,
           activity_type_code)                as type_name
from   vw_vehicle_activity
where  activity_type_code is not null;

create or replace view vw_action_type as
select distinct
       action_code                            as action_code,
       nvl(action_name, action_code)          as action_name,
       action_category                        as action_category
from   vw_vehicle_action
where  action_code is not null;


--------------------------------------------------------------------------------
-- 5. Sanity check
--------------------------------------------------------------------------------
-- Fails loudly now rather than at the first REST call.
--------------------------------------------------------------------------------
declare
    l_dummy pls_integer;
begin
    for r in (select 'VW_VEHICLE'          as v from dual union all
              select 'VW_VEHICLE_ACTIVITY'         from dual union all
              select 'VW_VEHICLE_ACTION'           from dual union all
              select 'VW_ACTIVITY_TYPE'            from dual union all
              select 'VW_ACTION_TYPE'              from dual)
    loop
        execute immediate 'select count(*) from (select * from ' || r.v ||
                          ' where rownum <= 1)' into l_dummy;
        dbms_output.put_line(rpad(r.v, 24) || ' OK');
    end loop;
end;
/
