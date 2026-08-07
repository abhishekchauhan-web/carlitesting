--------------------------------------------------------------------------------
-- 04_pkg_vehicle_activity.pkb
--------------------------------------------------------------------------------

create or replace package body pkg_vehicle_activity as

    ----------------------------------------------------------------------------
    -- Error codes. The ORDS handlers translate these into HTTP statuses.
    ----------------------------------------------------------------------------
    ec_no_vehicle  constant pls_integer := -20001;  -- 404
    ec_no_action   constant pls_integer := -20002;  -- 404
    ec_bad_status  constant pls_integer := -20003;  -- 400
    ec_required    constant pls_integer := -20004;  -- 400
    ec_bad_date    constant pls_integer := -20005;  -- 400

    ----------------------------------------------------------------------------
    -- Private helpers
    ----------------------------------------------------------------------------

    -- Keep a caller-supplied page size inside sane bounds.
    function clamp_limit (
        p_limit in number
    ) return number is
    begin
        return least(greatest(nvl(p_limit, 25), 1), gc_max_limit);
    end clamp_limit;


    function clamp_offset (
        p_offset in number
    ) return number is
    begin
        return greatest(nvl(p_offset, 0), 0);
    end clamp_offset;


    -- Parse the handful of timestamp shapes a REST or APEX caller might send.
    function to_ts (
        p_val in varchar2
    ) return timestamp is
        type t_formats is varray(6) of varchar2(40);
        l_formats t_formats := t_formats(
            'YYYY-MM-DD HH24:MI:SS.FF',
            'YYYY-MM-DD HH24:MI:SS',
            'YYYY-MM-DD HH24:MI',
            'YYYY-MM-DD',
            'MM/DD/YYYY HH24:MI:SS',
            'MM/DD/YYYY'
        );
        l_val varchar2(64);
    begin
        if trim(p_val) is null then
            return null;
        end if;

        l_val := trim(replace(replace(upper(p_val), 'T', ' '), 'Z', ''));
        -- Drop a trailing UTC offset such as "+05:30"; the value is stored in
        -- database time, which is what every other timestamp here uses.
        l_val := regexp_replace(l_val, '\s*[+-][0-9]{2}:?[0-9]{2}$', '');

        for i in 1 .. l_formats.count loop
            begin
                return to_timestamp(l_val, l_formats(i));
            exception
                when others then
                    null;
            end;
        end loop;

        raise_application_error(ec_bad_date,
            'Unrecognised date/time "' || p_val || '". Use ISO 8601, e.g. 2026-08-07T14:30:00.');
    end to_ts;


    -- Vehicle id or a -20001, for the write paths that must not silently no-op.
    function require_vehicle_id (
        p_key in varchar2
    ) return number is
        l_id number := resolve_vehicle_id(p_key);
    begin
        if l_id is null then
            raise_application_error(ec_no_vehicle,
                'No vehicle found for "' || p_key || '".');
        end if;
        return l_id;
    end require_vehicle_id;


    ----------------------------------------------------------------------------
    -- Lookups
    ----------------------------------------------------------------------------

    function resolve_vehicle_id (
        p_key in varchar2
    ) return number is
        -- A VIN is 17 characters and a stock number is shorter, so anything
        -- longer cannot match. Truncating rather than declaring VARCHAR2(64)
        -- keeps an over-long key from raising ORA-06502 before we can say no.
        l_key varchar2(64) := substr(upper(trim(p_key)), 1, 64);
        l_id  number;
    begin
        if l_key is null then
            return null;
        end if;

        -- An exact stock number wins over a VIN, and a full VIN over a short
        -- one, so a short-VIN collision can never shadow an exact match.
        select vehicle_id
          into l_id
          from (select v.vehicle_id,
                       case when upper(v.stock_no)  = l_key then 1
                            when upper(v.vin)       = l_key then 2
                            else 3
                       end as match_rank
                  from vw_vehicle v
                 where upper(v.stock_no)  = l_key
                    or upper(v.vin)       = l_key
                    or upper(v.short_vin) = l_key
                 order by match_rank, v.vehicle_id)
         where rownum = 1;

        return l_id;
    exception
        when no_data_found then
            return null;
    end resolve_vehicle_id;


    function is_valid_status (
        p_status in varchar2
    ) return boolean is
    begin
        return upper(trim(p_status)) in
               (gc_open, gc_in_progress, gc_blocked, gc_complete, gc_cancelled);
    end is_valid_status;


    ----------------------------------------------------------------------------
    -- Reads
    ----------------------------------------------------------------------------

    function search_vehicles_rc (
        p_search    in varchar2 default null,
        p_status    in varchar2 default null,
        p_work_area in varchar2 default null,
        p_org       in varchar2 default null,
        p_limit     in number   default 25,
        p_offset    in number   default 0
    ) return sys_refcursor is
        l_rc     sys_refcursor;
        l_search varchar2(4000) := '%' || substr(upper(trim(p_search)), 1, 3990) || '%';
        l_limit  number         := clamp_limit(p_limit);
        l_offset number         := clamp_offset(p_offset);
    begin
        open l_rc for
            select v.vehicle_id,
                   v.stock_no,
                   v.vin,
                   v.short_vin,
                   v.model_year,
                   v.make,
                   v.model,
                   v.trim_level,
                   v.ext_color,
                   v.status_code,
                   v.status_name,
                   v.work_area_code,
                   v.work_area_name,
                   v.technician,
                   v.org_code,
                   v.offsite_flag,
                   v.eta_dt,
                   v.days_in_repair,
                   (select count(*)
                      from vw_vehicle_action a
                     where a.vehicle_id = v.vehicle_id
                       and a.action_status in ('OPEN', 'IN_PROGRESS', 'BLOCKED'))
                                            as open_actions,
                   (select count(*)
                      from vw_vehicle_action a
                     where a.vehicle_id = v.vehicle_id)
                                            as total_actions,
                   (select max(e.activity_ts)
                      from vw_vehicle_activity e
                     where e.vehicle_id = v.vehicle_id)
                                            as last_activity_ts,
                   -- Window functions are evaluated before OFFSET/FETCH, so this
                   -- is the full filtered count, not the size of this page.
                   count(*) over ()         as total_rows
              from vw_vehicle v
             where (trim(p_search) is null
                    or upper(v.stock_no)   like l_search
                    or upper(v.vin)        like l_search
                    or upper(v.make)       like l_search
                    or upper(v.model)      like l_search
                    or upper(v.technician) like l_search)
               and (trim(p_status) is null
                    or instr(',' || upper(p_status) || ',',
                             ',' || upper(v.status_code) || ',') > 0)
               and (trim(p_work_area) is null
                    or instr(',' || upper(p_work_area) || ',',
                             ',' || upper(v.work_area_code) || ',') > 0)
               and (trim(p_org) is null or upper(v.org_code) = upper(trim(p_org)))
             order by v.stock_no
            offset l_offset rows fetch next l_limit rows only;

        return l_rc;
    end search_vehicles_rc;


    function vehicle_rc (
        p_key in varchar2
    ) return sys_refcursor is
        l_rc sys_refcursor;
        l_id number := resolve_vehicle_id(p_key);
    begin
        open l_rc for
            select v.vehicle_id,
                   v.stock_no,
                   v.vin,
                   v.short_vin,
                   v.model_year,
                   v.make,
                   v.model,
                   v.trim_level,
                   v.ext_color,
                   v.int_color,
                   v.status_code,
                   v.status_name,
                   v.work_area_code,
                   v.work_area_name,
                   v.recon_wflow,
                   v.technician,
                   v.org_code,
                   v.location_code,
                   v.offsite_flag,
                   v.eta_dt,
                   v.days_in_repair,
                   v.acquired_dt
              from vw_vehicle v
             where v.vehicle_id = l_id;

        return l_rc;
    end vehicle_rc;


    function activity_rc (
        p_key       in varchar2,
        p_type      in varchar2 default null,
        p_actor     in varchar2 default null,
        p_date_from in varchar2 default null,
        p_date_to   in varchar2 default null,
        p_search    in varchar2 default null,
        p_limit     in number   default 100,
        p_offset    in number   default 0
    ) return sys_refcursor is
        l_rc     sys_refcursor;
        l_id     number         := resolve_vehicle_id(p_key);
        l_from   timestamp      := to_ts(p_date_from);
        l_to     timestamp      := to_ts(p_date_to);
        l_search varchar2(4000) := '%' || substr(upper(trim(p_search)), 1, 3990) || '%';
        l_limit  number         := clamp_limit(p_limit);
        l_offset number         := clamp_offset(p_offset);
        l_to_excl varchar2(1)   := 'N';
    begin
        -- A bare date as the upper bound means "through the end of that day",
        -- so shift to the next midnight and compare exclusively.
        if l_to is not null and length(trim(p_date_to)) <= 10 then
            l_to      := l_to + interval '1' day;
            l_to_excl := 'Y';
        end if;

        open l_rc for
            select a.activity_id,
                   a.vehicle_id,
                   a.activity_ts,
                   a.activity_type_code,
                   a.activity_type_name,
                   a.activity_desc,
                   a.from_status_code,
                   a.to_status_code,
                   a.work_area_code,
                   a.actor,
                   a.actor_name,
                   a.source_system,
                   a.duration_mins,
                   a.ref_type,
                   a.ref_id,
                   count(*) over () as total_rows
              from vw_vehicle_activity a
             where a.vehicle_id = l_id
               and (trim(p_type) is null
                    or instr(',' || upper(p_type) || ',',
                             ',' || upper(a.activity_type_code) || ',') > 0)
               and (trim(p_actor) is null or upper(a.actor) = upper(trim(p_actor)))
               and (l_from is null or a.activity_ts >= l_from)
               and (l_to   is null
                    or (l_to_excl = 'Y' and a.activity_ts <  l_to)
                    or (l_to_excl = 'N' and a.activity_ts <= l_to))
               and (trim(p_search) is null
                    or upper(a.activity_desc)      like l_search
                    or upper(a.activity_type_name) like l_search)
             order by a.activity_ts desc, a.activity_id desc
            offset l_offset rows fetch next l_limit rows only;

        return l_rc;
    end activity_rc;


    function actions_rc (
        p_key         in varchar2,
        p_status      in varchar2 default null,
        p_action_code in varchar2 default null,
        p_assigned_to in varchar2 default null,
        p_open_only   in varchar2 default 'N',
        p_limit       in number   default 100,
        p_offset      in number   default 0
    ) return sys_refcursor is
        l_rc     sys_refcursor;
        l_id     number := resolve_vehicle_id(p_key);
        l_open   varchar2(1) := case when upper(trim(p_open_only)) in ('Y', 'TRUE', '1')
                                     then 'Y' else 'N' end;
        l_limit  number := clamp_limit(p_limit);
        l_offset number := clamp_offset(p_offset);
    begin
        open l_rc for
            select a.action_id,
                   a.vehicle_id,
                   a.action_code,
                   a.action_name,
                   a.action_category,
                   a.action_status,
                   a.priority,
                   a.assigned_to,
                   a.notes,
                   a.est_hours,
                   a.actual_hours,
                   a.cost_amt,
                   a.due_ts,
                   a.started_ts,
                   a.completed_ts,
                   a.created_ts,
                   a.created_by,
                   a.updated_ts,
                   a.updated_by,
                   case when a.action_status in ('OPEN', 'IN_PROGRESS', 'BLOCKED')
                         and a.due_ts is not null
                         and a.due_ts < systimestamp
                        then 'Y' else 'N'
                   end as overdue_flag,
                   round((cast(nvl(a.completed_ts, systimestamp) as date)
                          - cast(a.created_ts as date)) * 24, 2) as age_hours,
                   count(*) over () as total_rows
              from vw_vehicle_action a
             where a.vehicle_id = l_id
               and (l_open = 'N'
                    or a.action_status in ('OPEN', 'IN_PROGRESS', 'BLOCKED'))
               and (trim(p_status) is null
                    or instr(',' || upper(p_status) || ',',
                             ',' || upper(a.action_status) || ',') > 0)
               and (trim(p_action_code) is null
                    or instr(',' || upper(p_action_code) || ',',
                             ',' || upper(a.action_code) || ',') > 0)
               and (trim(p_assigned_to) is null
                    or upper(a.assigned_to) = upper(trim(p_assigned_to)))
             order by case a.action_status
                        when 'IN_PROGRESS' then 1
                        when 'BLOCKED'     then 2
                        when 'OPEN'        then 3
                        when 'COMPLETE'    then 4
                        else 5
                      end,
                      a.priority,
                      a.due_ts nulls last,
                      a.action_id
            offset l_offset rows fetch next l_limit rows only;

        return l_rc;
    end actions_rc;


    function action_rc (
        p_key       in varchar2,
        p_action_id in number
    ) return sys_refcursor is
        l_rc sys_refcursor;
        l_id number := resolve_vehicle_id(p_key);
    begin
        open l_rc for
            select a.action_id,
                   a.vehicle_id,
                   a.action_code,
                   a.action_name,
                   a.action_category,
                   a.action_status,
                   a.priority,
                   a.assigned_to,
                   a.notes,
                   a.est_hours,
                   a.actual_hours,
                   a.cost_amt,
                   a.due_ts,
                   a.started_ts,
                   a.completed_ts,
                   a.created_ts,
                   a.created_by,
                   a.updated_ts,
                   a.updated_by
              from vw_vehicle_action a
             where a.vehicle_id = l_id
               and a.action_id  = p_action_id;

        return l_rc;
    end action_rc;


    function summary_rc (
        p_key in varchar2
    ) return sys_refcursor is
        l_rc sys_refcursor;
        l_id number := resolve_vehicle_id(p_key);
    begin
        open l_rc for
            select v.vehicle_id,
                   v.stock_no,
                   v.vin,
                   v.model_year,
                   v.make,
                   v.model,
                   v.status_code,
                   v.status_name,
                   v.work_area_code,
                   v.technician,
                   v.days_in_repair,
                   nvl(act.total_actions, 0)    as total_actions,
                   nvl(act.open_actions, 0)     as open_actions,
                   nvl(act.in_progress, 0)      as in_progress_actions,
                   nvl(act.blocked, 0)          as blocked_actions,
                   nvl(act.completed, 0)        as completed_actions,
                   nvl(act.cancelled, 0)        as cancelled_actions,
                   nvl(act.overdue, 0)          as overdue_actions,
                   act.next_due_ts,
                   act.total_est_hours,
                   act.total_actual_hours,
                   nvl(evt.activity_count, 0)   as activity_count,
                   evt.first_activity_ts,
                   evt.last_activity_ts,
                   evt.last_activity_type,
                   evt.last_activity_desc,
                   evt.last_actor
              from vw_vehicle v
              left join (select a.vehicle_id,
                                count(*)                                    as total_actions,
                                count(case when a.action_status in ('OPEN', 'IN_PROGRESS', 'BLOCKED')
                                           then 1 end)                      as open_actions,
                                count(case when a.action_status = 'IN_PROGRESS' then 1 end) as in_progress,
                                count(case when a.action_status = 'BLOCKED'     then 1 end) as blocked,
                                count(case when a.action_status = 'COMPLETE'    then 1 end) as completed,
                                count(case when a.action_status = 'CANCELLED'   then 1 end) as cancelled,
                                count(case when a.action_status in ('OPEN', 'IN_PROGRESS', 'BLOCKED')
                                            and a.due_ts < systimestamp
                                           then 1 end)                      as overdue,
                                min(case when a.action_status in ('OPEN', 'IN_PROGRESS', 'BLOCKED')
                                         then a.due_ts end)                 as next_due_ts,
                                sum(a.est_hours)                            as total_est_hours,
                                sum(a.actual_hours)                         as total_actual_hours
                           from vw_vehicle_action a
                          where a.vehicle_id = l_id
                          group by a.vehicle_id) act
                on act.vehicle_id = v.vehicle_id
              left join (select e.vehicle_id,
                                count(*)              as activity_count,
                                min(e.activity_ts)    as first_activity_ts,
                                max(e.activity_ts)    as last_activity_ts,
                                max(e.activity_type_code)
                                    keep (dense_rank last order by e.activity_ts, e.activity_id)
                                                      as last_activity_type,
                                max(e.activity_desc)
                                    keep (dense_rank last order by e.activity_ts, e.activity_id)
                                                      as last_activity_desc,
                                max(e.actor)
                                    keep (dense_rank last order by e.activity_ts, e.activity_id)
                                                      as last_actor
                           from vw_vehicle_activity e
                          where e.vehicle_id = l_id
                          group by e.vehicle_id) evt
                on evt.vehicle_id = v.vehicle_id
             where v.vehicle_id = l_id;

        return l_rc;
    end summary_rc;


    function lookup_rc (
        p_list in varchar2
    ) return sys_refcursor is
        l_rc   sys_refcursor;
        l_list varchar2(30) := upper(trim(p_list));
    begin
        -- Every branch projects CODE, NAME, CATEGORY with the same types so a
        -- client can bind any list to the same dropdown component. The explicit
        -- CASTs stop an untyped NULL from producing a CHAR(0) category column.
        if l_list = 'ACTIVITY_TYPE' then
            open l_rc for
                select type_code as code,
                       type_name as name,
                       cast(null as varchar2(60)) as category
                  from vw_activity_type
                 order by type_name;

        elsif l_list = 'ACTION_TYPE' then
            open l_rc for
                select action_code as code, action_name as name, action_category as category
                  from vw_action_type
                 order by action_category nulls last, action_name;

        elsif l_list = 'ACTION_STATUS' then
            open l_rc for
                select gc_open        as code,
                       'Open'         as name,
                       cast(null as varchar2(60)) as category from dual union all
                select gc_in_progress, 'In Progress', cast(null as varchar2(60)) from dual union all
                select gc_blocked,     'Blocked',     cast(null as varchar2(60)) from dual union all
                select gc_complete,    'Complete',    cast(null as varchar2(60)) from dual union all
                select gc_cancelled,   'Cancelled',   cast(null as varchar2(60)) from dual;

        elsif l_list = 'WORK_AREA' then
            open l_rc for
                select distinct v.work_area_code as code,
                       nvl(v.work_area_name, v.work_area_code) as name,
                       cast(null as varchar2(60)) as category
                  from vw_vehicle v
                 where v.work_area_code is not null
                 order by 2;

        elsif l_list = 'TECHNICIAN' then
            open l_rc for
                -- Same expression for code and name so DISTINCT cannot emit two
                -- rows for one technician. Matching on ASSIGNED_TO is
                -- case-insensitive, so the display casing is safe to keep.
                select distinct trim(v.technician) as code,
                       trim(v.technician) as name,
                       cast(null as varchar2(60)) as category
                  from vw_vehicle v
                 where trim(v.technician) is not null
                 order by 1;

        else
            raise_application_error(ec_required,
                'Unknown lookup list "' || p_list || '". Valid values: ACTIVITY_TYPE, '
                || 'ACTION_TYPE, ACTION_STATUS, WORK_AREA, TECHNICIAN.');
        end if;

        return l_rc;
    end lookup_rc;


    ----------------------------------------------------------------------------
    -- Writes
    ----------------------------------------------------------------------------

    procedure create_action (
        p_key         in  varchar2,
        p_action_code in  varchar2,
        p_action_name in  varchar2 default null,
        p_category    in  varchar2 default null,
        p_priority    in  number   default 3,
        p_assigned_to in  varchar2 default null,
        p_due_ts      in  varchar2 default null,
        p_est_hours   in  number   default null,
        p_notes       in  varchar2 default null,
        p_actor       in  varchar2 default null,
        p_action_id   out number
    ) is
        l_vehicle_id number := require_vehicle_id(p_key);
        l_actor      varchar2(128) := nvl(trim(p_actor), user);
        l_dummy      number;
    begin
        if trim(p_action_code) is null then
            raise_application_error(ec_required, 'actionCode is required.');
        end if;

        g_last_action_id := null;

        insert into vw_vehicle_action (
            action_id, vehicle_id, action_code, action_name, action_category,
            action_status, priority, assigned_to, notes, est_hours, due_ts,
            created_ts, created_by
        ) values (
            null, l_vehicle_id, upper(trim(p_action_code)),
            nvl(p_action_name, initcap(replace(trim(p_action_code), '_', ' '))),
            p_category, gc_open, nvl(p_priority, 3), p_assigned_to, p_notes,
            p_est_hours, to_ts(p_due_ts), systimestamp, l_actor
        );

        p_action_id := g_last_action_id;

        log_activity(
            p_key         => p_key,
            p_type_code   => 'ACTION_CREATED',
            p_description => 'Action ' || upper(trim(p_action_code))
                             || ' raised' || case when p_assigned_to is not null
                                                  then ' for ' || p_assigned_to end,
            p_type_name   => 'Action Created',
            p_actor       => l_actor,
            p_ref_type    => 'ACTION',
            p_ref_id      => to_char(p_action_id),
            p_activity_id => l_dummy
        );
    end create_action;


    procedure update_action (
        p_key          in  varchar2,
        p_action_id    in  number,
        p_status       in  varchar2 default null,
        p_priority     in  number   default null,
        p_assigned_to  in  varchar2 default null,
        p_due_ts       in  varchar2 default null,
        p_est_hours    in  number   default null,
        p_actual_hours in  number   default null,
        p_notes        in  varchar2 default null,
        p_actor        in  varchar2 default null,
        p_rows         out number
    ) is
        l_vehicle_id number        := require_vehicle_id(p_key);
        l_actor      varchar2(128) := nvl(trim(p_actor), user);
        l_status     varchar2(30)  := upper(trim(p_status));
        l_cur        vw_vehicle_action%rowtype;
        l_started    timestamp;
        l_completed  timestamp;
        l_dummy      number;
    begin
        if l_status is not null and not is_valid_status(l_status) then
            raise_application_error(ec_bad_status,
                'Invalid status "' || p_status || '". Valid values: OPEN, IN_PROGRESS, '
                || 'BLOCKED, COMPLETE, CANCELLED.');
        end if;

        begin
            select *
              into l_cur
              from vw_vehicle_action
             where vehicle_id = l_vehicle_id
               and action_id  = p_action_id;
        exception
            when no_data_found then
                raise_application_error(ec_no_action,
                    'Action ' || p_action_id || ' does not belong to vehicle "' || p_key || '".');
        end;

        -- Stamp the lifecycle timestamps the first time each transition happens.
        l_started   := l_cur.started_ts;
        l_completed := l_cur.completed_ts;

        if l_status in (gc_complete, gc_cancelled) then
            l_completed := nvl(l_completed, systimestamp);
            l_started   := nvl(l_started, systimestamp);
        elsif l_status in (gc_open, gc_in_progress, gc_blocked) then
            -- Moving back to live work clears any completion stamp.
            l_completed := null;
            if l_status = gc_in_progress then
                l_started := nvl(l_started, systimestamp);
            end if;
        end if;

        update vw_vehicle_action
           set action_code     = l_cur.action_code,
               action_name     = l_cur.action_name,
               action_category = l_cur.action_category,
               action_status   = nvl(l_status, l_cur.action_status),
               priority        = nvl(p_priority, l_cur.priority),
               assigned_to     = nvl(p_assigned_to, l_cur.assigned_to),
               notes           = nvl(p_notes, l_cur.notes),
               est_hours       = nvl(p_est_hours, l_cur.est_hours),
               actual_hours    = nvl(p_actual_hours, l_cur.actual_hours),
               cost_amt        = l_cur.cost_amt,
               due_ts          = nvl(to_ts(p_due_ts), l_cur.due_ts),
               started_ts      = l_started,
               completed_ts    = l_completed,
               updated_by      = l_actor
         where action_id = p_action_id;

        p_rows := sql%rowcount;

        if l_status is not null and l_status != l_cur.action_status then
            log_activity(
                p_key         => p_key,
                p_type_code   => 'ACTION_STATUS_CHANGED',
                p_description => 'Action ' || l_cur.action_code || ' moved from '
                                 || l_cur.action_status || ' to ' || l_status,
                p_type_name   => 'Action Status Changed',
                p_from_status => l_cur.action_status,
                p_to_status   => l_status,
                p_actor       => l_actor,
                p_ref_type    => 'ACTION',
                p_ref_id      => to_char(p_action_id),
                p_activity_id => l_dummy
            );
        end if;
    end update_action;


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
    ) is
        l_vehicle_id number;
    begin
        p_activity_id := null;

        if not g_write_activity then
            return;
        end if;

        if trim(p_type_code) is null then
            raise_application_error(ec_required, 'activityTypeCode is required.');
        end if;

        l_vehicle_id     := require_vehicle_id(p_key);
        g_last_activity_id := null;

        insert into vw_vehicle_activity (
            activity_id, vehicle_id, activity_ts, activity_type_code,
            activity_type_name, activity_desc, from_status_code, to_status_code,
            work_area_code, actor, source_system, duration_mins, ref_type, ref_id
        ) values (
            null, l_vehicle_id, systimestamp, upper(trim(p_type_code)),
            nvl(p_type_name, initcap(replace(trim(p_type_code), '_', ' '))),
            p_description, p_from_status, p_to_status, p_work_area,
            nvl(trim(p_actor), user), 'VEHICLE_ACTIVITY_API', p_duration,
            p_ref_type, p_ref_id
        );

        p_activity_id := g_last_activity_id;
    end log_activity;

end pkg_vehicle_activity;
/
show errors
