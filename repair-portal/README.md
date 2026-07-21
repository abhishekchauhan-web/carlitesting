# Repair Portal – vehicle list + filters (VBCS)

Code to consume the `/vps/repair-portal/vehicles/` response and filter it inside
your Visual Builder (VBCS) page.

- **`RepairPortalModule.js`** – the page JavaScript module. Merge its prototype
  functions into your page's module (or use it as the module for a new page).

The response shape is `{ "vcount": 25, "items": [ { ...vehicle... } ] }`, so
everywhere below "the items array" means `response.items`.

---

## Recommended approach: fetch once, filter on the client

This is what "use the given response and apply filters" maps to. You call the
service once (empty `advSearch`, high `count`), keep the raw `items` in a
variable, and re-filter in the browser as the user changes filters — no extra
round-trips.

### 1. Variables (Page → Variables)

| Variable            | Type                              | Notes                                            |
| ------------------- | --------------------------------- | ------------------------------------------------ |
| `allVehicles`       | Array of `Vehicle`                | the raw `items` from the service                 |
| `filteredVehicles`  | Array of `Vehicle`                | output of `filterVehicles` (bound to the table)  |
| `filters`           | Object (structure below)          | current filter selections                        |
| `filterOptions`     | Object                            | dropdown option lists                            |
| `vehiclesADP`       | ArrayDataProvider                 | wraps `filteredVehicles`                          |

Create the `Vehicle` type from the response with **Types → + → From Endpoint**
(or *From JSON* and paste one item). Set the ADP's `data` to `{{ $variables.filteredVehicles }}`
and `keyAttributes` to `"stock_no"`.

`filters` structure (all optional — leave a field empty to ignore that dimension):

```json
{
  "make": "", "model": "", "extColor": "", "reconWorkflow": "",
  "year": "", "stockNoVin": "",
  "statusList": [], "inspTypeList": [], "workAreaList": [], "technicianList": [],
  "flgShowAll": false, "flgOffsite": false, "flgIssues": false, "flgWIP": false,
  "flgEtaInPast": false, "noeta": false, "apdFlag": false, "custAttached": false,
  "partsPastDue": false, "openDiag": false, "myGarage": false, "currUser": ""
}
```

### 2. On page load – fetch + build option lists

In the **vbEnter** action chain:

1. **Call REST** (GET vehicles) with `advSearch={}`, `count=500` (or your max),
   `recOffset=0`, `org=UNI`, the rest blank.
2. **Assign** `allVehicles = response.items`.
3. **Call Module Function** `getFilterOptions`, argument `items = {{ $variables.allVehicles }}`,
   result → `filterOptions`.
4. **Call Module Function** `filterVehicles` (args `items`, `filters`) → assign to `filteredVehicles`.

Bind each dropdown's `options` to the matching list, e.g.
`{{ $variables.filterOptions.makes }}`, `{{ $variables.filterOptions.statuses }}`
(statuses/inspTypes/workAreas come back as `[{ value, label }]`).

### 3. On any filter change – re-filter

One reusable **applyFilters** action chain, triggered by every filter component's
`value` change (or a single "Apply" button):

1. **Call Module Function** `filterVehicles`
   - `items` = `{{ $variables.allVehicles }}`
   - `filters` = `{{ $variables.filters }}`
   - (returns a new array)
2. *(optional)* **Call Module Function** `sortVehicles` on that result
   (`orderBy`, `orderDirection`).
3. **Assign** the result to `filteredVehicles`. The ADP — and your table/list —
   refresh automatically.

That's it: the table now shows only vehicles matching every active filter.

### Filter → field mapping

| Filter key       | Vehicle field(s)                               | Match rule                        |
| ---------------- | ---------------------------------------------- | --------------------------------- |
| `make`           | `make`                                         | exact, case-insensitive           |
| `model`          | `model`                                        | exact, case-insensitive           |
| `year`           | `model_year`                                   | exact                             |
| `extColor`       | `ext_color`                                    | exact, case-insensitive           |
| `reconWorkflow`  | `recon_wflow`                                  | exact, case-insensitive           |
| `stockNoVin`     | `stock_no` / `full_vin` / `short_vin`          | partial (contains)                |
| `statusList`     | `vehicle_status_code`                          | in list                           |
| `inspTypeList`   | `insp_type_code`                               | in list                           |
| `workAreaList`   | `work_area_code`                               | in list                           |
| `technicianList` | `technician`                                   | in list                           |
| `flgOffsite`     | `offsiteflag`                                  | `= "Y"`                           |
| `flgIssues`      | `issues_cnt`                                   | `> 0`                             |
| `flgWIP`         | `vehicle_status_code` / repair counts          | In Progress / started-not-done    |
| `flgEtaInPast`   | `eta`                                          | earlier than now                  |
| `noeta`          | `eta`                                          | `= "--"` / blank                  |
| `apdFlag`        | `all_parts_delivered_flag`                     | `= "Y"`                           |
| `custAttached`   | `custAttached`                                 | `= "Y"`                           |
| `partsPastDue`   | `partsEtaDate`                                 | earlier than now                  |
| `openDiag`       | `work_area_code` / `vehicle_status_code`       | DIAGNOSTICS / DIAG_PNDG           |
| `myGarage`       | `technician` vs `currUser`                     | equal                             |
| `flgShowAll`     | —                                              | `true` bypasses all filters       |

`flgWIP` and `openDiag` encode assumptions — tweak `isWip()` / the `openDiag`
branch in `RepairPortalModule.js` if your business rules differ.

---

## Alternative: server-side filtering

If the full list is too large to hold client-side, keep the filter UI identical
but push the work to the endpoint:

1. **Call Module Function** `buildQueryParams` with `filters` (and optional
   `{ count, recOffset }`). It returns `{ params, queryString }` matching the
   endpoint's parameters exactly (`statusList`, `waList`, `flgOffsite`, etc.).
2. Feed `params` into your REST action's URI parameters and call the service.
3. Assign `response.items` straight to `filteredVehicles`.

You can mix the two: server-side for the coarse `statusList` / `org`, client-side
for quick toggles like `flgIssues`.

---

## Function reference (`RepairPortalModule.js`)

| Function                                  | Returns                                                     |
| ----------------------------------------- | ----------------------------------------------------------- |
| `getFilterOptions(items)`                 | distinct sorted option lists for every filter dropdown      |
| `filterVehicles(items, filters[, now])`   | new array with only matching vehicles                       |
| `sortVehicles(items, orderBy, orderDir)`  | new sorted array (`$`/`,` stripped so prices sort numerically) |
| `buildQueryParams(filters[, paging])`     | `{ params, queryString }` for a server-side REST call       |

All functions are pure (no input mutation) and null-safe.
