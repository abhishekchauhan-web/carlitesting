--------------------------------------------------------------------------------
-- 05_recommended_indexes.sql
--------------------------------------------------------------------------------
-- Prints the indexes this API wants and nothing else -- creating indexes on
-- tables you own is your call, not an installer's.
--
-- Uncomment and adjust the CREATE INDEX statements once you have swapped the
-- placeholder table names for your own.
--------------------------------------------------------------------------------

set serveroutput on size unlimited

begin
    dbms_output.put_line('');
    dbms_output.put_line('Recommended indexes for the vehicle activity API');
    dbms_output.put_line('-----------------------------------------------');
    dbms_output.put_line('1. VEHICLE (STOCK_NO)          -- resolve_vehicle_id, the hottest path');
    dbms_output.put_line('2. VEHICLE (VIN)               -- resolve by full VIN');
    dbms_output.put_line('3. VEHICLE (SUBSTR(VIN,-8))    -- function-based, resolve by short VIN');
    dbms_output.put_line('4. VEHICLE_ACTIVITY (VEHICLE_ID, ACTIVITY_TS DESC)');
    dbms_output.put_line('                               -- timeline reads, already in sort order');
    dbms_output.put_line('5. VEHICLE_ACTION (VEHICLE_ID, ACTION_STATUS)');
    dbms_output.put_line('                               -- open-action counts on the search page');
    dbms_output.put_line('');
    dbms_output.put_line('The search endpoint does a leading-wildcard LIKE across stock number,');
    dbms_output.put_line('VIN, make, model and technician. No B-tree index helps that. If the');
    dbms_output.put_line('vehicle table is large, add an Oracle Text index and switch the');
    dbms_output.put_line('predicate in SEARCH_VEHICLES_RC to CONTAINS().');
    dbms_output.put_line('');
end;
/

-- >>> EDIT the table names, then uncomment.
--
-- create index veh_stock_no_ix   on vehicle (stock_no);
-- create index veh_vin_ix        on vehicle (vin);
-- create index veh_short_vin_ix  on vehicle (substr(vin, -8));
-- create index veh_act_ts_ix     on vehicle_activity (vehicle_id, activity_ts desc);
-- create index veh_actn_stat_ix  on vehicle_action (vehicle_id, action_status);
