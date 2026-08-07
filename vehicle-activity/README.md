# Vehicle Activity — Oracle APEX / ORDS application

Answers two questions about any vehicle, by stock number or VIN:

- **What has happened to it?** — the activity timeline (status changes, scans,
  inspections, notes), filterable by type, actor and date window.
- **What needs to happen to it?** — the actions raised against it, with status,
  priority, assignee, due date and an overdue flag.

Three layers, each usable on its own:

| Directory  | What it is                                                          |
| ---------- | ------------------------------------------------------------------- |
| `db/`      | Adapter views over **your** tables + `PKG_VEHICLE_ACTIVITY`, the API |
| `ords/`    | The REST module, OAuth2 clients, and a request collection            |
| `apex/`    | Build guide for the five-page APEX application                       |
| `client/`  | `VehicleActivityModule.js` — browser/VBCS/Node client for the API    |

---

## Install

```
db/00_install.sql                    -- as the API schema owner
ords/01_enable_schema.sql            -- as the API schema owner
ords/02_module_vehicle_activity.sql  -- as the API schema owner
apex/APEX_BUILD_GUIDE.md             -- follow in the APEX builder
```

`db/00_install.sql` runs the four scripts in dependency order and prints an
object-status report at the end. It must show `INVALID_OBJECTS 0`.

### The only files you edit

You said you would supply the schema, so everything is written against three
canonical objects and **all** the mapping to your real tables lives in two
files:

- **`db/01_adapter_views.sql`** — `VW_VEHICLE`, `VW_VEHICLE_ACTIVITY`,
  `VW_VEHICLE_ACTION` and two reference lists. Point each `FROM` at your table
  and each column alias at your column.
- **`db/03_adapter_triggers.sql`** — the INSTEAD OF triggers that make those
  views writable, so the app can raise and update actions.

Every spot needing your input is marked `-- >>> EDIT`. Find them all with:

```
grep -rn '>>> EDIT' vehicle-activity/
```

Nothing above the adapter layer names one of your tables. If you rename a column
next quarter, you change one line in one view and the API, the APEX pages and
the JS client all keep working.

### Canonical column contract

`VW_VEHICLE` — `vehicle_id` (numeric PK), `stock_no`, `vin`, `short_vin`,
`model_year`, `make`, `model`, `trim_level`, `ext_color`, `int_color`,
`status_code`, `status_name`, `work_area_code`, `work_area_name`, `recon_wflow`,
`technician`, `org_code`, `location_code`, `offsite_flag`, `eta_dt`,
`days_in_repair`, `acquired_dt`.

`VW_VEHICLE_ACTIVITY` — `activity_id`, `vehicle_id`, `activity_ts`,
`activity_type_code`, `activity_type_name`, `activity_desc`, `from_status_code`,
`to_status_code`, `work_area_code`, `actor`, `actor_name`, `source_system`,
`duration_mins`, `ref_type`, `ref_id`.

`VW_VEHICLE_ACTION` — `action_id`, `vehicle_id`, `action_code`, `action_name`,
`action_category`, `action_status`, `priority`, `assigned_to`, `notes`,
`est_hours`, `actual_hours`, `cost_amt`, `due_ts`, `started_ts`, `completed_ts`,
`created_ts`, `created_by`, `updated_ts`, `updated_by`.

Columns you do not have can stay `CAST(NULL AS ...)` — every layer is null-safe.
The one hard requirement is that `action_status` normalises to exactly five
values: `OPEN`, `IN_PROGRESS`, `BLOCKED`, `COMPLETE`, `CANCELLED`. The adapter
view has a `CASE` for that; extend it for your codes.

---

## The API

Base URL `https://<ords-host>/ords/vehicleapi/vehicle-activity/v1/`.

| Method | Path                             | Purpose                                |
| ------ | -------------------------------- | -------------------------------------- |
| GET    | `vehicles/`                      | search by stock #, VIN, make, model, technician |
| GET    | `vehicles/{key}`                 | one vehicle                            |
| GET    | `vehicles/{key}/summary`         | action counts, overdue, last activity  |
| GET    | `vehicles/{key}/activity`        | timeline, newest first                 |
| POST   | `vehicles/{key}/activity`        | append a timeline entry                |
| GET    | `vehicles/{key}/actions`         | actions, live work sorted first        |
| POST   | `vehicles/{key}/actions`         | raise an action                        |
| GET    | `vehicles/{key}/actions/{id}`    | one action                             |
| PUT    | `vehicles/{key}/actions/{id}`    | update an action (partial)             |
| GET    | `lookups/{list}`                 | dropdown reference data                |

`{key}` is a stock number, a full VIN, or the last 8 of a VIN — an exact stock
number wins over a VIN, and a full VIN over a short one.

Collection responses look like:

```json
{
  "count": 25,
  "items": [ { "ACTION_ID": 1, "ACTION_STATUS": "OPEN", "TOTAL_ROWS": 137 } ]
}
```

which matches the `{ vcount, items }` shape the existing Repair Portal endpoint
returns. `TOTAL_ROWS` is a window function over the full filtered set, so a
client can page without a second count query.

Paging is `?count=` and `?recOffset=`, matching the Repair Portal's parameter
names. `count` is clamped to 1..500.

Multi-value filters take comma-separated codes and are case-insensitive:
`?status=OPEN,IN_PROGRESS`.

`ords/sample_requests.http` exercises every route including the failure cases,
and has the curl equivalent in a comment above each request.

### Status codes

| Code | When                                                              |
| ---- | ----------------------------------------------------------------- |
| 200  | read succeeded (an unknown action id returns `items: []`, not 404) |
| 201  | action or activity created                                        |
| 202  | activity write accepted but suppressed (`G_WRITE_ACTIVITY` is off) |
| 400  | invalid status, missing required field, unparseable date          |
| 404  | unknown vehicle key, or an action id that belongs to another vehicle |

The 404-on-cross-vehicle-action case is deliberate: `{key}` scopes every action
lookup, so action ids cannot be probed across vehicles by changing the URL.

### Authorization

`ords/01_enable_schema.sql` creates a privilege plus two OAuth2
client-credentials clients. Read the generated secrets with

```sql
select name, client_id, client_secret from user_ords_clients;
```

and put them in your secret manager — they are not in this repo and should not
be committed.

An ORDS privilege protects URL patterns, not HTTP methods, and `GET` and `POST`
on `vehicles/{key}/actions` share a path — so one privilege necessarily covers
both. Two roles still exist so each integration has its own revocable
credential. For a hard read-only credential, publish a second module containing
only the GET handlers under its own base path; the header comment in
`01_enable_schema.sql` says the same thing next to the code.

---

## Where the logic lives

```
                    ┌─────────────────────────────┐
   REST clients ───►│  ORDS module (PL/SQL only)  │──┐
                    └─────────────────────────────┘  │
                                                     ▼
   APEX writes ────────────────────────────►  PKG_VEHICLE_ACTIVITY
                                                     │
   APEX region SQL ──┐                               │
                     ▼                               ▼
              VW_VEHICLE / VW_VEHICLE_ACTIVITY / VW_VEHICLE_ACTION
                                     │
                                     ▼
                            your tables
```

Writes have exactly one implementation. Raising an action from a REST call and
raising one from the APEX button both go through `CREATE_ACTION`, so both stamp
`CREATED_TS`, both default the status to `OPEN`, and both write the matching
`ACTION_CREATED` row to the timeline.

APEX regions read with plain SQL against the same canonical views rather than
through the package, because an APEX region source has to be SQL text — it
cannot bind a ref cursor. Both read paths hit the same views, so the API and the
UI cannot disagree about what a vehicle's activity is.

### Automatic timeline entries

`UPDATE_ACTION` writes an `ACTION_STATUS_CHANGED` entry itself whenever the
status actually changes, and `CREATE_ACTION` writes `ACTION_CREATED`. Do not add
your own `LOG_ACTIVITY` call alongside them or every change will appear twice.

If your activity table is fed by another system and this app must never write to
it, set `PKG_VEHICLE_ACTIVITY.G_WRITE_ACTIVITY := FALSE` and drop
`TRG_VW_VEHICLE_ACTIVITY_IOI`. `LOG_ACTIVITY` then returns a null id instead of
raising, the API answers 202, and the APEX page tells the user rather than
silently doing nothing.

---

## Client module

`client/VehicleActivityModule.js` is written in the same shape as
`repair-portal/RepairPortalModule.js` but has no VBCS dependency — it loads as
AMD (VBCS), CommonJS (Node), or a plain `<script>` tag that sets
`window.VehicleActivity`.

```js
var api = new VehicleActivity({
  baseUrl:  'https://host/ords/vehicleapi/vehicle-activity/v1',
  getToken: function () { return myTokenCache.get(); }   // called per request
});

var page = await api.loadVehiclePage('1234567');
// page.vehicle, page.summary,
// page.actions / page.actionBuckets.{open,inProgress,blocked,overdue,...}
// page.activity / page.activityByDay  -> [{ day, label: 'Today', items }]
```

It normalises the API's `SCREAMING_SNAKE` columns to camelCase, turns arrays
into comma lists, drops empty filters from the query string, and — importantly
for `updateAction` — drops empty fields from a PUT body, so sending
`{ status: 'COMPLETE' }` cannot blank out the notes.

`loadVehiclePage` rejects only if the vehicle itself cannot be read; a failure
in one of the three child requests comes back as an empty list plus an entry in
`.errors`, so one slow lookup does not blank the whole page.

---

## Performance

`db/05_recommended_indexes.sql` prints the five indexes this API wants and
creates nothing — indexes on your tables are your call. The important ones are
`VEHICLE(STOCK_NO)`, `VEHICLE(VIN)` and
`VEHICLE_ACTIVITY(VEHICLE_ID, ACTIVITY_TS DESC)`.

The vehicle search does a leading-wildcard `LIKE` across five columns, which no
B-tree index can serve. On a large vehicle table, add an Oracle Text index and
switch the predicate in `SEARCH_VEHICLES_RC` to `CONTAINS()`.

---

## Verification status

The JS client is covered by an assertion suite run against a stubbed transport —
camelCase normalisation, comma-list encoding, empty-filter dropping, PUT body
compaction, 404 softening, day grouping, action bucketing, key escaping and the
`loadVehiclePage` partial-failure path all pass.

The SQL and PL/SQL have **not** been compiled against a live database — no
Oracle instance was reachable from the environment this was written in. Expect
to fix small things on the first run of `db/00_install.sql`, and treat its
`INVALID_OBJECTS 0` check as the real gate. The APEX pages are a build guide, not
an importable export, for the reason given at the top of `APEX_BUILD_GUIDE.md`.
