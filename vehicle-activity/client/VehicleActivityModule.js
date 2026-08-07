/**
 * VehicleActivityModule.js
 * ---------------------------------------------------------------------------
 * Client module for the vehicle activity ORDS API.
 *
 * Written in the same shape as repair-portal/RepairPortalModule.js so it can be
 * dropped straight in as a VBCS page module, but it has no VBCS dependency --
 * the only browser API it uses is fetch(). It works unchanged in an APEX page,
 * a plain HTML page, or Node 18+.
 *
 *   define([], function () { ... })   <- AMD, for VBCS
 *   window.VehicleActivity            <- global, for APEX / plain pages
 *
 * It wraps these endpoints (see ords/02_module_vehicle_activity.sql):
 *
 *   GET  vehicles/                            searchVehicles()
 *   GET  vehicles/{key}                       getVehicle()
 *   GET  vehicles/{key}/summary               getSummary()
 *   GET  vehicles/{key}/activity              getActivity()
 *   POST vehicles/{key}/activity              logActivity()
 *   GET  vehicles/{key}/actions               getActions()
 *   POST vehicles/{key}/actions               createAction()
 *   PUT  vehicles/{key}/actions/{id}          updateAction()
 *   GET  lookups/{list}                       getLookup()
 *
 * Every response is normalised from the API's SCREAMING_SNAKE columns to
 * camelCase, and every list call returns
 *
 *   { items: [...], count: <this page>, totalRows: <all matching rows> }
 *
 * None of these functions mutate their inputs.
 * ---------------------------------------------------------------------------
 */
(function (root, factory) {
  'use strict';
  if (typeof define === 'function' && define.amd) {
    define([], factory);                       // VBCS / RequireJS
  } else if (typeof module === 'object' && module.exports) {
    module.exports = factory();                // Node / bundlers
  } else {
    root.VehicleActivity = factory();          // APEX / plain <script>
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var PageModule = function PageModule(options) {
    this.configure(options || {});
  };

  /* =========================================================================
   * Configuration
   * ========================================================================= */

  /**
   * @param {Object} options
   *   baseUrl    {String}   required, e.g.
   *                         'https://host/ords/vehicleapi/vehicle-activity/v1'
   *   getToken   {Function} optional, returns a bearer token or a Promise of
   *                         one. Called before every request so a refreshed
   *                         token is picked up automatically.
   *   headers    {Object}   optional, extra headers on every request
   *   fetchImpl  {Function} optional, defaults to the global fetch
   *   timeoutMs  {Number}   optional, default 30000
   */
  PageModule.prototype.configure = function (options) {
    this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
    this.getToken = typeof options.getToken === 'function' ? options.getToken : null;
    this.headers = options.headers || {};
    this.fetchImpl = options.fetchImpl ||
      (typeof fetch === 'function' ? fetch.bind(typeof self !== 'undefined' ? self : this) : null);
    this.timeoutMs = options.timeoutMs || 30000;
    return this;
  };

  /* =========================================================================
   * Helpers
   * ========================================================================= */

  function isEmpty(v) {
    if (v === null || v === undefined) return true;
    if (Array.isArray(v)) return v.length === 0;
    return String(v).trim() === '';
  }

  /** ORDS returns SCREAMING_SNAKE column names; the UI wants camelCase. */
  function toCamel(key) {
    return String(key).toLowerCase().replace(/_([a-z0-9])/g, function (m, c) {
      return c.toUpperCase();
    });
  }

  function camelKeys(obj) {
    if (obj === null || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map(camelKeys);
    return Object.keys(obj).reduce(function (out, k) {
      out[toCamel(k)] = camelKeys(obj[k]);
      return out;
    }, {});
  }

  /** Arrays become comma-separated lists; empty values are dropped entirely. */
  function queryString(params) {
    var parts = [];
    Object.keys(params || {}).forEach(function (k) {
      var v = params[k];
      if (isEmpty(v)) return;
      if (Array.isArray(v)) v = v.join(',');
      if (typeof v === 'boolean') v = v ? 'Y' : 'N';
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    });
    return parts.length ? '?' + parts.join('&') : '';
  }

  /** Drop keys whose value is empty so a PUT never blanks a field by accident. */
  function compact(obj) {
    return Object.keys(obj || {}).reduce(function (out, k) {
      if (!isEmpty(obj[k])) out[k] = obj[k];
      return out;
    }, {});
  }

  /**
   * An error carrying the HTTP status and the API's message, so callers can
   * branch on 404 vs 400 without parsing text.
   */
  function ApiError(status, message, body) {
    var err = new Error(message || ('HTTP ' + status));
    err.name = 'VehicleActivityApiError';
    err.status = status;
    err.body = body;
    return err;
  }

  /** Turn the API's { count, items } into a stable envelope for the UI. */
  function envelope(payload) {
    var items = camelKeys((payload && payload.items) || []);
    return {
      items: items,
      count: items.length,
      // TOTAL_ROWS is a window function on every row, so any row will do.
      totalRows: items.length ? (items[0].totalRows || items.length) : 0
    };
  }

  /* =========================================================================
   * Transport
   * ========================================================================= */

  PageModule.prototype._request = function (method, path, options) {
    var self = this;
    options = options || {};

    if (!self.fetchImpl) {
      return Promise.reject(new Error('No fetch implementation available; pass options.fetchImpl.'));
    }
    if (!self.baseUrl) {
      return Promise.reject(new Error('baseUrl is not configured.'));
    }

    return Promise.resolve(self.getToken ? self.getToken() : null).then(function (token) {
      var headers = Object.assign({ Accept: 'application/json' }, self.headers, options.headers || {});
      if (token) headers.Authorization = 'Bearer ' + token;
      if (options.body !== undefined) headers['Content-Type'] = 'application/json';

      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = controller && setTimeout(function () { controller.abort(); }, self.timeoutMs);

      return self.fetchImpl(self.baseUrl + path, {
        method: method,
        headers: headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller ? controller.signal : undefined
      }).then(function (res) {
        if (timer) clearTimeout(timer);
        return res.text().then(function (text) {
          var payload = null;
          if (text) {
            try { payload = JSON.parse(text); } catch (e) { payload = { error: text }; }
          }
          if (!res.ok) {
            throw ApiError(res.status, (payload && payload.error) || res.statusText, payload);
          }
          // A handler can return 200 with an "error" key if it caught something
          // after the status header was already written.
          if (payload && payload.error && !payload.items) {
            throw ApiError(res.status, payload.error, payload);
          }
          return payload || {};
        });
      }).catch(function (err) {
        if (timer) clearTimeout(timer);
        if (err && err.name === 'AbortError') {
          throw ApiError(0, 'Request timed out after ' + self.timeoutMs + 'ms');
        }
        throw err;
      });
    });
  };

  /** A vehicle key can be a stock number or a VIN, so it must be escaped. */
  function keyPath(key) {
    if (isEmpty(key)) throw new Error('A vehicle key (stock number or VIN) is required.');
    return '/vehicles/' + encodeURIComponent(String(key).trim());
  }

  /* =========================================================================
   * Reads
   * ========================================================================= */

  /**
   * @param {Object} filters { search, status, workArea, org }
   *   status/workArea accept a string or an array of codes.
   * @param {Object} [paging] { count, recOffset }
   * @returns {Promise<{items, count, totalRows}>}
   */
  PageModule.prototype.searchVehicles = function (filters, paging) {
    filters = filters || {};
    paging = paging || {};
    return this._request('GET', '/vehicles/' + queryString({
      search: filters.search,
      status: filters.status,
      workArea: filters.workArea,
      org: filters.org,
      count: paging.count != null ? paging.count : 25,
      recOffset: paging.recOffset != null ? paging.recOffset : 0
    })).then(envelope);
  };

  /** @returns {Promise<Object|null>} the vehicle, or null when not found. */
  PageModule.prototype.getVehicle = function (key) {
    return this._request('GET', keyPath(key))
      .then(function (p) { return camelKeys((p.items || [])[0]) || null; })
      .catch(function (err) {
        if (err.status === 404) return null;
        throw err;
      });
  };

  /** @returns {Promise<Object|null>} action/activity rollup for the header. */
  PageModule.prototype.getSummary = function (key) {
    return this._request('GET', keyPath(key) + '/summary')
      .then(function (p) { return camelKeys((p.items || [])[0]) || null; })
      .catch(function (err) {
        if (err.status === 404) return null;
        throw err;
      });
  };

  /**
   * @param {String} key
   * @param {Object} [filters] { type, actor, dateFrom, dateTo, search }
   *   type accepts a string or an array. dateFrom/dateTo are ISO dates; a bare
   *   date as dateTo includes the whole of that day.
   * @param {Object} [paging] { count, recOffset }
   */
  PageModule.prototype.getActivity = function (key, filters, paging) {
    filters = filters || {};
    paging = paging || {};
    return this._request('GET', keyPath(key) + '/activity' + queryString({
      type: filters.type,
      actor: filters.actor,
      dateFrom: filters.dateFrom,
      dateTo: filters.dateTo,
      search: filters.search,
      count: paging.count != null ? paging.count : 100,
      recOffset: paging.recOffset != null ? paging.recOffset : 0
    })).then(envelope);
  };

  /**
   * @param {String} key
   * @param {Object} [filters] { status, actionCode, assignedTo, openOnly }
   * @param {Object} [paging] { count, recOffset }
   */
  PageModule.prototype.getActions = function (key, filters, paging) {
    filters = filters || {};
    paging = paging || {};
    return this._request('GET', keyPath(key) + '/actions' + queryString({
      status: filters.status,
      actionCode: filters.actionCode,
      assignedTo: filters.assignedTo,
      openOnly: filters.openOnly,
      count: paging.count != null ? paging.count : 100,
      recOffset: paging.recOffset != null ? paging.recOffset : 0
    })).then(envelope);
  };

  /** @returns {Promise<Object|null>} one action, or null when it is not on this vehicle. */
  PageModule.prototype.getAction = function (key, actionId) {
    return this._request('GET', keyPath(key) + '/actions/' + encodeURIComponent(actionId))
      .then(function (p) { return camelKeys((p.items || [])[0]) || null; })
      .catch(function (err) {
        if (err.status === 404) return null;
        throw err;
      });
  };

  /**
   * @param {String} list ACTIVITY_TYPE | ACTION_TYPE | ACTION_STATUS |
   *                      WORK_AREA | TECHNICIAN
   * @returns {Promise<Array<{value, label, category}>>} ready to bind to a
   *   select's options.
   */
  PageModule.prototype.getLookup = function (list) {
    return this._request('GET', '/lookups/' + encodeURIComponent(list))
      .then(function (p) {
        return camelKeys(p.items || []).map(function (row) {
          return { value: row.code, label: row.name, category: row.category || null };
        });
      });
  };

  /**
   * Fetch every dropdown list the detail page needs, in parallel.
   * @returns {Promise<{activityTypes, actionTypes, actionStatuses, workAreas,
   *   technicians}>}
   */
  PageModule.prototype.getAllLookups = function () {
    var self = this;
    var lists = [
      { list: 'ACTIVITY_TYPE', as: 'activityTypes' },
      { list: 'ACTION_TYPE', as: 'actionTypes' },
      { list: 'ACTION_STATUS', as: 'actionStatuses' },
      { list: 'WORK_AREA', as: 'workAreas' },
      { list: 'TECHNICIAN', as: 'technicians' }
    ];
    return Promise.all(lists.map(function (l) { return self.getLookup(l.list); }))
      .then(function (results) {
        return lists.reduce(function (out, l, i) {
          out[l.as] = results[i];
          return out;
        }, {});
      });
  };

  /* =========================================================================
   * Writes
   * ========================================================================= */

  /**
   * @param {String} key
   * @param {Object} action { actionCode (required), actionName, category,
   *   priority, assignedTo, dueTs, estHours, notes, actor }
   * @returns {Promise<Number>} the new action id
   */
  PageModule.prototype.createAction = function (key, action) {
    action = action || {};
    if (isEmpty(action.actionCode)) {
      return Promise.reject(new Error('actionCode is required.'));
    }
    return this._request('POST', keyPath(key) + '/actions', { body: compact(action) })
      .then(function (p) { return p.action_id != null ? Number(p.action_id) : null; });
  };

  /**
   * Empty fields are dropped, so this is a genuine partial update -- sending
   * { status } will not blank out the notes.
   *
   * @param {Object} changes { status, priority, assignedTo, dueTs, estHours,
   *   actualHours, notes, actor }
   * @returns {Promise<Number>} rows updated (1, or 0 if nothing matched)
   */
  PageModule.prototype.updateAction = function (key, actionId, changes) {
    if (isEmpty(actionId)) return Promise.reject(new Error('actionId is required.'));
    return this._request('PUT',
      keyPath(key) + '/actions/' + encodeURIComponent(actionId),
      { body: compact(changes || {}) }
    ).then(function (p) { return p.rows_updated != null ? Number(p.rows_updated) : 0; });
  };

  /** Convenience wrappers over the status transitions the UI offers as buttons. */
  PageModule.prototype.startAction = function (key, actionId, actor) {
    return this.updateAction(key, actionId, { status: 'IN_PROGRESS', actor: actor });
  };

  PageModule.prototype.blockAction = function (key, actionId, notes, actor) {
    return this.updateAction(key, actionId, { status: 'BLOCKED', notes: notes, actor: actor });
  };

  PageModule.prototype.completeAction = function (key, actionId, actualHours, actor) {
    return this.updateAction(key, actionId, {
      status: 'COMPLETE', actualHours: actualHours, actor: actor
    });
  };

  PageModule.prototype.cancelAction = function (key, actionId, actor) {
    return this.updateAction(key, actionId, { status: 'CANCELLED', actor: actor });
  };

  /**
   * @param {Object} entry { activityTypeCode (required), description,
   *   activityTypeName, fromStatus, toStatus, workArea, actor, durationMins,
   *   refType, refId }
   * @returns {Promise<Number|null>} the new activity id, or null when the
   *   server has activity writing disabled (HTTP 202).
   */
  PageModule.prototype.logActivity = function (key, entry) {
    entry = entry || {};
    if (isEmpty(entry.activityTypeCode)) {
      return Promise.reject(new Error('activityTypeCode is required.'));
    }
    return this._request('POST', keyPath(key) + '/activity', { body: compact(entry) })
      .then(function (p) { return p.activity_id != null ? Number(p.activity_id) : null; });
  };

  /* =========================================================================
   * Client-side shaping
   * ========================================================================= */

  /**
   * Group a timeline into day buckets for a date-separated list.
   * @param {Array} items from getActivity().items
   * @returns {Array<{day, label, items}>} newest day first
   */
  PageModule.prototype.groupActivityByDay = function (items) {
    var groups = {};
    var order = [];

    (Array.isArray(items) ? items : []).forEach(function (it) {
      var ts = new Date(it.activityTs);
      if (isNaN(ts.getTime())) return;
      var day = ts.toISOString().slice(0, 10);
      if (!groups[day]) {
        groups[day] = { day: day, label: dayLabel(ts), items: [] };
        order.push(day);
      }
      groups[day].items.push(it);
    });

    return order.sort().reverse().map(function (d) { return groups[d]; });
  };

  function dayLabel(date) {
    var today = new Date();
    var startOfDay = function (d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); };
    var diffDays = Math.round((startOfDay(today) - startOfDay(date)) / 86400000);
    if (diffDays === 0) return 'Today';
    if (diffDays === 1) return 'Yesterday';
    return date.toLocaleDateString(undefined, {
      weekday: 'short', year: 'numeric', month: 'short', day: 'numeric'
    });
  }

  /**
   * Split actions into the buckets a detail page renders as separate lists.
   * @returns {{open, inProgress, blocked, complete, cancelled, overdue}}
   */
  PageModule.prototype.bucketActions = function (items, now) {
    now = now || new Date();
    var buckets = {
      open: [], inProgress: [], blocked: [], complete: [], cancelled: [], overdue: []
    };
    var byStatus = {
      OPEN: 'open', IN_PROGRESS: 'inProgress', BLOCKED: 'blocked',
      COMPLETE: 'complete', CANCELLED: 'cancelled'
    };

    (Array.isArray(items) ? items : []).forEach(function (it) {
      var bucket = byStatus[String(it.actionStatus || '').toUpperCase()];
      if (bucket) buckets[bucket].push(it);

      // Overdue is a cross-cutting view, so these rows appear twice by design.
      if (['open', 'inProgress', 'blocked'].indexOf(bucket) !== -1 && it.dueTs) {
        var due = new Date(it.dueTs);
        if (!isNaN(due.getTime()) && due < now) buckets.overdue.push(it);
      }
    });

    return buckets;
  };

  /**
   * Everything the detail page needs, in one call and one round of parallel
   * requests. Rejects only if the vehicle itself cannot be read; a failure in
   * one of the child lists surfaces as an empty list plus an entry in .errors.
   */
  PageModule.prototype.loadVehiclePage = function (key, options) {
    var self = this;
    options = options || {};
    var errors = {};

    var soften = function (name, fallback) {
      return function (err) { errors[name] = err.message; return fallback; };
    };

    return self.getVehicle(key).then(function (vehicle) {
      if (!vehicle) throw ApiError(404, 'No vehicle found for "' + key + '".');

      return Promise.all([
        self.getSummary(key).catch(soften('summary', null)),
        self.getActions(key, options.actionFilters, options.actionPaging)
          .catch(soften('actions', { items: [], count: 0, totalRows: 0 })),
        self.getActivity(key, options.activityFilters, options.activityPaging)
          .catch(soften('activity', { items: [], count: 0, totalRows: 0 }))
      ]).then(function (r) {
        return {
          vehicle: vehicle,
          summary: r[0],
          actions: r[1].items,
          actionBuckets: self.bucketActions(r[1].items),
          actionsTotal: r[1].totalRows,
          activity: r[2].items,
          activityByDay: self.groupActivityByDay(r[2].items),
          activityTotal: r[2].totalRows,
          errors: Object.keys(errors).length ? errors : null
        };
      });
    });
  };

  return PageModule;
}));
