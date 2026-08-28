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
| `patchVehicle(items, keyField, keyValue, patch)` | new array, same length/order, one row merged with `patch` |
| `buildQueryParams(filters[, paging])`     | `{ params, queryString }` for a server-side REST call       |

All functions are pure (no input mutation) and null-safe.

---

## Common pitfall: column sort resets after Save (e.g. Repair ETA dialog)

**Symptom:** the table is sorted (e.g. by `Aging` desc, via click-to-sort on the
column header). The user opens the Repair ETA dialog for a row, clicks
**Save**, and the whole table snaps back to its original/default order.

**Cause:** click-to-sort and "Save ETA" are two different action chains.
Click-to-sort calls `sortVehicles(...)` and assigns the result to
`filteredVehicles`. The Save chain, however, typically:

1. PATCHes the new ETA to the service, then
2. re-fetches (or re-derives) `allVehicles`/`filteredVehicles` from scratch
   and reassigns them to refresh the row's ETA/aging on screen.

Step 2 rebuilds the array from the server's response, which comes back in
the server's default order — and nothing in that chain re-applies the
`orderBy`/`orderDirection` the user had selected, so the sort is lost. This
happens even if the current sort is remembered in a variable, because the
Save chain simply never calls `sortVehicles` again.

**Fix — don't rebuild the list on save, patch the one row in place:**

In the Save ETA action chain, after the PATCH call succeeds, replace the
"re-fetch and reassign" step with:

1. **Call Module Function** `patchVehicle`
   - `items` = `{{ $variables.allVehicles }}`
   - `keyField` = `"stock_no"`
   - `keyValue` = the stock number of the row being edited
   - `patch` = `{ eta: <new ETA from the response>, ... any other fields the PATCH returned }`
   - assign result → `allVehicles`
2. Repeat the same call with `items = {{ $variables.filteredVehicles }}`,
   assign result → `filteredVehicles`.

Because `patchVehicle` returns a new array of the **same length and order**
(it maps over the existing array and only swaps the one matching row's
fields), the table's current sort order is untouched — there's no
re-fetch/re-filter/re-sort round-trip for the sort to fall out of.

If you do need to fully re-fetch after a save (e.g. the PATCH can also
change fields that affect filtering), keep the current sort in a
persisted `sortState` variable (`{ orderBy, orderDirection }`, updated by
the same click handler that drives column-header sorting) and make sure
**every** chain that reassigns `filteredVehicles` — including the Save
chain — finishes with `sortVehicles(filteredResult, sortState.orderBy,
sortState.orderDirection)` before assigning. `patchVehicle` is simpler and
avoids the extra round-trip, so prefer it whenever the save only changes
fields already present in the row.
