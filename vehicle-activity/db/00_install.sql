--------------------------------------------------------------------------------
-- 00_install.sql
--------------------------------------------------------------------------------
-- Installs the database layer. Run as the API schema owner from this directory:
--
--   sqlplus <user>/<pw>@<service> @00_install.sql
--   -- or --
--   sql <user>/<pw>@<service>            (SQLcl)
--   SQL> @00_install.sql
--
-- Order matters: the INSTEAD OF triggers reference PKG_VEHICLE_ACTIVITY, so the
-- package specification has to exist before they compile.
--------------------------------------------------------------------------------

set echo off
set feedback on
set serveroutput on size unlimited
whenever sqlerror exit failure

prompt == 1/5  adapter views ================================================
@@01_adapter_views.sql

prompt == 2/5  package specification ========================================
@@02_pkg_vehicle_activity.pks

prompt == 3/5  adapter triggers =============================================
@@03_adapter_triggers.sql

prompt == 4/5  package body ==================================================
@@04_pkg_vehicle_activity.pkb

prompt == 5/5  index advice (prints only, changes nothing) ==================
@@05_recommended_indexes.sql

prompt
prompt == verifying ==========================================================

whenever sqlerror continue

column object_name format a34
column object_type format a14
select object_name, object_type, status
  from user_objects
 where object_name in ('VW_VEHICLE', 'VW_VEHICLE_ACTIVITY', 'VW_VEHICLE_ACTION',
                       'VW_ACTIVITY_TYPE', 'VW_ACTION_TYPE',
                       'PKG_VEHICLE_ACTIVITY',
                       'TRG_VW_VEHICLE_ACTION_IOI', 'TRG_VW_VEHICLE_ACTION_IOU',
                       'TRG_VW_VEHICLE_ACTIVITY_IOI')
 order by object_type, object_name;

select count(*) as invalid_objects
  from user_objects
 where status != 'VALID'
   and object_name like '%VEHICLE%';

prompt
prompt Done. Next: ords/01_enable_schema.sql then ords/02_module_vehicle_activity.sql
