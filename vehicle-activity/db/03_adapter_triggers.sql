--------------------------------------------------------------------------------
-- 02_adapter_triggers.sql
--------------------------------------------------------------------------------
-- Makes VW_VEHICLE_ACTION and VW_VEHICLE_ACTIVITY writable.
--
-- The API package only ever issues INSERT / UPDATE against the canonical views,
-- so every mapping from canonical column -> your column lives here, next to the
-- read mapping in 01_adapter_views.sql. Nothing else needs to know your schema.
--
-- If your activity table is genuinely append-only from another system and the
-- app should never write to it, drop TRG_VW_VEHICLE_ACTIVITY_IOI and set
-- PKG_VEHICLE_ACTIVITY.g_write_activity to FALSE in the package body.
--
-- Every place that needs your input is marked with ">>> EDIT".
--------------------------------------------------------------------------------

set define off
whenever sqlerror exit failure


--------------------------------------------------------------------------------
-- Actions: INSERT
--------------------------------------------------------------------------------
create or replace trigger trg_vw_vehicle_action_ioi
    instead of insert on vw_vehicle_action
declare
    l_action_id number;
begin
    -- >>> EDIT: your sequence (or drop this and rely on an identity column).
    l_action_id := nvl(:new.action_id, vehicle_action_seq.nextval);

    -- >>> EDIT: your action table and columns.
    insert into vehicle_action (
        action_id,
        vehicle_id,
        action_code,
        action_name,
        action_category,
        action_status,
        priority,
        assigned_to,
        notes,
        est_hours,
        due_ts,
        created_ts,
        created_by,
        updated_ts,
        updated_by
    ) values (
        l_action_id,
        :new.vehicle_id,
        upper(:new.action_code),
        :new.action_name,
        :new.action_category,
        nvl(:new.action_status, 'OPEN'),
        nvl(:new.priority, 3),
        :new.assigned_to,
        :new.notes,
        :new.est_hours,
        :new.due_ts,
        nvl(:new.created_ts, systimestamp),
        :new.created_by,
        systimestamp,
        :new.created_by
    );

    -- Hand the generated id back to the caller. PKG_VEHICLE_ACTIVITY reads it
    -- from this package variable straight after the INSERT.
    pkg_vehicle_activity.g_last_action_id := l_action_id;
end;
/


--------------------------------------------------------------------------------
-- Actions: UPDATE
--------------------------------------------------------------------------------
-- The API sends the full canonical row, with unchanged attributes carried over
-- from the current values, so a straight column-for-column update is correct.
--------------------------------------------------------------------------------
create or replace trigger trg_vw_vehicle_action_iou
    instead of update on vw_vehicle_action
begin
    -- >>> EDIT: your action table and columns.
    update vehicle_action
       set action_code     = upper(:new.action_code),
           action_name     = :new.action_name,
           action_category = :new.action_category,
           action_status   = :new.action_status,
           priority        = :new.priority,
           assigned_to     = :new.assigned_to,
           notes           = :new.notes,
           est_hours       = :new.est_hours,
           actual_hours    = :new.actual_hours,
           cost_amt        = :new.cost_amt,
           due_ts          = :new.due_ts,
           started_ts      = :new.started_ts,
           completed_ts    = :new.completed_ts,
           updated_ts      = systimestamp,
           updated_by      = :new.updated_by
     where action_id       = :old.action_id;
end;
/


--------------------------------------------------------------------------------
-- Activity: INSERT
--------------------------------------------------------------------------------
create or replace trigger trg_vw_vehicle_activity_ioi
    instead of insert on vw_vehicle_activity
declare
    l_activity_id number;
begin
    -- >>> EDIT: your sequence.
    l_activity_id := nvl(:new.activity_id, vehicle_activity_seq.nextval);

    -- >>> EDIT: your activity table and columns.
    insert into vehicle_activity (
        activity_id,
        vehicle_id,
        activity_ts,
        activity_type_code,
        activity_type_name,
        activity_desc,
        from_status_code,
        to_status_code,
        work_area_code,
        actor,
        actor_name,
        source_system,
        duration_mins,
        ref_type,
        ref_id
    ) values (
        l_activity_id,
        :new.vehicle_id,
        nvl(:new.activity_ts, systimestamp),
        upper(:new.activity_type_code),
        :new.activity_type_name,
        :new.activity_desc,
        :new.from_status_code,
        :new.to_status_code,
        :new.work_area_code,
        :new.actor,
        :new.actor_name,
        nvl(:new.source_system, 'VEHICLE_ACTIVITY_API'),
        :new.duration_mins,
        :new.ref_type,
        :new.ref_id
    );

    pkg_vehicle_activity.g_last_activity_id := l_activity_id;
end;
/
