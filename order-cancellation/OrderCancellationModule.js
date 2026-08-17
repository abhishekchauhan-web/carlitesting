/**
 * OrderCancellationModule.js
 * ---------------------------------------------------------------------------
 * VBCS Page Module for the "Request order cancellation" form.
 *
 * Drop this in as the JavaScript module of the request page (e.g.
 * main-cancel-order-page.js), or merge the prototype functions into an
 * existing page module.
 *
 * What lives here (browser side):
 *   - form validation for the cancellation request itself
 *   - cheap local checks on the attached proof: type, size, pixel size
 *   - reading the file into base64 + measuring it, ready to send
 *   - building the request body for the proof-validation service
 *   - turning the service's verdict into something the page can render
 *   - building the payload written to the Business Object
 *
 * What deliberately does NOT live here:
 *   - the ML scoring. The verdict comes from OCI AI Vision + OCI Document
 *     Understanding via the `validate-cancellation-proof` OCI Function
 *     (see proof-validator-function/). Scoring server-side means a requester
 *     cannot fake a pass by editing the page state, and there is exactly one
 *     copy of the rules.
 *   - the network call. The module builds the request body; the page's action
 *     chain makes it with a "Call REST" action so the service connection owns
 *     authentication. See README.md.
 *
 * None of these functions mutate their inputs.
 * ---------------------------------------------------------------------------
 */
define([], function () {
  'use strict';

  var PageModule = function PageModule() {};

  /* =========================================================================
   * Constants — keep MAX_FILE_BYTES in step with the function's config
   * ========================================================================= */

  /** Formats OCI AI Vision / Document Understanding can actually read. */
  var ALLOWED_MIME_TYPES = [
    'image/jpeg', 'image/jpg', 'image/png', 'image/tiff', 'image/bmp', 'application/pdf'
  ];

  /**
   * Formats users genuinely try to attach that the AI services cannot read.
   * Called out separately so we can tell them what to do instead.
   */
  var CONVERTIBLE_MIME_TYPES = {
    'image/heic': 'HEIC (iPhone photo)',
    'image/heif': 'HEIF',
    'image/webp': 'WebP',
    'image/gif': 'GIF',
    'image/svg+xml': 'SVG',
    'application/msword': 'Word document',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word document',
    'application/vnd.ms-outlook': 'Outlook .msg file',
    'message/rfc822': 'raw email file'
  };

  var MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB raw (~6.7 MB once base64-encoded)
  var MIN_FILE_BYTES = 1024;            // 1 KB — anything smaller is not a real proof
  var MIN_LONG_EDGE_PX = 320;           // below this nobody can read the proof

  /** How far back a supplier confirmation can be dated and still be current. */
  var MAX_CONFIRMATION_AGE_DAYS = 180;

  var REASON_CODES = [
    { value: 'SUPPLIER_CANNOT_FULFILL', label: 'Supplier cannot fulfil the order' },
    { value: 'PART_NO_LONGER_NEEDED', label: 'Part no longer needed' },
    { value: 'ORDERED_IN_ERROR', label: 'Ordered in error' },
    { value: 'DUPLICATE_ORDER', label: 'Duplicate order' },
    { value: 'PRICE_DISCREPANCY', label: 'Price discrepancy' },
    { value: 'VEHICLE_SOLD', label: 'Vehicle sold / no longer in recon' },
    { value: 'OTHER', label: 'Other (explain below)' }
  ];

  var PROOF_TYPES = [
    { value: 'EMAIL_SCREENSHOT', label: 'Screenshot of supplier email' },
    { value: 'EMAIL_PDF', label: 'Supplier email saved as PDF' },
    { value: 'PORTAL_SCREENSHOT', label: 'Screenshot of supplier portal / order status' },
    { value: 'CHAT_SCREENSHOT', label: 'Screenshot of chat or text message' },
    { value: 'LETTER_SCAN', label: 'Scanned letter or credit note' }
  ];

  /* =========================================================================
   * Helpers
   * ========================================================================= */

  function norm(v) {
    return (v === null || v === undefined) ? '' : String(v).trim();
  }

  function isBlank(v) {
    if (v === null || v === undefined) return true;
    if (Array.isArray(v)) return v.length === 0;
    return String(v).trim() === '';
  }

  function squash(v) {
    return norm(v).toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  /** Bytes -> "1.4 MB" / "812 KB", for messages users have to read. */
  function humanSize(bytes) {
    var n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' bytes';
  }

  /** Parse a date-only ('2026-08-10') or full ISO string into a Date, or null. */
  function parseDate(v) {
    if (isBlank(v)) return null;
    if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
    var s = norm(v);
    var m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
      // Build in local time so "today" is not off by the timezone offset.
      return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    }
    var d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }

  function startOfDay(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }

  function daysBetween(a, b) {
    return Math.round((startOfDay(b).getTime() - startOfDay(a).getTime()) / 86400000);
  }

  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  /* =========================================================================
   * 1. Form scaffolding + validation
   * ========================================================================= */

  /**
   * A blank request object — use it to initialise the page's `request`
   * variable, and to reset the form after a successful submit.
   */
  PageModule.prototype.getRequestDefaults = function () {
    return {
      orderNumber: '',
      orderLineNumber: '',
      supplierName: '',
      reasonCode: '',
      reasonDetail: '',
      proofType: '',
      supplierConfirmedOn: '',
      requestedBy: '',
      requesterEmail: '',
      requesterPhone: '',
      acknowledged: false
    };
  };

  /** Option lists for the form's selects. */
  PageModule.prototype.getReferenceLists = function () {
    return {
      reasonCodes: REASON_CODES.slice(),
      proofTypes: PROOF_TYPES.slice(),
      allowedMimeTypes: ALLOWED_MIME_TYPES.slice(),
      maxFileBytes: MAX_FILE_BYTES,
      maxFileLabel: humanSize(MAX_FILE_BYTES)
    };
  };

  /**
   * Validate the request fields (not the attachment — see validateProofFile).
   *
   * @param {Object} request  see getRequestDefaults()
   * @param {Date}   [today]  reference date, for testability
   * @returns {{valid: Boolean, errors: Object, messages: Array<String>}}
   *          `errors` is keyed by field name so you can bind each message to
   *          the matching input's `messages-custom` attribute.
   */
  PageModule.prototype.validateRequestForm = function (request, today) {
    request = request || {};
    today = today || new Date();

    var errors = {};

    if (isBlank(request.orderNumber)) {
      errors.orderNumber = 'Order number is required.';
    } else if (squash(request.orderNumber).length < 4) {
      errors.orderNumber = 'Order number looks too short — enter the full order number.';
    }

    if (!isBlank(request.orderLineNumber) && !/^\d{1,4}$/.test(norm(request.orderLineNumber))) {
      errors.orderLineNumber = 'Line number must be a number (leave blank to cancel the whole order).';
    }

    if (isBlank(request.supplierName)) {
      errors.supplierName = 'Supplier name is required.';
    }

    var reasonValid = REASON_CODES.some(function (r) { return r.value === norm(request.reasonCode); });
    if (isBlank(request.reasonCode)) {
      errors.reasonCode = 'Select a cancellation reason.';
    } else if (!reasonValid) {
      errors.reasonCode = 'Select a cancellation reason from the list.';
    }

    var detail = norm(request.reasonDetail);
    if (norm(request.reasonCode) === 'OTHER' && detail.length < 10) {
      errors.reasonDetail = 'Describe the reason in at least 10 characters.';
    }

    if (!isBlank(request.proofType)) {
      var proofValid = PROOF_TYPES.some(function (p) { return p.value === norm(request.proofType); });
      if (!proofValid) errors.proofType = 'Select a proof type from the list.';
    }

    var confirmedOn = parseDate(request.supplierConfirmedOn);
    if (isBlank(request.supplierConfirmedOn)) {
      errors.supplierConfirmedOn = 'Enter the date the supplier confirmed the cancellation.';
    } else if (!confirmedOn) {
      errors.supplierConfirmedOn = 'Enter a valid date.';
    } else if (daysBetween(confirmedOn, today) < 0) {
      errors.supplierConfirmedOn = 'The confirmation date cannot be in the future.';
    } else if (daysBetween(confirmedOn, today) > MAX_CONFIRMATION_AGE_DAYS) {
      errors.supplierConfirmedOn = 'That confirmation is more than ' + MAX_CONFIRMATION_AGE_DAYS +
        ' days old — ask the supplier to re-confirm.';
    }

    if (isBlank(request.requestedBy)) {
      errors.requestedBy = 'Your name is required.';
    }

    if (isBlank(request.requesterEmail)) {
      errors.requesterEmail = 'Your email is required.';
    } else if (!EMAIL_RE.test(norm(request.requesterEmail))) {
      errors.requesterEmail = 'Enter a valid email address.';
    }

    if (request.acknowledged !== true) {
      errors.acknowledged = 'Confirm that the supplier has agreed not to ship or bill this order.';
    }

    var keys = Object.keys(errors);
    return {
      valid: keys.length === 0,
      errors: errors,
      messages: keys.map(function (k) { return errors[k]; })
    };
  };

  /* =========================================================================
   * 2. Local checks on the attachment
   * ========================================================================= */

  /**
   * Cheap, instant checks before we spend an ML call: is this even the kind of
   * file that could be proof?
   *
   * @param {Object|File} file  a File, or {name, type, size[, width, height]}
   * @returns {{valid: Boolean, code: String|null, message: String|null,
   *            fileName: String, mimeType: String, sizeBytes: Number}}
   */
  PageModule.prototype.validateProofFile = function (file) {
    var info = {
      fileName: file ? norm(file.name || file.fileName) : '',
      mimeType: file ? norm(file.type || file.mimeType).toLowerCase() : '',
      sizeBytes: file ? Number(file.size !== undefined ? file.size : file.sizeBytes) || 0 : 0
    };

    var fail = function (code, message) {
      return {
        valid: false, code: code, message: message,
        fileName: info.fileName, mimeType: info.mimeType, sizeBytes: info.sizeBytes
      };
    };

    if (!file) return fail('NO_FILE', 'Attach a proof from the supplier (email or screenshot).');

    // Some browsers report an empty type; fall back to the extension.
    var mime = info.mimeType;
    if (!mime) mime = mimeFromExtension(info.fileName);

    if (CONVERTIBLE_MIME_TYPES[mime]) {
      return fail('UNREADABLE_FORMAT',
        CONVERTIBLE_MIME_TYPES[mime] + ' files cannot be checked automatically. ' +
        'Save or export it as a PNG, JPEG or PDF and attach that.');
    }

    if (ALLOWED_MIME_TYPES.indexOf(mime) === -1) {
      return fail('UNSUPPORTED_TYPE',
        'Attach a PNG, JPEG, TIFF or PDF. ' +
        (mime ? '"' + mime + '" is not supported.' : 'That file type is not supported.'));
    }

    if (info.sizeBytes <= 0) {
      return fail('EMPTY_FILE', 'That file appears to be empty.');
    }
    if (info.sizeBytes < MIN_FILE_BYTES) {
      return fail('TOO_SMALL',
        'That file is only ' + humanSize(info.sizeBytes) + ' — it is too small to be a readable proof.');
    }
    if (info.sizeBytes > MAX_FILE_BYTES) {
      return fail('TOO_LARGE',
        'That file is ' + humanSize(info.sizeBytes) + '. The limit is ' + humanSize(MAX_FILE_BYTES) +
        ' — crop the screenshot or reduce the resolution.');
    }

    return {
      valid: true, code: null, message: null,
      fileName: info.fileName, mimeType: mime, sizeBytes: info.sizeBytes
    };
  };

  /** Last-resort mime detection when the browser gives us nothing. */
  function mimeFromExtension(fileName) {
    var m = norm(fileName).toLowerCase().match(/\.([a-z0-9]+)$/);
    if (!m) return '';
    var map = {
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
      tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp',
      pdf: 'application/pdf', heic: 'image/heic', heif: 'image/heif',
      webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
      doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      msg: 'application/vnd.ms-outlook', eml: 'message/rfc822'
    };
    return map[m[1]] || '';
  }

  /* =========================================================================
   * 3. Reading the file
   * ========================================================================= */

  /**
   * Read a File into base64 (no data-URL prefix).
   * @returns {Promise<String>}
   */
  PageModule.prototype.readFileAsBase64 = function (file) {
    return new Promise(function (resolve, reject) {
      if (!file || typeof FileReader === 'undefined') {
        reject(new Error('No file to read.'));
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        var result = String(reader.result || '');
        var comma = result.indexOf(',');
        resolve(comma === -1 ? result : result.slice(comma + 1));
      };
      reader.onerror = function () {
        reject(new Error('Could not read "' + (file.name || 'attachment') + '".'));
      };
      reader.readAsDataURL(file);
    });
  };

  /**
   * Measure an image file. Resolves {width: null, height: null} for PDFs and
   * anything the browser cannot decode — the verdict handles missing geometry.
   * @returns {Promise<{width: Number|null, height: Number|null}>}
   */
  PageModule.prototype.getImageDimensions = function (file) {
    return new Promise(function (resolve) {
      var unknown = { width: null, height: null };
      var type = norm(file && (file.type || file.mimeType)).toLowerCase();
      if (!file || type === 'application/pdf' ||
          typeof Image === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) {
        resolve(unknown);
        return;
      }
      var url = URL.createObjectURL(file);
      var img = new Image();
      var done = function (value) {
        URL.revokeObjectURL(url);
        resolve(value);
      };
      img.onload = function () { done({ width: img.naturalWidth, height: img.naturalHeight }); };
      img.onerror = function () { done(unknown); };
      img.src = url;
    });
  };

  /**
   * One call for the file-picker's `ojBeforeSelect`/`ojSelect` handler: run the
   * local checks, then read and measure the file.
   *
   * @param {FileList|Array|File} files  `{{ $event.detail.files }}` works directly
   * @returns {Promise<Object>} on success:
   *   { ok:true, fileName, mimeType, sizeBytes, sizeLabel, width, height, dataBase64 }
   *   on failure: { ok:false, code, message, fileName, mimeType, sizeBytes }
   */
  PageModule.prototype.prepareProofFile = function (files) {
    var file = files;
    if (files && typeof files.length === 'number') file = files.length ? files[0] : null;

    var check = this.validateProofFile(file);
    if (!check.valid) {
      return Promise.resolve({
        ok: false, code: check.code, message: check.message,
        fileName: check.fileName, mimeType: check.mimeType, sizeBytes: check.sizeBytes
      });
    }

    return Promise.all([
      this.readFileAsBase64(file),
      this.getImageDimensions(file)
    ]).then(function (results) {
      var base64 = results[0];
      var dims = results[1] || {};

      var longEdge = Math.max(Number(dims.width) || 0, Number(dims.height) || 0);
      if (longEdge > 0 && longEdge < MIN_LONG_EDGE_PX) {
        return {
          ok: false, code: 'TOO_LOW_RESOLUTION',
          message: 'That image is only ' + dims.width + 'x' + dims.height +
            ' pixels. Attach a full-size screenshot so the text is readable.',
          fileName: check.fileName, mimeType: check.mimeType, sizeBytes: check.sizeBytes,
          width: dims.width, height: dims.height
        };
      }

      return {
        ok: true,
        fileName: check.fileName,
        mimeType: check.mimeType,
        sizeBytes: check.sizeBytes,
        sizeLabel: humanSize(check.sizeBytes),
        width: dims.width === undefined ? null : dims.width,
        height: dims.height === undefined ? null : dims.height,
        dataBase64: base64
      };
    }).catch(function (err) {
      return {
        ok: false, code: 'READ_FAILED',
        message: (err && err.message) || 'Could not read that file.',
        fileName: check.fileName, mimeType: check.mimeType, sizeBytes: check.sizeBytes
      };
    });
  };

  /* =========================================================================
   * 4. Talking to the proof-validation service
   * ========================================================================= */

  /**
   * Build the body for the `validate-cancellation-proof` endpoint. Feed the
   * result into a "Call REST" action's body parameter.
   *
   * Thresholds are intentionally NOT sent: the function owns them, so the
   * browser cannot lower the bar.
   *
   * @param {Object} proofFile  output of prepareProofFile()
   * @param {Object} request    the form object
   * @param {Object} [objectStorage]  { namespace, bucket, object } to analyse an
   *                                  already-uploaded object instead of inline data
   */
  PageModule.prototype.buildValidationRequest = function (proofFile, request, objectStorage) {
    proofFile = proofFile || {};
    request = request || {};

    var body = {
      fileName: proofFile.fileName || null,
      mimeType: proofFile.mimeType || null,
      sizeBytes: proofFile.sizeBytes || null,
      width: proofFile.width || null,
      height: proofFile.height || null,
      context: {
        orderNumber: norm(request.orderNumber),
        supplierName: norm(request.supplierName),
        proofType: norm(request.proofType)
      }
    };

    if (objectStorage && objectStorage.namespace && objectStorage.bucket && objectStorage.object) {
      body.objectStorage = {
        namespace: objectStorage.namespace,
        bucket: objectStorage.bucket,
        object: objectStorage.object
      };
    } else {
      body.dataBase64 = proofFile.dataBase64 || '';
    }

    return body;
  };

  /**
   * Object Storage key for the proof, when you keep the file (recommended, so
   * the support team can open the original).
   *
   * Example: proofs/2026/08/ORD-4481920/1723291200000-supplier-email.png
   */
  PageModule.prototype.buildProofObjectName = function (request, fileName, now) {
    now = now || new Date();
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    var order = squash(request && request.orderNumber).toUpperCase() || 'UNKNOWN';
    var safeName = norm(fileName)
      .replace(/[^A-Za-z0-9._-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/-*\./g, '.')
      .replace(/^-|-$/g, '') || 'proof';

    return 'proofs/' + now.getFullYear() + '/' + pad(now.getMonth() + 1) + '/' +
      order + '/' + now.getTime() + '-' + safeName;
  };

  /* =========================================================================
   * 5. Presenting the verdict
   * ========================================================================= */

  /**
   * Turn the service verdict into display state for the page.
   *
   * @param {Object} verdict  response from the validation endpoint
   * @returns {Object}
   *   {
   *     decision, allowSubmit, requiresReview, severity, badgeLabel,
   *     title, message, likelihoodPct, detailLines[], evidenceLines[],
   *     canRetry, verdictAvailable
   *   }
   *   `severity` maps to oj-messages ('confirmation' | 'warning' | 'error').
   */
  PageModule.prototype.interpretVerdict = function (verdict) {
    if (!verdict || !verdict.decision) {
      return {
        decision: 'UNKNOWN',
        verdictAvailable: false,
        allowSubmit: false,
        requiresReview: true,
        severity: 'error',
        badgeLabel: 'Not checked',
        title: 'The attachment has not been checked yet',
        message: 'Attach a proof and wait for the automated check to finish before submitting.',
        likelihoodPct: 0,
        detailLines: [],
        evidenceLines: [],
        canRetry: true
      };
    }

    var pct = typeof verdict.confidencePct === 'number'
      ? verdict.confidencePct
      : Math.round((Number(verdict.documentLikelihood) || 0) * 100);

    // No `evidence` block at all means the text was never analysed (bad request
    // or service outage) — say nothing rather than implying the proof is weak.
    var evidence = verdict.evidence;
    var evidenceLines = [];
    if (evidence) {
      if (evidence.supplierConfirmsNoShip) evidenceLines.push('Supplier states the order will not ship.');
      if (evidence.supplierConfirmsNoBill) evidenceLines.push('Supplier states the order will not be billed.');
      if (evidence.orderNumberFound) evidenceLines.push('The order number appears in the attachment.');
      if (evidence.supplierNameFound) evidenceLines.push('The supplier name appears in the attachment.');
      if (!evidenceLines.length) {
        evidenceLines.push('No supplier no-ship / no-bill wording was found in the attachment.');
      }
    }

    var base = {
      decision: verdict.decision,
      verdictAvailable: true,
      likelihoodPct: pct,
      detailLines: (verdict.reasons || []).slice(),
      evidenceLines: evidenceLines
    };

    if (verdict.decision === 'ACCEPTED') {
      return Object.assign(base, {
        allowSubmit: true,
        requiresReview: false,
        severity: 'confirmation',
        badgeLabel: 'Proof accepted',
        title: 'Attachment looks like a valid document',
        message: 'The automated check recognised your attachment as a document or screenshot (' +
          pct + '% confidence). You can submit the request.',
        canRetry: true
      });
    }

    // Our own outage — do not blame the requester's attachment for it.
    if (verdict.status === 'SERVICE_ERROR') {
      return Object.assign(base, {
        allowSubmit: true,
        requiresReview: true,
        severity: 'warning',
        badgeLabel: 'Check unavailable',
        title: 'The automated check could not run',
        message: 'The attachment check is temporarily unavailable. You can submit the request ' +
          'now and the support team will review the attachment by hand.',
        canRetry: true
      });
    }

    if (verdict.decision === 'NEEDS_REVIEW') {
      return Object.assign(base, {
        allowSubmit: true,
        requiresReview: true,
        severity: 'warning',
        badgeLabel: 'Manual review',
        title: 'Attachment will be reviewed by the support team',
        message: 'The automated check was not confident that this is a readable document or ' +
          'screenshot (' + pct + '% confidence). You can still submit — the support team will ' +
          'check it by hand, which takes longer. A clearer, full-size screenshot is usually ' +
          'approved straight away.',
        canRetry: true
      });
    }

    return Object.assign(base, {
      allowSubmit: false,
      requiresReview: true,
      severity: 'error',
      badgeLabel: 'Proof rejected',
      title: 'That attachment cannot be used as proof',
      message: 'The automated check could not recognise your attachment as a document or ' +
        'screenshot. Attach the supplier email or a screenshot of it showing that they will ' +
        'not ship or bill this order.',
      canRetry: true
    });
  };

  /**
   * Can the request be submitted right now? Combines form validity, the
   * attachment, and the verdict, so one expression can drive the button's
   * `disabled` attribute.
   *
   * @returns {{canSubmit: Boolean, blockers: Array<String>}}
   */
  PageModule.prototype.getSubmitState = function (request, proofFile, verdict, today) {
    var blockers = [];

    var form = this.validateRequestForm(request, today);
    if (!form.valid) blockers = blockers.concat(form.messages);

    if (!proofFile || proofFile.ok !== true) {
      blockers.push('Attach a proof from the supplier (email or screenshot).');
    } else {
      var view = this.interpretVerdict(verdict);
      if (!view.verdictAvailable) blockers.push('Wait for the automated attachment check to finish.');
      else if (!view.allowSubmit) blockers.push(view.title + '.');
    }

    return { canSubmit: blockers.length === 0, blockers: blockers };
  };

  /* =========================================================================
   * 6. The payload we persist
   * ========================================================================= */

  /**
   * Build the record written to the OrderCancellationRequest Business Object
   * (or POSTed to your own service). Everything the support team needs to
   * triage without re-running the models is flattened onto the row; the full
   * verdict is kept as JSON for audit.
   *
   * @param {Object} request     the form object
   * @param {Object} proofFile   output of prepareProofFile()
   * @param {Object} verdict     response from the validation endpoint
   * @param {Object} [options]   { proofObjectName, submittedBy, now }
   */
  PageModule.prototype.buildCancellationPayload = function (request, proofFile, verdict, options) {
    request = request || {};
    proofFile = proofFile || {};
    verdict = verdict || {};
    options = options || {};

    var now = options.now || new Date();
    var evidence = verdict.evidence || {};
    var extracted = verdict.extracted || {};
    var view = this.interpretVerdict(verdict);

    return {
      // --- the request ---
      orderNumber: norm(request.orderNumber),
      orderLineNumber: isBlank(request.orderLineNumber) ? null : Number(request.orderLineNumber),
      supplierName: norm(request.supplierName),
      reasonCode: norm(request.reasonCode),
      reasonDetail: norm(request.reasonDetail),
      supplierConfirmedOn: formatDateOnly(parseDate(request.supplierConfirmedOn)),
      requestedBy: norm(request.requestedBy),
      requesterEmail: norm(request.requesterEmail),
      requesterPhone: norm(request.requesterPhone),
      acknowledged: request.acknowledged === true,

      // --- workflow ---
      status: view.requiresReview ? 'PENDING_REVIEW' : 'SUBMITTED',
      submittedAt: now.toISOString(),
      submittedBy: norm(options.submittedBy) || norm(request.requesterEmail),

      // --- the attachment ---
      proofType: norm(request.proofType),
      proofFileName: proofFile.fileName || null,
      proofMimeType: proofFile.mimeType || null,
      proofSizeBytes: proofFile.sizeBytes || null,
      proofWidth: proofFile.width || null,
      proofHeight: proofFile.height || null,
      proofObjectName: options.proofObjectName || null,

      // --- what the models said (flattened for list views and reporting) ---
      proofDecision: verdict.decision || 'UNKNOWN',
      proofConfidencePct: view.likelihoodPct,
      proofDocumentLikelihood: verdict.documentLikelihood === undefined ? null : verdict.documentLikelihood,
      proofOcrWordCount: extracted.wordCount === undefined ? null : extracted.wordCount,
      proofOcrTextPreview: extracted.textPreview || null,
      proofSupplierConfirmsNoShip: evidence.supplierConfirmsNoShip === true,
      proofSupplierConfirmsNoBill: evidence.supplierConfirmsNoBill === true,
      proofOrderNumberFound: evidence.orderNumberFound === true,
      proofEvaluatedAt: verdict.evaluatedAt || now.toISOString(),
      proofPartialAnalysis: verdict.partial === true,

      // --- full audit trail ---
      proofVerdictJson: JSON.stringify(verdict)
    };
  };

  /** 'YYYY-MM-DD' or null — matches a VBCS Date (not DateTime) field. */
  function formatDateOnly(d) {
    if (!d) return null;
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  /**
   * One-line summary for the support team's queue / notification email.
   */
  PageModule.prototype.summarizeForSupport = function (payload) {
    payload = payload || {};
    var bits = [
      'Order ' + (payload.orderNumber || '?'),
      payload.supplierName || 'unknown supplier',
      (payload.reasonCode || 'NO_REASON'),
      'proof ' + (payload.proofDecision || 'UNKNOWN') + ' (' + (payload.proofConfidencePct || 0) + '%)'
    ];
    if (payload.proofSupplierConfirmsNoShip && payload.proofSupplierConfirmsNoBill) {
      bits.push('supplier confirms no ship + no bill');
    } else if (payload.proofSupplierConfirmsNoShip) {
      bits.push('supplier confirms no ship only');
    } else if (payload.proofSupplierConfirmsNoBill) {
      bits.push('supplier confirms no bill only');
    } else {
      bits.push('no confirmation wording found');
    }
    return bits.join(' | ');
  };

  return PageModule;
});
