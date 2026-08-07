--------------------------------------------------------------------------------
-- 02_pkg_vehicle_activity.pks
--------------------------------------------------------------------------------
-- The API behind both the ORDS endpoints and the APEX pages.
--
-- Read operations return a REF CURSOR so an ORDS "collection feed" handler can
-- stream them straight out as JSON. Write operations are procedures with OUT
-- parameters, which ORDS turns into the JSON response body.
--
-- Nothing in here names one of your tables — it works entirely against the
-- canonical views from 01_adapter_views.sql.
--------------------------------------------------------------------------------

create or replace package pkg_vehicle_activity as

    ----------------------------------------------------------------------------
    -- Canonical action statuses
    ----------------------------------------------------------------------------
    gc_open        constant varchar2(30) := 'OPEN';
    gc_in_progress constant varchar2(30) := 'IN_PROGRESS';
    gc_blocked     constant varchar2(30) := 'BLOCKED';
    gc_complete    constant varchar2(30) := 'COMPLETE';
    gc_cancelled   constant varchar2(30) := 'CANCELLED';

    -- Largest page an API caller may request.
    gc_max_limit   constant pls_integer  := 500;

    ----------------------------------------------------------------------------
    -- Set by the INSTEAD OF triggers so the API can report generated ids.
    ----------------------------------------------------------------------------
    g_last_action_id   number;
    g_last_activity_id number;

    -- FALSE = never write to VW_VEHICLE_ACTIVITY (read-only history feed).
    g_write_activity   boolean := true;

    ----------------------------------------------------------------------------
    -- Lookups
    ----------------------------------------------------------------------------

    -- Resolve a stock number, full VIN or short VIN to a vehicle id.
    -- Returns NULL when nothing matches.
    function resolve_vehicle_id (
        p_key in varchar2
    ) return number;

    -- TRUE when P_STATUS is one of the five canonical statuses.
    function is_valid_status (
        p_status in varchar2
    ) return boolean;

    ----------------------------------------------------------------------------
    -- Reads
    ----------------------------------------------------------------------------

    -- Vehicles matching a free-text term plus optional exact filters.
    -- P_SEARCH matches stock number, VIN, make, model and technician.
    function search_vehicles_rc (
        p_search    in varchar2 default null,
        p_status    in varchar2 default null,   -- comma-separated status codes
        p_work_area in varchar2 default null,   -- comma-separated work areas
        p_org       in varchar2 default null,
        p_limit     in number   default 25,
        p_offset    in number   default 0
    ) return sys_refcursor;

    -- A single vehicle's attributes. Empty cursor when the key is unknown.
    function vehicle_rc (
        p_key in varchar2
    ) return sys_refcursor;

    -- The activity timeline, newest first.
    function activity_rc (
        p_key       in varchar2,
        p_type      in varchar2 default null,   -- comma-separated type codes
        p_actor     in varchar2 default null,
        p_date_from in varchar2 default null,   -- ISO 8601, e.g. 2026-08-01
        p_date_to   in varchar2 default null,
        p_search    in varchar2 default null,   -- matches description
        p_limit     in number   default 100,
        p_offset    in number   default 0
    ) return sys_refcursor;

    -- The actions raised against a vehicle. Open work first, then by priority.
    function actions_rc (
        p_key         in varchar2,
        p_status      in varchar2 default null, -- comma-separated statuses
        p_action_code in varchar2 default null,
        p_assigned_to in varchar2 default null,
        p_open_only   in varchar2 default 'N',
        p_limit       in number   default 100,
        p_offset      in number   default 0
    ) return sys_refcursor;

    -- One action by id, scoped to the vehicle so ids cannot be probed across
    -- vehicles. Empty cursor when the action does not belong to P_KEY.
    function action_rc (
        p_key       in varchar2,
        p_action_id in number
    ) return sys_refcursor;

    -- Single-row rollup: counts by action status, activity totals, last seen.
    function summary_rc (
        p_key in varchar2
    ) return sys_refcursor;

    -- Reference data for dropdowns. P_LIST is 'ACTIVITY_TYPE', 'ACTION_TYPE',
    -- 'ACTION_STATUS', 'WORK_AREA' or 'TECHNICIAN'.
    function lookup_rc (
        p_list in varchar2
    ) return sys_refcursor;

    ----------------------------------------------------------------------------
    -- Writes
    ----------------------------------------------------------------------------

    -- Raise a new action against a vehicle.
    -- P_ACTION_ID returns the generated id; the caller commits.
    procedure create_action (
        p_key         in  varchar2,
        p_action_code in  varchar2,
        p_action_name in  varchar2 default null,
        p_category    in  varchar2 default null,
        p_priority    in  number   default 3,
        p_assigned_to in  varchar2 default null,
        p_due_ts      in  varchar2 default null,   -- ISO 8601
        p_est_hours   in  number   default null,
        p_notes       in  varchar2 default null,
        p_actor       in  varchar2 default null,
        p_action_id   out number
    );

    -- Update an existing action. Every parameter except P_KEY and P_ACTION_ID
    -- is optional; NULL means "leave unchanged". Moving an action to
    -- IN_PROGRESS stamps STARTED_TS, and to COMPLETE stamps COMPLETED_TS.
    procedure update_action (
        p_key         in  varchar2,
        p_action_id   in  number,
        p_status      in  varchar2 default null,
        p_priority    in  number   default null,
        p_assigned_to in  varchar2 default null,
        p_due_ts      in  varchar2 default null,
        p_est_hours   in  number   default null,
        p_actual_hours in number   default null,
        p_notes       in  varchar2 default null,
        p_actor       in  varchar2 default null,
        p_rows        out number
    );

    -- Append a row to the activity timeline. No-op when G_WRITE_ACTIVITY
    -- is FALSE, in which case P_ACTIVITY_ID comes back NULL.
    procedure log_activity (
        p_key         in  varchar2,
        p_type_code   in  varchar2,
        p_description in  varchar2 default null,
        p_type_name   in  varchar2 default null,
        p_from_status in  varchar2 default null,
        p_to_status   in  varchar2 default null,
        p_work_area   in  varchar2 default null,
        p_actor       in  varchar2 default null,
        p_duration    in  number   default null,
        p_ref_type    in  varchar2 default null,
        p_ref_id      in  varchar2 default null,
        p_activity_id out number
    );

end pkg_vehicle_activity;
/
show errors
