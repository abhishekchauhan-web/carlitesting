/**
 * RepairPortalModule.js
 * ---------------------------------------------------------------------------
 * VBCS Page Module for the Repair Portal vehicle list.
 *
 * Drop this file in as your page's JavaScript module (e.g. main-repair-start
 * -page.js / <yourPage>PageModule.js) or merge the prototype functions into
 * your existing page module.
 *
 * It works against the raw response returned by:
 *   GET /vps/repair-portal/vehicles/?...
 * i.e. an object of the shape { vcount, items:[ {...}, ... ] }.
 *
 * Two ways to use it (both supported here):
 *
 *  1. CLIENT-SIDE filtering (what you asked for):
 *     fetch ALL vehicles once, keep the raw `items` array in a page variable,
 *     then call `filterVehicles(items, filters)` from an action chain whenever
 *     a filter changes. Bind the returned array to a new ArrayDataProvider that
 *     feeds your table/list.
 *
 *  2. SERVER-SIDE filtering (optional):
 *     use `buildQueryParams(filters)` to translate the same filter object into
 *     the query-string parameters the REST endpoint expects, and re-call the
 *     service. Handy when the full list gets too large to hold on the client.
 *
 * None of these functions mutate their inputs; each returns a fresh array.
 * ---------------------------------------------------------------------------
 */
define([], function () {
  'use strict';

  var PageModule = function PageModule() {};

  /* =========================================================================
   * Helpers
   * ========================================================================= */

  /** Normalise a value for case-insensitive comparison. */
  function norm(v) {
    return (v === null || v === undefined) ? '' : String(v).trim().toLowerCase();
  }

  /** Treat "Y" (any case) as true; everything else false. */
  function isY(v) {
    return norm(v) === 'y';
  }

  /** A technician cell of " " / "" / null means "unassigned". */
  function hasTechnician(v) {
    return norm(v) !== '' && norm(v) !== '--';
  }

  /** Is a filter value "unset" (so the dimension should be ignored)? */
  function isEmpty(v) {
    if (v === null || v === undefined) return true;
    if (Array.isArray(v)) return v.length === 0;
    return String(v).trim() === '';
  }

  var MONTHS = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
  };

  /**
   * Parse the odd ETA format the API returns, e.g.
   *   "22-JUL-26 05:00:00 pm"  or  "24-JUL-26 12:00:00 am".
   * Returns a Date, or null when the value is "--" / blank / unparseable.
   */
  function parseEta(eta) {
    if (isEmpty(eta) || norm(eta) === '--') return null;
    var m = String(eta).trim().match(
      /^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})\s+(\d{1,2}):(\d{2}):(\d{2})\s*([ap]m)?$/i
    );
    if (!m) {
      var d = new Date(eta);
      return isNaN(d.getTime()) ? null : d;
    }
    var day = parseInt(m[1], 10);
    var mon = MONTHS[norm(m[2])];
    var year = parseInt(m[3], 10);
    if (year < 100) year += 2000;
    var hour = parseInt(m[4], 10);
    var min = parseInt(m[5], 10);
    var sec = parseInt(m[6], 10);
    var ampm = m[7] ? norm(m[7]) : '';
    if (ampm === 'pm' && hour < 12) hour += 12;
    if (ampm === 'am' && hour === 12) hour = 0;
    if (mon === undefined) return null;
    return new Date(year, mon, day, hour, min, sec);
  }

  /** Parse partsEtaDate, e.g. "07/28/2026 09:07 AM". Returns Date or null. */
  function parsePartsEta(v) {
    if (isEmpty(v) || norm(v) === '--') return null;
    var d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
  }

  function isInPast(date, now) {
    return !!date && date.getTime() < now.getTime();
  }

  /**
   * "Work in progress" – configurable. By default: the repair has been started
   * but not finished (some ops remain) OR the status is explicitly In Progress.
   */
  function isWip(item) {
    if (norm(item.vehicle_status_code) === 'repair_ip') return true;
    var total = Number(item.repair_total) || 0;
    var remaining = Number(item.repair_remaining) || 0;
    return total > 0 && remaining > 0 && remaining < total;
  }

  /* =========================================================================
   * 1. Build the distinct dropdown options from the response
   *    Bind each returned array to the "options" of a Select/Combobox.
   * ========================================================================= */

  /**
   * @param {Array} items  the response `items` array
   * @returns {Object} distinct, sorted option lists:
   *   { makes, models, colors, years, statuses, inspTypes, workAreas,
   *     technicians, reconWorkflows }
   *   statuses/inspTypes/workAreas are [{value, label}] (code + display name).
   */
  PageModule.prototype.getFilterOptions = function (items) {
    items = Array.isArray(items) ? items : [];

    var makes = {}, models = {}, colors = {}, years = {},
        statuses = {}, inspTypes = {}, workAreas = {},
        technicians = {}, reconWorkflows = {};

    items.forEach(function (it) {
      if (!isEmpty(it.make)) makes[it.make] = true;
      if (!isEmpty(it.model)) models[it.model] = true;
      if (!isEmpty(it.ext_color)) colors[it.ext_color] = true;
      if (!isEmpty(it.model_year)) years[it.model_year] = true;
      if (!isEmpty(it.recon_wflow)) reconWorkflows[it.recon_wflow] = true;
      if (hasTechnician(it.technician)) technicians[it.technician.trim()] = true;
      if (!isEmpty(it.vehicle_status_code)) {
        statuses[it.vehicle_status_code] = it.vehicle_status_name || it.vehicle_status_code;
      }
      if (!isEmpty(it.insp_type_code)) {
        inspTypes[it.insp_type_code] = it.insp_type || it.insp_type_code;
      }
      if (!isEmpty(it.work_area_code)) {
        workAreas[it.work_area_code] = it.work_area_code;
      }
    });

    var sortStr = function (a, b) { return norm(a).localeCompare(norm(b)); };
    var codeList = function (map) {
      return Object.keys(map)
        .map(function (code) { return { value: code, label: map[code] }; })
        .sort(function (a, b) { return sortStr(a.label, b.label); });
    };

    return {
      makes: Object.keys(makes).sort(sortStr),
      models: Object.keys(models).sort(sortStr),
      colors: Object.keys(colors).sort(sortStr),
      years: Object.keys(years).map(Number).sort(function (a, b) { return b - a; }),
      statuses: codeList(statuses),
      inspTypes: codeList(inspTypes),
      workAreas: codeList(workAreas),
      technicians: Object.keys(technicians).sort(sortStr),
      reconWorkflows: Object.keys(reconWorkflows).sort(sortStr)
    };
  };

  /* =========================================================================
   * 2. Client-side filtering
   * ========================================================================= */

  /**
   * Filter the vehicle list. Any filter left empty/unset is ignored, so a
   * vehicle is kept only when it matches EVERY active filter.
   *
   * @param {Array}  items    the response `items` array
   * @param {Object} filters  see shape below (all keys optional)
   *   {
   *     // text / single-select (case-insensitive exact match)
   *     make, model, extColor, reconWorkflow,
   *     year,                       // number or string
   *     stockNoVin,                 // partial match on stock_no/full_vin/short_vin
   *
   *     // multi-select (arrays of codes; empty array = ignore)
   *     statusList,                 // vehicle_status_code[]
   *     inspTypeList,               // insp_type_code[]
   *     workAreaList,               // work_area_code[]
   *     technicianList,             // technician[]
   *
   *     // boolean toggles
   *     flgShowAll,                 // true = bypass all filters
   *     flgOffsite,                 // offsiteflag === 'Y'
   *     flgIssues,                  // issues_cnt > 0
   *     flgWIP,                     // work in progress (see isWip)
   *     flgEtaInPast,               // eta earlier than now
   *     noeta,                      // no eta ("--")
   *     apdFlag,                    // all_parts_delivered_flag === 'Y'
   *     custAttached,               // custAttached === 'Y'
   *     partsPastDue,               // partsEtaDate earlier than now
   *     openDiag,                   // in DIAGNOSTICS / diag pending
   *     myGarage,                   // technician === currUser
   *     currUser                    // used by myGarage
   *   }
   * @param {Date}   [now]    reference "now" for date comparisons (defaults to new Date())
   * @returns {Array} a new, filtered array (input is not mutated)
   */
  PageModule.prototype.filterVehicles = function (items, filters, now) {
    items = Array.isArray(items) ? items : [];
    filters = filters || {};
    now = now || new Date();

    if (filters.flgShowAll === true) return items.slice();

    // Pre-compute lowercase multi-select sets for fast lookups.
    var statusSet = toSet(filters.statusList);
    var inspSet = toSet(filters.inspTypeList);
    var waSet = toSet(filters.workAreaList);
    var techSet = toSet(filters.technicianList);

    function toSet(list) {
      if (isEmpty(list)) return null;
      var arr = Array.isArray(list) ? list : String(list).split(',');
      var set = {};
      arr.forEach(function (v) { if (!isEmpty(v)) set[norm(v)] = true; });
      return Object.keys(set).length ? set : null;
    }

    return items.filter(function (it) {
      // --- single-value text / select filters ---
      if (!isEmpty(filters.make) && norm(it.make) !== norm(filters.make)) return false;
      if (!isEmpty(filters.model) && norm(it.model) !== norm(filters.model)) return false;
      if (!isEmpty(filters.extColor) && norm(it.ext_color) !== norm(filters.extColor)) return false;
      if (!isEmpty(filters.reconWorkflow) && norm(it.recon_wflow) !== norm(filters.reconWorkflow)) return false;
      if (!isEmpty(filters.year) && String(it.model_year) !== String(filters.year).trim()) return false;

      // --- free-text stock/VIN search (partial, case-insensitive) ---
      if (!isEmpty(filters.stockNoVin)) {
        var needle = norm(filters.stockNoVin);
        var hay = norm(it.stock_no) + ' ' + norm(it.full_vin) + ' ' + norm(it.short_vin);
        if (hay.indexOf(needle) === -1) return false;
      }

      // --- multi-select code filters ---
      if (statusSet && !statusSet[norm(it.vehicle_status_code)]) return false;
      if (inspSet && !inspSet[norm(it.insp_type_code)]) return false;
      if (waSet && !waSet[norm(it.work_area_code)]) return false;
      if (techSet && !techSet[norm(it.technician)]) return false;

      // --- boolean toggles ---
      if (filters.flgOffsite && !isY(it.offsiteflag)) return false;
      if (filters.flgIssues && !((Number(it.issues_cnt) || 0) > 0)) return false;
      if (filters.flgWIP && !isWip(it)) return false;
      if (filters.apdFlag && !isY(it.all_parts_delivered_flag)) return false;
      if (filters.custAttached && !isY(it.custAttached)) return false;

      if (filters.noeta && !(isEmpty(it.eta) || norm(it.eta) === '--')) return false;
      if (filters.flgEtaInPast && !isInPast(parseEta(it.eta), now)) return false;
      if (filters.partsPastDue && !isInPast(parsePartsEta(it.partsEtaDate), now)) return false;

      if (filters.openDiag &&
          !(norm(it.work_area_code) === 'diagnostics' || norm(it.vehicle_status_code) === 'diag_pndg')) {
        return false;
      }

      if (filters.myGarage) {
        if (isEmpty(filters.currUser) || norm(it.technician) !== norm(filters.currUser)) return false;
      }

      return true;
    });
  };

  /* =========================================================================
   * 3. Sorting
   * ========================================================================= */

  /**
   * @param {Array}  items
   * @param {String} orderBy         a field name from the item, e.g. "model_year",
   *                                 "make", "days_in_repair", "veh_selling_price"
   * @param {String} orderDirection  "asc" | "desc" (default "asc")
   * @returns {Array} a new, sorted array
   */
  PageModule.prototype.sortVehicles = function (items, orderBy, orderDirection) {
    items = Array.isArray(items) ? items.slice() : [];
    if (isEmpty(orderBy) || norm(orderBy) === 'undefined') return items;
    var dir = norm(orderDirection) === 'desc' ? -1 : 1;

    // strip $ and commas so "$39,990.00" sorts numerically
    var toNum = function (v) {
      var n = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
      return isNaN(n) ? null : n;
    };

    return items.sort(function (a, b) {
      var av = a[orderBy], bv = b[orderBy];
      var an = toNum(av), bn = toNum(bv);
      if (an !== null && bn !== null) return (an - bn) * dir;
      return norm(av).localeCompare(norm(bv)) * dir;
    });
  };

  /**
   * In-place-style update of a single vehicle, WITHOUT changing the array's
   * order. Use this after a save (e.g. Repair ETA dialog) instead of
   * re-fetching/re-filtering/re-sorting the whole list — that round-trip is
   * what resets a user's click-to-sort, because the refreshed array comes
   * back in the server's default order and nothing re-applies the sort the
   * user had selected.
   *
   * @param {Array}  items      current array (e.g. $variables.filteredVehicles)
   * @param {String} keyField   e.g. "stock_no"
   * @param {*}      keyValue   the value identifying the row to update
   * @param {Object} patch      fields to merge onto the matching row
   * @returns {Array} a new array, same length/order, with the matching row replaced
   */
  PageModule.prototype.patchVehicle = function (items, keyField, keyValue, patch) {
    items = Array.isArray(items) ? items : [];
    patch = patch || {};
    var key = norm(keyValue);

    return items.map(function (it) {
      if (norm(it[keyField]) !== key) return it;
      var merged = {};
      Object.keys(it).forEach(function (k) { merged[k] = it[k]; });
      Object.keys(patch).forEach(function (k) { merged[k] = patch[k]; });
      return merged;
    });
  };

  /* =========================================================================
   * 4. (Optional) build query params for SERVER-SIDE filtering
   *    Returns an object you can spread into the REST call's uriParams, and a
   *    ready-made query string. Mirrors the parameters in the endpoint URL.
   * ========================================================================= */

  PageModule.prototype.buildQueryParams = function (filters, paging) {
    filters = filters || {};
    paging = paging || {};

    var join = function (list) {
      if (isEmpty(list)) return '';
      return (Array.isArray(list) ? list : [list]).join(',');
    };
    var yn = function (v) { return v ? 'Y' : 'N'; };
    var tf = function (v) { return v ? 'true' : 'false'; };

    var params = {
      advSearch: filters.advSearch || '{}',
      apdFlag: yn(filters.apdFlag),
      count: paging.count != null ? paging.count : 25,
      currUser: filters.currUser || '',
      custAttached: yn(filters.custAttached),
      extColor: filters.extColor || '',
      flgEtaInPast: tf(filters.flgEtaInPast),
      flgIssues: tf(filters.flgIssues),
      flgOffsite: tf(filters.flgOffsite),
      flgShowAll: tf(filters.flgShowAll),
      flgWIP: tf(filters.flgWIP),
      inspTypeList: join(filters.inspTypeList),
      make: filters.make || '',
      model: filters.model || '',
      myGarage: tf(filters.myGarage),
      noeta: yn(filters.noeta),
      openDiag: tf(filters.openDiag),
      orderBy: filters.orderBy || 'undefined',
      orderDirection: filters.orderDirection || 'undefined',
      org: filters.org || 'UNI',
      partsPastDue: yn(filters.partsPastDue),
      recOffset: paging.recOffset != null ? paging.recOffset : 0,
      reconWorkflow: filters.reconWorkflow || '',
      rrFlag: yn(filters.rrFlag),
      statusList: join(filters.statusList),
      stockNoVin: filters.stockNoVin || '',
      technicianList: join(filters.technicianList),
      tileReadyBuildFlag: yn(filters.tileReadyBuildFlag),
      waList: join(filters.workAreaList),
      year: filters.year || ''
    };

    var queryString = Object.keys(params).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
    }).join('&');

    return { params: params, queryString: queryString };
  };

  return PageModule;
});
