--------------------------------------------------------------------------------
-- 02_module_vehicle_activity.sql
--------------------------------------------------------------------------------
-- The REST API. Base URL:
--
--   https://<ords-host>/ords/vehicleapi/vehicle-activity/v1/
--
--   GET    vehicles/                              search vehicles
--   GET    vehicles/{key}                         one vehicle
--   GET    vehicles/{key}/summary                 rollup counts for the header
--   GET    vehicles/{key}/activity                activity timeline
--   POST   vehicles/{key}/activity                append an activity entry
--   GET    vehicles/{key}/actions                 actions raised on the vehicle
--   POST   vehicles/{key}/actions                 raise an action
--   GET    vehicles/{key}/actions/{actionId}      one action
--   PUT    vehicles/{key}/actions/{actionId}      update an action
--   GET    lookups/{list}                         dropdown reference data
--
-- {key} is a stock number, a full VIN or a short (last 8) VIN.
--
-- Every collection response has the shape
--     { "count": <rows in this page>, "items": [ ... ] }
-- and each item carries TOTAL_ROWS, the full filtered count, so a client can
-- page without a second round trip. That mirrors the { vcount, items } shape the
-- existing Repair Portal endpoint returns.
--
-- Handlers are PL/SQL so that PKG_VEHICLE_ACTIVITY stays the single source of
-- truth -- the same functions back the APEX pages. Reads come back through a
-- SYS_REFCURSOR OUT bind, which ORDS renders as a JSON array.
--
-- Run as the API schema owner, after the DB scripts.
--------------------------------------------------------------------------------

set define off
whenever sqlerror exit failure

--------------------------------------------------------------------------------
-- Module
--------------------------------------------------------------------------------
begin
    ords.define_module(
        p_module_name    => 'vehicle.activity',
        p_base_path      => '/vehicle-activity/v1/',
        p_items_per_page => 0,          -- handlers do their own paging
        p_status         => 'PUBLISHED',
        p_comments       => 'Vehicle activity timeline and actions.'
    );
end;
/


--------------------------------------------------------------------------------
-- GET vehicles/
--   ?search=&status=&workArea=&org=&count=&recOffset=
--------------------------------------------------------------------------------
begin
    ords.define_template(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'vehicles/',
        p_comments    => 'Search vehicles by stock number, VIN, make, model or technician.'
    );

    ords.define_handler(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'vehicles/',
        p_method      => 'GET',
        p_source_type => ords.source_type_plsql,
        p_source      => q'[
begin
    :items := pkg_vehicle_activity.search_vehicles_rc(
        p_search    => :search,
        p_status    => :status,
        p_work_area => :workArea,
        p_org       => :org,
        p_limit     => to_number(:count),
        p_offset    => to_number(:recOffset)
    );
    :status_code := 200;
exception
    when others then
        :status_code := 500;
        :error       := sqlerrm;
end;]'
    );

    ords.define_parameter(
        p_module_name        => 'vehicle.activity',
        p_pattern            => 'vehicles/',
        p_method             => 'GET',
        p_name               => 'items',
        p_bind_variable_name => 'items',
        p_source_type        => 'RESPONSE',
        p_param_type         => 'RESOURCE',
        p_access_method      => 'OUT'
    );

    ords.define_parameter(
        p_module_name        => 'vehicle.activity',
        p_pattern            => 'vehicles/',
        p_method             => 'GET',
        p_name               => 'X-APEX-STATUS-CODE',
        p_bind_variable_name => 'status_code',
        p_source_type        => 'HEADER',
        p_param_type         => 'INT',
        p_access_method      => 'OUT'
    );

    ords.define_parameter(
        p_module_name        => 'vehicle.activity',
        p_pattern            => 'vehicles/',
        p_method             => 'GET',
        p_name               => 'error',
        p_bind_variable_name => 'error',
        p_source_type        => 'RESPONSE',
        p_param_type         => 'STRING',
        p_access_method      => 'OUT'
    );
    commit;
end;
/


--------------------------------------------------------------------------------
-- GET vehicles/{key}
--------------------------------------------------------------------------------
begin
    ords.define_template(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'vehicles/:key',
        p_comments    => 'One vehicle, keyed by stock number, full VIN or short VIN.'
    );

    ords.define_handler(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'vehicles/:key',
        p_method      => 'GET',
        p_source_type => ords.source_type_plsql,
        p_source      => q'[
begin
    if pkg_vehicle_activity.resolve_vehicle_id(:key) is null then
        :status_code := 404;
        :error       := 'No vehicle found for "' || :key || '".';
        return;
    end if;
    :items       := pkg_vehicle_activity.vehicle_rc(:key);
    :status_code := 200;
exception
    when others then
        :status_code := 500;
        :error       := sqlerrm;
end;]'
    );

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key',
        p_method => 'GET', p_name => 'items', p_bind_variable_name => 'items',
        p_source_type => 'RESPONSE', p_param_type => 'RESOURCE', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key',
        p_method => 'GET', p_name => 'X-APEX-STATUS-CODE', p_bind_variable_name => 'status_code',
        p_source_type => 'HEADER', p_param_type => 'INT', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key',
        p_method => 'GET', p_name => 'error', p_bind_variable_name => 'error',
        p_source_type => 'RESPONSE', p_param_type => 'STRING', p_access_method => 'OUT');
    commit;
end;
/


--------------------------------------------------------------------------------
-- GET vehicles/{key}/summary
--------------------------------------------------------------------------------
begin
    ords.define_template(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'vehicles/:key/summary',
        p_comments    => 'Action counts, overdue count and last-activity rollup.'
    );

    ords.define_handler(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'vehicles/:key/summary',
        p_method      => 'GET',
        p_source_type => ords.source_type_plsql,
        p_source      => q'[
begin
    if pkg_vehicle_activity.resolve_vehicle_id(:key) is null then
        :status_code := 404;
        :error       := 'No vehicle found for "' || :key || '".';
        return;
    end if;
    :items       := pkg_vehicle_activity.summary_rc(:key);
    :status_code := 200;
exception
    when others then
        :status_code := 500;
        :error       := sqlerrm;
end;]'
    );

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/summary',
        p_method => 'GET', p_name => 'items', p_bind_variable_name => 'items',
        p_source_type => 'RESPONSE', p_param_type => 'RESOURCE', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/summary',
        p_method => 'GET', p_name => 'X-APEX-STATUS-CODE', p_bind_variable_name => 'status_code',
        p_source_type => 'HEADER', p_param_type => 'INT', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/summary',
        p_method => 'GET', p_name => 'error', p_bind_variable_name => 'error',
        p_source_type => 'RESPONSE', p_param_type => 'STRING', p_access_method => 'OUT');
    commit;
end;
/


--------------------------------------------------------------------------------
-- GET  vehicles/{key}/activity
--   ?type=&actor=&dateFrom=&dateTo=&search=&count=&recOffset=
-- POST vehicles/{key}/activity
--   { "activityTypeCode": "...", "description": "...", "workArea": "...",
--     "fromStatus": "...", "toStatus": "...", "actor": "...",
--     "durationMins": 0, "refType": "...", "refId": "..." }
--------------------------------------------------------------------------------
begin
    ords.define_template(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'vehicles/:key/activity',
        p_comments    => 'Activity timeline for a vehicle, newest first.'
    );

    ords.define_handler(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'vehicles/:key/activity',
        p_method      => 'GET',
        p_source_type => ords.source_type_plsql,
        p_source      => q'[
begin
    if pkg_vehicle_activity.resolve_vehicle_id(:key) is null then
        :status_code := 404;
        :error       := 'No vehicle found for "' || :key || '".';
        return;
    end if;
    :items := pkg_vehicle_activity.activity_rc(
        p_key       => :key,
        p_type      => :type,
        p_actor     => :actor,
        p_date_from => :dateFrom,
        p_date_to   => :dateTo,
        p_search    => :search,
        p_limit     => to_number(:count),
        p_offset    => to_number(:recOffset)
    );
    :status_code := 200;
exception
    when others then
        :status_code := case sqlcode when -20005 then 400 else 500 end;
        :error       := sqlerrm;
end;]'
    );

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/activity',
        p_method => 'GET', p_name => 'items', p_bind_variable_name => 'items',
        p_source_type => 'RESPONSE', p_param_type => 'RESOURCE', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/activity',
        p_method => 'GET', p_name => 'X-APEX-STATUS-CODE', p_bind_variable_name => 'status_code',
        p_source_type => 'HEADER', p_param_type => 'INT', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/activity',
        p_method => 'GET', p_name => 'error', p_bind_variable_name => 'error',
        p_source_type => 'RESPONSE', p_param_type => 'STRING', p_access_method => 'OUT');

    ords.define_handler(
        p_module_name  => 'vehicle.activity',
        p_pattern      => 'vehicles/:key/activity',
        p_method       => 'POST',
        p_source_type  => ords.source_type_plsql,
        p_mimes_allowed => 'application/json',
        p_source       => q'[
declare
    l_id number;
begin
    pkg_vehicle_activity.log_activity(
        p_key         => :key,
        p_type_code   => :activityTypeCode,
        p_description => :description,
        p_type_name   => :activityTypeName,
        p_from_status => :fromStatus,
        p_to_status   => :toStatus,
        p_work_area   => :workArea,
        p_actor       => nvl(:actor, :current_user),
        p_duration    => to_number(:durationMins),
        p_ref_type    => :refType,
        p_ref_id      => :refId,
        p_activity_id => l_id
    );
    commit;
    :activity_id := l_id;
    :status_code := case when l_id is null then 202 else 201 end;
exception
    when others then
        rollback;
        :status_code := case sqlcode
                            when -20001 then 404
                            when -20004 then 400
                            when -20005 then 400
                            else 500
                        end;
        :error := sqlerrm;
end;]'
    );

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/activity',
        p_method => 'POST', p_name => 'activity_id', p_bind_variable_name => 'activity_id',
        p_source_type => 'RESPONSE', p_param_type => 'INT', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/activity',
        p_method => 'POST', p_name => 'X-APEX-STATUS-CODE', p_bind_variable_name => 'status_code',
        p_source_type => 'HEADER', p_param_type => 'INT', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/activity',
        p_method => 'POST', p_name => 'error', p_bind_variable_name => 'error',
        p_source_type => 'RESPONSE', p_param_type => 'STRING', p_access_method => 'OUT');
    commit;
end;
/


--------------------------------------------------------------------------------
-- GET  vehicles/{key}/actions
--   ?status=&actionCode=&assignedTo=&openOnly=Y&count=&recOffset=
-- POST vehicles/{key}/actions
--   { "actionCode": "DIAG", "actionName": "...", "category": "...",
--     "priority": 1, "assignedTo": "...", "dueTs": "2026-08-09T17:00:00",
--     "estHours": 1.5, "notes": "..." }
--------------------------------------------------------------------------------
begin
    ords.define_template(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'vehicles/:key/actions',
        p_comments    => 'Actions raised against a vehicle; live work sorted first.'
    );

    ords.define_handler(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'vehicles/:key/actions',
        p_method      => 'GET',
        p_source_type => ords.source_type_plsql,
        p_source      => q'[
begin
    if pkg_vehicle_activity.resolve_vehicle_id(:key) is null then
        :status_code := 404;
        :error       := 'No vehicle found for "' || :key || '".';
        return;
    end if;
    :items := pkg_vehicle_activity.actions_rc(
        p_key         => :key,
        p_status      => :status,
        p_action_code => :actionCode,
        p_assigned_to => :assignedTo,
        p_open_only   => nvl(:openOnly, 'N'),
        p_limit       => to_number(:count),
        p_offset      => to_number(:recOffset)
    );
    :status_code := 200;
exception
    when others then
        :status_code := 500;
        :error       := sqlerrm;
end;]'
    );

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions',
        p_method => 'GET', p_name => 'items', p_bind_variable_name => 'items',
        p_source_type => 'RESPONSE', p_param_type => 'RESOURCE', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions',
        p_method => 'GET', p_name => 'X-APEX-STATUS-CODE', p_bind_variable_name => 'status_code',
        p_source_type => 'HEADER', p_param_type => 'INT', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions',
        p_method => 'GET', p_name => 'error', p_bind_variable_name => 'error',
        p_source_type => 'RESPONSE', p_param_type => 'STRING', p_access_method => 'OUT');

    ords.define_handler(
        p_module_name   => 'vehicle.activity',
        p_pattern       => 'vehicles/:key/actions',
        p_method        => 'POST',
        p_source_type   => ords.source_type_plsql,
        p_mimes_allowed => 'application/json',
        p_source        => q'[
declare
    l_id number;
begin
    pkg_vehicle_activity.create_action(
        p_key         => :key,
        p_action_code => :actionCode,
        p_action_name => :actionName,
        p_category    => :category,
        p_priority    => to_number(:priority),
        p_assigned_to => :assignedTo,
        p_due_ts      => :dueTs,
        p_est_hours   => to_number(:estHours),
        p_notes       => :notes,
        p_actor       => nvl(:actor, :current_user),
        p_action_id   => l_id
    );
    commit;
    :action_id   := l_id;
    :location    := './' || l_id;
    :status_code := 201;
exception
    when others then
        rollback;
        :status_code := case sqlcode
                            when -20001 then 404
                            when -20004 then 400
                            when -20005 then 400
                            else 500
                        end;
        :error := sqlerrm;
end;]'
    );

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions',
        p_method => 'POST', p_name => 'action_id', p_bind_variable_name => 'action_id',
        p_source_type => 'RESPONSE', p_param_type => 'INT', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions',
        p_method => 'POST', p_name => 'Location', p_bind_variable_name => 'location',
        p_source_type => 'HEADER', p_param_type => 'STRING', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions',
        p_method => 'POST', p_name => 'X-APEX-STATUS-CODE', p_bind_variable_name => 'status_code',
        p_source_type => 'HEADER', p_param_type => 'INT', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions',
        p_method => 'POST', p_name => 'error', p_bind_variable_name => 'error',
        p_source_type => 'RESPONSE', p_param_type => 'STRING', p_access_method => 'OUT');
    commit;
end;
/


--------------------------------------------------------------------------------
-- GET vehicles/{key}/actions/{actionId}
-- PUT vehicles/{key}/actions/{actionId}
--   { "status": "IN_PROGRESS", "priority": 1, "assignedTo": "...",
--     "dueTs": "...", "estHours": 2, "actualHours": 1.75, "notes": "..." }
--------------------------------------------------------------------------------
begin
    ords.define_template(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'vehicles/:key/actions/:actionId',
        p_comments    => 'A single action. The action must belong to :key.'
    );

    ords.define_handler(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'vehicles/:key/actions/:actionId',
        p_method      => 'GET',
        p_source_type => ords.source_type_plsql,
        p_source      => q'[
begin
    if pkg_vehicle_activity.resolve_vehicle_id(:key) is null then
        :status_code := 404;
        :error       := 'No vehicle found for "' || :key || '".';
        return;
    end if;
    :items       := pkg_vehicle_activity.action_rc(:key, to_number(:actionId));
    :status_code := 200;
exception
    when others then
        :status_code := 500;
        :error       := sqlerrm;
end;]'
    );

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions/:actionId',
        p_method => 'GET', p_name => 'items', p_bind_variable_name => 'items',
        p_source_type => 'RESPONSE', p_param_type => 'RESOURCE', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions/:actionId',
        p_method => 'GET', p_name => 'X-APEX-STATUS-CODE', p_bind_variable_name => 'status_code',
        p_source_type => 'HEADER', p_param_type => 'INT', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions/:actionId',
        p_method => 'GET', p_name => 'error', p_bind_variable_name => 'error',
        p_source_type => 'RESPONSE', p_param_type => 'STRING', p_access_method => 'OUT');

    ords.define_handler(
        p_module_name   => 'vehicle.activity',
        p_pattern       => 'vehicles/:key/actions/:actionId',
        p_method        => 'PUT',
        p_source_type   => ords.source_type_plsql,
        p_mimes_allowed => 'application/json',
        p_source        => q'[
declare
    l_rows number;
begin
    pkg_vehicle_activity.update_action(
        p_key          => :key,
        p_action_id    => to_number(:actionId),
        p_status       => :status,
        p_priority     => to_number(:priority),
        p_assigned_to  => :assignedTo,
        p_due_ts       => :dueTs,
        p_est_hours    => to_number(:estHours),
        p_actual_hours => to_number(:actualHours),
        p_notes        => :notes,
        p_actor        => nvl(:actor, :current_user),
        p_rows         => l_rows
    );
    commit;
    :rows_updated := l_rows;
    :status_code  := 200;
exception
    when others then
        rollback;
        :status_code := case sqlcode
                            when -20001 then 404
                            when -20002 then 404
                            when -20003 then 400
                            when -20004 then 400
                            when -20005 then 400
                            else 500
                        end;
        :error := sqlerrm;
end;]'
    );

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions/:actionId',
        p_method => 'PUT', p_name => 'rows_updated', p_bind_variable_name => 'rows_updated',
        p_source_type => 'RESPONSE', p_param_type => 'INT', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions/:actionId',
        p_method => 'PUT', p_name => 'X-APEX-STATUS-CODE', p_bind_variable_name => 'status_code',
        p_source_type => 'HEADER', p_param_type => 'INT', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'vehicles/:key/actions/:actionId',
        p_method => 'PUT', p_name => 'error', p_bind_variable_name => 'error',
        p_source_type => 'RESPONSE', p_param_type => 'STRING', p_access_method => 'OUT');
    commit;
end;
/


--------------------------------------------------------------------------------
-- GET lookups/{list}
--   list = ACTIVITY_TYPE | ACTION_TYPE | ACTION_STATUS | WORK_AREA | TECHNICIAN
--------------------------------------------------------------------------------
begin
    ords.define_template(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'lookups/:list',
        p_comments    => 'Reference data for filter dropdowns.'
    );

    ords.define_handler(
        p_module_name => 'vehicle.activity',
        p_pattern     => 'lookups/:list',
        p_method      => 'GET',
        p_source_type => ords.source_type_plsql,
        p_source      => q'[
begin
    :items       := pkg_vehicle_activity.lookup_rc(:list);
    :status_code := 200;
exception
    when others then
        :status_code := case sqlcode when -20004 then 400 else 500 end;
        :error       := sqlerrm;
end;]'
    );

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'lookups/:list',
        p_method => 'GET', p_name => 'items', p_bind_variable_name => 'items',
        p_source_type => 'RESPONSE', p_param_type => 'RESOURCE', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'lookups/:list',
        p_method => 'GET', p_name => 'X-APEX-STATUS-CODE', p_bind_variable_name => 'status_code',
        p_source_type => 'HEADER', p_param_type => 'INT', p_access_method => 'OUT');

    ords.define_parameter(
        p_module_name => 'vehicle.activity', p_pattern => 'lookups/:list',
        p_method => 'GET', p_name => 'error', p_bind_variable_name => 'error',
        p_source_type => 'RESPONSE', p_param_type => 'STRING', p_access_method => 'OUT');
    commit;
end;
/


--------------------------------------------------------------------------------
-- Protect the module
--------------------------------------------------------------------------------
-- Comment this block out while testing from a browser, then re-run it before
-- anyone else can reach the ORDS host.
--------------------------------------------------------------------------------
begin
    ords.set_module_origins_allowed(
        p_module_name => 'vehicle.activity',
        -- >>> EDIT: the origins your APEX / VBCS app is served from.
        p_origins_allowed => ords_types.origins_t('https://apex.example.com')
    );
    commit;
end;
/
