# Vehicle Activity — APEX application build guide

Everything needed to build the app in the APEX builder: shared components, then
five pages, with the exact SQL and PL/SQL for every region and process.

**Why a build guide and not an `f100.sql` export.** An APEX application export is
machine-generated, tens of thousands of lines long, and pinned to one APEX
version and workspace/application id — a hand-written one would not import
cleanly into your instance. Building from this guide takes about an hour and
leaves you with an app that matches your APEX version and theme.

## Where the logic lives

| Concern                          | Lives in                                            |
| -------------------------------- | --------------------------------------------------- |
| Reads for REST clients           | `PKG_VEHICLE_ACTIVITY` ref-cursor functions          |
| Reads for APEX regions           | SQL against `VW_*` (below) — APEX regions need SQL text, not a ref cursor |
| All writes, REST **and** APEX    | `PKG_VEHICLE_ACTIVITY.CREATE_ACTION` / `UPDATE_ACTION` / `LOG_ACTIVITY` |
| Your table and column names      | `db/01_adapter_views.sql` and `db/03_adapter_triggers.sql` only |

Both read paths go through the same canonical views, so the API and the UI can
never disagree about what a vehicle's activity is. Writes have exactly one
implementation, so status stamping and activity logging happen identically
whether the change came from a REST call or a button click.

---

## 0. Prerequisites

1. `db/00_install.sql` has run and reports no invalid objects.
2. The APEX application's **parsing schema** is the schema that owns
   `PKG_VEHICLE_ACTIVITY`. If it is a different schema, grant it first:

   ```sql
   grant execute on pkg_vehicle_activity to <APEX_PARSING_SCHEMA>;
   grant select  on vw_vehicle           to <APEX_PARSING_SCHEMA>;
   grant select  on vw_vehicle_activity  to <APEX_PARSING_SCHEMA>;
   grant select  on vw_vehicle_action    to <APEX_PARSING_SCHEMA>;
   grant select  on vw_activity_type     to <APEX_PARSING_SCHEMA>;
   grant select  on vw_action_type       to <APEX_PARSING_SCHEMA>;
   ```

   and create synonyms in the parsing schema so the SQL below works unqualified.

## 1. Create the application

**App Builder → Create → New Application**

| Setting          | Value                          |
| ---------------- | ------------------------------ |
| Name             | Vehicle Activity               |
| Appearance       | Redwood Light                  |
| Navigation       | Side menu                      |
| Features         | Access Control, Activity Reporting |

Delete the generated sample pages; the pages below replace them.

---

## 2. Shared components

### 2.1 List of Values

Create each as **Shared Components → Lists of Values → Dynamic**.

**`LOV_ACTION_STATUS`** — **Static**, five entries:

| Display value | Return value  |
| ------------- | ------------- |
| Open          | `OPEN`        |
| In Progress   | `IN_PROGRESS` |
| Blocked       | `BLOCKED`     |
| Complete      | `COMPLETE`    |
| Cancelled     | `CANCELLED`   |

These are the same five statuses `PKG_VEHICLE_ACTIVITY.IS_VALID_STATUS` accepts,
so the LOV cannot offer a value the API would reject. If you add a status, add
it in the package constants, the adapter view's `CASE`, and here.

**`LOV_ACTION_TYPE`**

```sql
select action_name || nvl2(action_category, ' (' || action_category || ')', '')
           as display_value,
       action_code as return_value
  from vw_action_type
 order by action_category nulls last, action_name
```

**`LOV_ACTIVITY_TYPE`**

```sql
select type_name as display_value, type_code as return_value
  from vw_activity_type
 order by type_name
```

**`LOV_WORK_AREA`**

```sql
select distinct nvl(work_area_name, work_area_code) as display_value,
       work_area_code as return_value
  from vw_vehicle
 where work_area_code is not null
 order by 1
```

**`LOV_TECHNICIAN`**

```sql
select distinct technician as display_value,
       technician as return_value
  from vw_vehicle
 where trim(technician) is not null
 order by 1
```

**`LOV_VEHICLE_STATUS`**

```sql
select distinct nvl(status_name, status_code) as display_value,
       status_code as return_value
  from vw_vehicle
 where status_code is not null
 order by 1
```

### 2.2 Application items

| Name              | Scope       | Purpose                                      |
| ----------------- | ----------- | -------------------------------------------- |
| `G_CURRENT_USER`  | Application | Set once, used as the actor on every write   |

**Application Process** `SET_CURRENT_USER`, point *On New Instance (New Session)*:

```sql
begin
    :G_CURRENT_USER := coalesce(:APP_USER, v('APP_USER'), user);
end;
```

### 2.3 Authorization schemes

Create two, both of type **Is In Role or Group**, or map to your own scheme:

| Name                     | Grants                                            |
| ------------------------ | ------------------------------------------------- |
| `VEHICLE_ACTIVITY_VIEW`  | can open pages 1, 2, 5                            |
| `VEHICLE_ACTIVITY_EDIT`  | can see the Add Action / Log Activity buttons and pages 3, 4 |

Set `VEHICLE_ACTIVITY_EDIT` on the buttons and on pages 3 and 4 so a read-only
user cannot reach the modal by URL.

---

## 3. Page 1 — Vehicle Search

**Create Page → Report → Interactive Report**, name *Vehicle Search*, alias
`VEHICLE-SEARCH`, page number **1**, set as the home page.

### 3.1 Page items (region *Filters*, template **Filter Set**, 4 columns)

| Item              | Type            | Label      | Settings                                             |
| ----------------- | --------------- | ---------- | ---------------------------------------------------- |
| `P1_SEARCH`       | Text Field      | Search     | Placeholder `Stock #, VIN, make, model, technician`  |
| `P1_STATUS`       | Popup LOV       | Status     | `LOV_VEHICLE_STATUS`, **Multiple Values** = On, separator `,` |
| `P1_WORK_AREA`    | Popup LOV       | Work Area  | `LOV_WORK_AREA`, **Multiple Values** = On, separator `,` |
| `P1_OPEN_ONLY`    | Switch          | Open work only | Off = `N`, On = `Y`, default `N`                 |

Add a **Search** button (`Position: Next`, Action: *Submit Page*) and set each
item's *Page Action on Selection* to **Submit Page** if you prefer live filtering.

### 3.2 Report source (SQL Query)

```sql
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
       nvl(v.status_name, v.status_code)      as status_name,
       v.work_area_code,
       nvl(v.work_area_name,
           v.work_area_code)                  as work_area_name,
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
         where a.vehicle_id = v.vehicle_id
           and a.action_status in ('OPEN', 'IN_PROGRESS', 'BLOCKED')
           and a.due_ts < systimestamp)
                                              as overdue_actions,
       (select max(e.activity_ts)
          from vw_vehicle_activity e
         where e.vehicle_id = v.vehicle_id)   as last_activity_ts
  from vw_vehicle v
 where (:P1_SEARCH is null
        or upper(v.stock_no)   like '%' || upper(:P1_SEARCH) || '%'
        or upper(v.vin)        like '%' || upper(:P1_SEARCH) || '%'
        or upper(v.make)       like '%' || upper(:P1_SEARCH) || '%'
        or upper(v.model)      like '%' || upper(:P1_SEARCH) || '%'
        or upper(v.technician) like '%' || upper(:P1_SEARCH) || '%')
   and (:P1_STATUS is null
        or instr(',' || upper(:P1_STATUS) || ',',
                 ',' || upper(v.status_code) || ',') > 0)
   and (:P1_WORK_AREA is null
        or instr(',' || upper(:P1_WORK_AREA) || ',',
                 ',' || upper(v.work_area_code) || ',') > 0)
   and (nvl(:P1_OPEN_ONLY, 'N') = 'N'
        or exists (select 1
                     from vw_vehicle_action a
                    where a.vehicle_id = v.vehicle_id
                      and a.action_status in ('OPEN', 'IN_PROGRESS', 'BLOCKED')))
```

Set **Page Items to Submit** on the region to
`P1_SEARCH,P1_STATUS,P1_WORK_AREA,P1_OPEN_ONLY`.

### 3.3 Column settings

- `STOCK_NO` → **Link**, target Page 2, set `P2_KEY` = `#STOCK_NO#`, clear cache `2`.
- `OPEN_ACTIONS` → *HTML Expression*:
  ```html
  <span class="u-color-{if OVERDUE_ACTIONS/}9{else/}15{endif/}-text u-bold">#OPEN_ACTIONS#</span>
  ```
- `OVERDUE_ACTIONS` → *HTML Expression*, hide when zero:
  ```html
  {if OVERDUE_ACTIONS/}<span class="t-Badge t-Badge--danger">#OVERDUE_ACTIONS# overdue</span>{endif/}
  ```
- `LAST_ACTIVITY_TS` → Format Mask `DD-MON-YYYY HH24:MI`.
- Hide `VEHICLE_ID`, `VIN`, `ORG_CODE` by default; leave them available in the
  IR column picker.

---

## 4. Page 2 — Vehicle Detail

**Create Page → Blank Page**, name *Vehicle Detail*, page number **2**.

### 4.1 Page items

| Item        | Type            | Notes                                        |
| ----------- | --------------- | -------------------------------------------- |
| `P2_KEY`    | Hidden          | stock number / VIN passed from page 1, **Value Protected = Off** (it is set from the URL) |
| `P2_VEHICLE_ID` | Hidden      | resolved on load, used by the child regions  |

### 4.2 Before Header process — resolve and guard

Process type **PL/SQL Code**, name `RESOLVE_VEHICLE`:

```sql
declare
    l_id number;
begin
    l_id := pkg_vehicle_activity.resolve_vehicle_id(:P2_KEY);

    if l_id is null then
        apex_error.add_error(
            p_message          => 'No vehicle found for "' || :P2_KEY || '".',
            p_display_location => apex_error.c_inline_in_notification);
        apex_util.redirect_url(apex_page.get_url(p_page => 1));
    end if;

    :P2_VEHICLE_ID := l_id;
end;
```

`P2_KEY` arrives from the URL, so it must be treated as untrusted input.
`RESOLVE_VEHICLE_ID` only ever binds it into an equality predicate, and every
region below filters on the resolved numeric `P2_VEHICLE_ID` rather than on the
raw string — that is what keeps a crafted `P2_KEY` from reaching any SQL.

### 4.3 Region *Vehicle* — Classic Report, template **Value Attribute Pairs — Column**

```sql
select v.stock_no                             as "Stock #",
       v.model_year || ' ' || v.make
         || ' ' || v.model
         || nvl2(v.trim_level, ' ' || v.trim_level, '')
                                              as "Vehicle",
       v.vin                                  as "VIN",
       v.ext_color                            as "Exterior",
       nvl(v.status_name, v.status_code)      as "Status",
       nvl(v.work_area_name, v.work_area_code) as "Work Area",
       nvl(v.technician, '--')                as "Technician",
       v.recon_wflow                          as "Recon Workflow",
       to_char(v.eta_dt, 'DD-MON-YYYY HH24:MI') as "ETA",
       v.days_in_repair                       as "Days in Repair",
       case v.offsite_flag when 'Y' then 'Yes' else 'No' end as "Offsite"
  from vw_vehicle v
 where v.vehicle_id = :P2_VEHICLE_ID
```

Set the region title to `&P2_KEY.`.

### 4.4 Region *At a glance* — Cards, position **Region Position 01**

Source SQL (one row per badge, unpivoted from the summary rollup):

```sql
with s as (
    select count(*)                                                     as total_actions,
           count(case when action_status in ('OPEN','IN_PROGRESS','BLOCKED') then 1 end) as open_actions,
           count(case when action_status = 'IN_PROGRESS' then 1 end)    as in_progress,
           count(case when action_status = 'BLOCKED'     then 1 end)    as blocked,
           count(case when action_status = 'COMPLETE'    then 1 end)    as completed,
           count(case when action_status in ('OPEN','IN_PROGRESS','BLOCKED')
                       and due_ts < systimestamp then 1 end)            as overdue
      from vw_vehicle_action
     where vehicle_id = :P2_VEHICLE_ID
)
select 'Open'        as card_title, to_char(open_actions) as card_text, 1 as seq,
       case when open_actions  > 0 then 'u-warning'  else 'u-normal'  end as card_class from s
union all
select 'In Progress', to_char(in_progress), 2, 'u-info'    from s
union all
select 'Blocked',     to_char(blocked),     3,
       case when blocked  > 0 then 'u-danger'  else 'u-normal' end from s
union all
select 'Overdue',     to_char(overdue),     4,
       case when overdue  > 0 then 'u-danger'  else 'u-normal' end from s
union all
select 'Completed',   to_char(completed),   5, 'u-success'  from s
 order by 3
```

Card attributes: *Title* = `CARD_TITLE`, *Body* = `CARD_TEXT`,
*CSS Classes* = `&CARD_CLASS.`, Layout **Horizontal (Float)**.

### 4.5 Region *Actions* — Interactive Report

```sql
select a.action_id,
       a.action_code,
       a.action_name,
       a.action_category,
       a.action_status,
       a.priority,
       a.assigned_to,
       a.notes,
       a.est_hours,
       a.actual_hours,
       a.due_ts,
       a.started_ts,
       a.completed_ts,
       a.created_ts,
       a.created_by,
       case when a.action_status in ('OPEN', 'IN_PROGRESS', 'BLOCKED')
             and a.due_ts is not null
             and a.due_ts < systimestamp
            then 'Y' else 'N'
       end                                                    as overdue_flag,
       round((cast(nvl(a.completed_ts, systimestamp) as date)
              - cast(a.created_ts as date)) * 24, 1)          as age_hours
  from vw_vehicle_action a
 where a.vehicle_id = :P2_VEHICLE_ID
   and (:P2_ACTION_STATUS is null
        or instr(',' || :P2_ACTION_STATUS || ',',
                 ',' || a.action_status || ',') > 0)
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
```

Add `P2_ACTION_STATUS` (Popup LOV, `LOV_ACTION_STATUS`, multiple values, in the
region's *Filters* sub-region) and list it under **Page Items to Submit**.

Column settings:

- `ACTION_STATUS` → colour the badge from a `STATUS_CLASS` column rather than
  from template directives, which cannot express a five-way choice. Add to the
  query:
  ```sql
  case a.action_status
    when 'COMPLETE'    then 'success'
    when 'IN_PROGRESS' then 'info'
    when 'BLOCKED'     then 'danger'
    when 'CANCELLED'   then 'muted'
    else 'warning'
  end as status_class
  ```
  then set the column's HTML Expression to
  `<span class="t-Badge t-Badge--#STATUS_CLASS#">#ACTION_STATUS#</span>`
  and hide `STATUS_CLASS`.
- `DUE_TS` → HTML Expression
  `{if OVERDUE_FLAG='Y'/}<strong class="u-color-9-text">#DUE_TS#</strong>{else/}#DUE_TS#{endif/}`
- `ACTION_ID` → Link to page 3, set `P3_KEY` = `&P2_KEY.`, `P3_ACTION_ID` = `#ACTION_ID#`,
  clear cache `3`. Link text `Edit`.
- Format masks: `DUE_TS`, `STARTED_TS`, `COMPLETED_TS`, `CREATED_TS` →
  `DD-MON-YYYY HH24:MI`.

Region buttons:

| Button          | Action                                                   | Authorization           |
| --------------- | -------------------------------------------------------- | ----------------------- |
| `ADD_ACTION`    | Redirect to page 3, `P3_KEY` = `&P2_KEY.`, clear cache 3 | `VEHICLE_ACTIVITY_EDIT` |
| `LOG_ACTIVITY`  | Redirect to page 4, `P4_KEY` = `&P2_KEY.`, clear cache 4 | `VEHICLE_ACTIVITY_EDIT` |

### 4.6 Region *Activity timeline* — Cards

```sql
select e.activity_id,
       e.activity_ts,
       to_char(e.activity_ts, 'DD-MON-YYYY HH24:MI')          as activity_ts_disp,
       nvl(e.activity_type_name, e.activity_type_code)        as activity_type,
       e.activity_type_code,
       e.activity_desc,
       nvl(e.actor_name, e.actor)                             as actor,
       e.work_area_code,
       e.source_system,
       e.duration_mins,
       e.from_status_code,
       e.to_status_code,
       case
         when e.from_status_code is not null and e.to_status_code is not null
           then e.from_status_code || ' -> ' || e.to_status_code
       end                                                    as status_change,
       case upper(e.activity_type_code)
         when 'ACTION_CREATED'         then 'fa-plus-circle'
         when 'ACTION_STATUS_CHANGED'  then 'fa-refresh'
         when 'STATUS_CHANGE'          then 'fa-exchange'
         when 'NOTE'                   then 'fa-comment-o'
         else 'fa-circle-o'
       end                                                    as icon,
       trunc(e.activity_ts)                                   as activity_day
  from vw_vehicle_activity e
 where e.vehicle_id = :P2_VEHICLE_ID
   and (:P2_ACTIVITY_TYPE is null
        or instr(',' || upper(:P2_ACTIVITY_TYPE) || ',',
                 ',' || upper(e.activity_type_code) || ',') > 0)
   and (:P2_DATE_FROM is null
        or e.activity_ts >= to_timestamp(:P2_DATE_FROM, 'YYYY-MM-DD'))
   and (:P2_DATE_TO is null
        or e.activity_ts < to_timestamp(:P2_DATE_TO, 'YYYY-MM-DD') + 1)
 order by e.activity_ts desc, e.activity_id desc
```

Card attributes:

| Attribute      | Value                                        |
| -------------- | -------------------------------------------- |
| Primary Key    | `ACTIVITY_ID`                                |
| Title          | `ACTIVITY_TYPE`                              |
| Subtitle       | `ACTIVITY_TS_DISP`                           |
| Body           | `ACTIVITY_DESC`                              |
| Second Body    | `STATUS_CHANGE`                              |
| Icon Source    | Icon Class column → `ICON`                   |
| Badge          | `ACTOR`                                      |
| Layout         | Vertical (Report)                            |

Filter items in a *Filters* sub-region, all under **Page Items to Submit**:

| Item                 | Type                       | LOV                 |
| -------------------- | -------------------------- | ------------------- |
| `P2_ACTIVITY_TYPE`   | Popup LOV, multiple values | `LOV_ACTIVITY_TYPE` |
| `P2_DATE_FROM`       | Date Picker                | format `YYYY-MM-DD` |
| `P2_DATE_TO`         | Date Picker                | format `YYYY-MM-DD` |

Set both date pickers' *Format Mask* to `YYYY-MM-DD` so the `TO_TIMESTAMP`
above matches. `P2_DATE_TO` compares with `< date + 1`, so the chosen day is
included in full.

### 4.7 Quick status buttons (optional but worth it)

Add an **Ajax Callback** process on page 2 named `SET_ACTION_STATUS`:

```sql
declare
    l_rows number;
begin
    pkg_vehicle_activity.update_action(
        p_key       => apex_application.g_x01,
        p_action_id => to_number(apex_application.g_x02),
        p_status    => apex_application.g_x03,
        p_actor     => :G_CURRENT_USER,
        p_rows      => l_rows
    );
    apex_json.open_object;
    apex_json.write('rows', l_rows);
    apex_json.close_object;
end;
```

Add three buttons to the *Actions* region (`START_SEL`, `BLOCK_SEL`,
`COMPLETE_SEL`), each with a **Dynamic Action → Execute JavaScript Code**:

```js
var region = apex.region("actions");

apex.server.process("SET_ACTION_STATUS", {
    x01: $v("P2_KEY"),
    x02: $v("P2_SELECTED_ACTION_ID"),
    x03: "IN_PROGRESS"          // BLOCKED / COMPLETE on the other two buttons
}, {
    success: function () {
        apex.message.showPageSuccess("Action updated");
        region.refresh();
        apex.region("activity").refresh();
    },
    error: function (xhr) {
        apex.message.clearErrors();
        apex.message.showErrors([{
            type:     apex.message.TYPE.ERROR,
            location: "page",
            message:  xhr.responseText
        }]);
    }
});
```

Give the Actions region the static id `actions` and the timeline region
`activity`. Add a hidden `P2_SELECTED_ACTION_ID` and set it from a link column
in the report. If you prefer multi-row selection, build the Actions region as an
**Interactive Grid** instead and read the selected records with
`region.getSelectedRecords()`.

---

## 5. Page 3 — Add / Edit Action (modal)

**Create Page → Blank Page**, page mode **Modal Dialog**, page number **3**,
title `Action`, authorization `VEHICLE_ACTIVITY_EDIT`.

### 5.1 Items

| Item              | Type        | Label       | Notes                                              |
| ----------------- | ----------- | ----------- | -------------------------------------------------- |
| `P3_KEY`          | Hidden      |             | vehicle key, passed in                             |
| `P3_ACTION_ID`    | Hidden      |             | null = create, populated = edit                    |
| `P3_ACTION_CODE`  | Select List | Action      | `LOV_ACTION_TYPE`, Required, *Display Extra Values* On |
| `P3_ACTION_NAME`  | Text Field  | Description |                                                    |
| `P3_STATUS`       | Select List | Status      | `LOV_ACTION_STATUS`, hidden when `P3_ACTION_ID` is null |
| `P3_PRIORITY`     | Select List | Priority    | Static: 1 Urgent, 2 High, 3 Normal, 4 Low; default `3` |
| `P3_ASSIGNED_TO`  | Popup LOV   | Assigned to | `LOV_TECHNICIAN`, *Display Extra Values* On        |
| `P3_DUE_TS`       | Date Picker | Due         | Format `YYYY-MM-DD HH24:MI`, show time             |
| `P3_EST_HOURS`    | Number      | Est. hours  |                                                    |
| `P3_ACTUAL_HOURS` | Number      | Actual hours| hidden when `P3_ACTION_ID` is null                 |
| `P3_NOTES`        | Textarea    | Notes       | 4000 max                                           |

### 5.2 Before Header process `LOAD_ACTION` (condition: `P3_ACTION_ID` is not null)

```sql
declare
    l_rc  sys_refcursor;
    l_row vw_vehicle_action%rowtype;
begin
    select *
      into l_row
      from vw_vehicle_action
     where action_id = :P3_ACTION_ID
       and vehicle_id = pkg_vehicle_activity.resolve_vehicle_id(:P3_KEY);

    :P3_ACTION_CODE  := l_row.action_code;
    :P3_ACTION_NAME  := l_row.action_name;
    :P3_STATUS       := l_row.action_status;
    :P3_PRIORITY     := l_row.priority;
    :P3_ASSIGNED_TO  := l_row.assigned_to;
    :P3_DUE_TS       := to_char(l_row.due_ts, 'YYYY-MM-DD HH24:MI');
    :P3_EST_HOURS    := l_row.est_hours;
    :P3_ACTUAL_HOURS := l_row.actual_hours;
    :P3_NOTES        := l_row.notes;
exception
    when no_data_found then
        raise_application_error(-20002,
            'Action ' || :P3_ACTION_ID || ' does not belong to ' || :P3_KEY || '.');
end;
```

The join on `RESOLVE_VEHICLE_ID(:P3_KEY)` is what stops someone editing another
vehicle's action by changing `P3_ACTION_ID` in the URL. Keep it.

### 5.3 Buttons

| Button   | Action                | Condition                        |
| -------- | --------------------- | -------------------------------- |
| `CANCEL` | Close Dialog          | —                                |
| `DELETE` | Submit Page, request `CANCEL_ACTION`, confirm | `P3_ACTION_ID` is not null |
| `SAVE`   | Submit Page, request `SAVE`                   | —                  |

There is deliberately no hard delete — `CANCEL_ACTION` sets the status to
`CANCELLED` so the audit trail survives.

### 5.4 Processing

Process `SAVE_ACTION`, **PL/SQL Code**, *When Button Pressed* = `SAVE`:

```sql
declare
    l_id   number;
    l_rows number;
begin
    if :P3_ACTION_ID is null then
        pkg_vehicle_activity.create_action(
            p_key         => :P3_KEY,
            p_action_code => :P3_ACTION_CODE,
            p_action_name => :P3_ACTION_NAME,
            p_priority    => to_number(:P3_PRIORITY),
            p_assigned_to => :P3_ASSIGNED_TO,
            p_due_ts      => :P3_DUE_TS,
            p_est_hours   => to_number(:P3_EST_HOURS),
            p_notes       => :P3_NOTES,
            p_actor       => :G_CURRENT_USER,
            p_action_id   => l_id
        );
        :P3_ACTION_ID := l_id;
        apex_util.set_session_state('P3_SUCCESS_MSG', 'Action created.');
    else
        pkg_vehicle_activity.update_action(
            p_key          => :P3_KEY,
            p_action_id    => :P3_ACTION_ID,
            p_status       => :P3_STATUS,
            p_priority     => to_number(:P3_PRIORITY),
            p_assigned_to  => :P3_ASSIGNED_TO,
            p_due_ts       => :P3_DUE_TS,
            p_est_hours    => to_number(:P3_EST_HOURS),
            p_actual_hours => to_number(:P3_ACTUAL_HOURS),
            p_notes        => :P3_NOTES,
            p_actor        => :G_CURRENT_USER,
            p_rows         => l_rows
        );
        apex_util.set_session_state('P3_SUCCESS_MSG', 'Action updated.');
    end if;
end;
```

Process `CANCEL_ACTION`, *When Button Pressed* = `DELETE`:

```sql
declare
    l_rows number;
begin
    pkg_vehicle_activity.update_action(
        p_key       => :P3_KEY,
        p_action_id => :P3_ACTION_ID,
        p_status    => 'CANCELLED',
        p_actor     => :G_CURRENT_USER,
        p_rows      => l_rows
    );
end;
```

Then a **Close Dialog** process after both (Success message
`&P3_SUCCESS_MSG.`), and on page 2 a **Dialog Closed** dynamic action that
refreshes the `actions` and `activity` regions.

`UPDATE_ACTION` treats a null argument as "leave unchanged", so a partially
filled form never blanks out fields the user did not touch. It also writes the
`ACTION_STATUS_CHANGED` timeline entry itself — do not add a second
`LOG_ACTIVITY` call here or every edit will appear twice.

---

## 6. Page 4 — Log Activity (modal)

Page mode **Modal Dialog**, number **4**, title `Log activity`, authorization
`VEHICLE_ACTIVITY_EDIT`.

| Item                    | Type                      | Notes                                       |
| ----------------------- | ------------------------- | ------------------------------------------- |
| `P4_KEY`                | Hidden                    | vehicle key                                 |
| `P4_ACTIVITY_TYPE_CODE` | Select List               | `LOV_ACTIVITY_TYPE`, *Display Extra Values* On, Required |
| `P4_DESCRIPTION`        | Textarea                  | Required                                    |
| `P4_WORK_AREA`          | Select List               | `LOV_WORK_AREA`                             |
| `P4_DURATION_MINS`      | Number                    | optional                                    |

Process `LOG_ACTIVITY`, *When Button Pressed* = `SAVE`:

```sql
declare
    l_id number;
begin
    pkg_vehicle_activity.log_activity(
        p_key         => :P4_KEY,
        p_type_code   => :P4_ACTIVITY_TYPE_CODE,
        p_description => :P4_DESCRIPTION,
        p_work_area   => :P4_WORK_AREA,
        p_duration    => to_number(:P4_DURATION_MINS),
        p_actor       => :G_CURRENT_USER,
        p_activity_id => l_id
    );

    if l_id is null then
        apex_error.add_error(
            p_message          => 'Activity logging is disabled on this environment.',
            p_display_location => apex_error.c_inline_in_notification);
    end if;
end;
```

`LOG_ACTIVITY` returns a null id rather than raising when
`G_WRITE_ACTIVITY` is false — that is the read-only-history configuration, and
the check above tells the user instead of silently doing nothing.

---

## 7. Page 5 — Activity across all vehicles (optional)

An Interactive Report for supervisors: what happened today, across the yard.

```sql
select v.stock_no,
       v.model_year || ' ' || v.make || ' ' || v.model     as vehicle,
       nvl(v.status_name, v.status_code)                   as vehicle_status,
       e.activity_ts,
       nvl(e.activity_type_name, e.activity_type_code)     as activity_type,
       e.activity_desc,
       nvl(e.actor_name, e.actor)                          as actor,
       e.work_area_code,
       e.duration_mins,
       e.source_system
  from vw_vehicle_activity e
  join vw_vehicle v
    on v.vehicle_id = e.vehicle_id
 where e.activity_ts >= to_timestamp(:P5_DATE_FROM, 'YYYY-MM-DD')
   and e.activity_ts <  to_timestamp(:P5_DATE_TO,   'YYYY-MM-DD') + 1
   and (:P5_ACTOR is null or upper(e.actor) = upper(:P5_ACTOR))
   and (:P5_WORK_AREA is null or e.work_area_code = :P5_WORK_AREA)
 order by e.activity_ts desc
```

Default `P5_DATE_FROM` and `P5_DATE_TO` to
`to_char(sysdate, 'YYYY-MM-DD')` so the page opens on today rather than scanning
the whole history. Both are required — leave the `>=` / `<` predicates
unguarded by `is null` checks on purpose, so the report can never run unbounded.

Link `STOCK_NO` to page 2 with `P2_KEY` = `#STOCK_NO#`.

---

## 8. Navigation

**Shared Components → Navigation Menu**:

| Entry            | Target | Authorization           |
| ---------------- | ------ | ----------------------- |
| Vehicle Search   | Page 1 | `VEHICLE_ACTIVITY_VIEW` |
| Activity Log     | Page 5 | `VEHICLE_ACTIVITY_VIEW` |

Page 2 is reached from page 1, so it does not need a menu entry — set its
breadcrumb parent to page 1.

---

## 9. Smoke test

1. Page 1 loads and the report returns rows with no filters set.
2. Typing a partial stock number filters the report.
3. Clicking a stock number opens page 2 and the header shows that vehicle.
4. **Add Action** → save → the Actions region shows the new row *and* the
   timeline shows an `ACTION_CREATED` entry.
5. Edit the action to `IN_PROGRESS` → `STARTED_TS` populates and an
   `ACTION_STATUS_CHANGED` entry appears.
6. Edit it to `COMPLETE` → `COMPLETED_TS` populates, the badge turns green,
   the *Open* card count drops by one.
7. Open page 2 with `?P2_KEY=NOSUCHSTOCK` → redirected to page 1 with an error,
   no ORA- stack trace on screen.
8. Sign in as a user without `VEHICLE_ACTIVITY_EDIT` → the Add Action and Log
   Activity buttons are gone, and pages 3 and 4 refuse a direct URL.
