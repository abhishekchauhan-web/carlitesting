--------------------------------------------------------------------------------
-- 01_enable_schema.sql
--------------------------------------------------------------------------------
-- REST-enables the schema that owns PKG_VEHICLE_ACTIVITY and creates the
-- privilege + role that protect the module.
--
-- Run as the API schema owner. On Autonomous Database the schema usually
-- already has ORDS_RUNTIME granted; if ORDS.ENABLE_SCHEMA raises
-- ORA-01031, run the GRANT at the bottom of this file as ADMIN first.
--------------------------------------------------------------------------------

set define off
whenever sqlerror exit failure

begin
    ords.enable_schema(
        p_enabled             => true,
        p_schema              => sys_context('userenv', 'current_schema'),
        -- The path segment that appears after the ORDS base URL, e.g.
        --   https://<host>/ords/vehicleapi/vehicle-activity/v1/vehicles/
        -- >>> EDIT if you want a different alias.
        p_url_mapping_type    => 'BASE_PATH',
        p_url_mapping_pattern => 'vehicleapi',
        p_auto_rest_auth      => false   -- we publish an explicit module instead
    );
    commit;
end;
/


--------------------------------------------------------------------------------
-- Role + privilege
--------------------------------------------------------------------------------
-- NOTE ON GRANULARITY: an ORDS privilege protects URL patterns, not HTTP
-- methods. GET and POST on vehicles/{key}/actions share one path, so a single
-- privilege necessarily covers both. Two roles are still created and both are
-- granted the privilege -- that gives you a distinct principal per integration
-- for auditing and revocation, which is the part you actually need day to day.
--
-- If you need a hard read-only credential, publish a second ORDS module that
-- defines only the GET handlers under a different base path (for example
-- /vehicle-activity-ro/v1/) and protect that one with its own privilege.
--------------------------------------------------------------------------------
begin
    ords.create_role(p_role_name => 'vehicle_activity_reader');
exception
    when others then
        if sqlcode != -20001 then raise; end if;   -- already exists
end;
/

begin
    ords.create_role(p_role_name => 'vehicle_activity_writer');
exception
    when others then
        if sqlcode != -20001 then raise; end if;
end;
/

begin
    -- Patterns are relative to the schema's base path, so they include the
    -- module base path defined in 02_module_vehicle_activity.sql.
    ords.define_privilege(
        p_privilege_name => 'vehicle.activity.access',
        p_roles          => ords_types.roles_t('vehicle_activity_reader',
                                               'vehicle_activity_writer'),
        p_patterns       => ords_types.patterns_t('/vehicle-activity/v1/vehicles/*',
                                                  '/vehicle-activity/v1/lookups/*'),
        p_label          => 'Vehicle Activity',
        p_description    => 'Vehicle attributes, activity timeline and actions.'
    );
    commit;
end;
/


--------------------------------------------------------------------------------
-- OAuth2 clients
--------------------------------------------------------------------------------
-- Client-credentials clients for machine-to-machine callers. Read the generated
-- client_id / client_secret out of USER_ORDS_CLIENTS afterwards and store them
-- in your secret manager -- do not commit them.
--------------------------------------------------------------------------------
begin
    oauth.create_client(
        p_name            => 'vehicle-activity-ui',
        p_grant_type      => 'client_credentials',
        p_owner           => 'Vehicle Activity',
        p_description     => 'APEX / VBCS front end for the vehicle activity app.',
        p_support_email   => 'noreply@example.com',   -- >>> EDIT
        p_privilege_names => 'vehicle.activity.access'
    );
    oauth.grant_client_role('vehicle-activity-ui', 'vehicle_activity_writer');

    oauth.create_client(
        p_name            => 'vehicle-activity-readonly',
        p_grant_type      => 'client_credentials',
        p_owner           => 'Vehicle Activity',
        p_description     => 'Read-only integrations and reporting.',
        p_support_email   => 'noreply@example.com',   -- >>> EDIT
        p_privilege_names => 'vehicle.activity.access'
    );
    oauth.grant_client_role('vehicle-activity-readonly', 'vehicle_activity_reader');
    commit;
end;
/

-- Retrieve the credentials (run manually, do not script into CI logs):
--   select name, client_id, client_secret from user_ords_clients;


--------------------------------------------------------------------------------
-- Run as ADMIN only if ORDS.ENABLE_SCHEMA above failed with ORA-01031.
--------------------------------------------------------------------------------
-- grant ords_runtime_role to <API_SCHEMA>;
-- grant execute on ords to <API_SCHEMA>;
