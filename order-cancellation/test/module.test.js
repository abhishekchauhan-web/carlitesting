/**
 * module.test.js — tests for OrderCancellationModule.js (the VBCS page module).
 *
 * Run with:  node test/module.test.js     (from the order-cancellation folder)
 *
 * The page module is an AMD module, so we shim `define` to get the constructor
 * out of it. No dependencies: node's built-in test runner + assert only.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

/* =========================================================================
 * Load the AMD page module
 * ========================================================================= */

function loadPageModule() {
  const modulePath = path.join(__dirname, '..', 'OrderCancellationModule.js');
  let Ctor = null;
  global.define = function (deps, factory) { Ctor = factory(); };
  try {
    delete require.cache[require.resolve(modulePath)];
    require(modulePath);
  } finally {
    delete global.define;
  }
  assert.ok(Ctor, 'page module did not call define()');
  return new Ctor();
}

const pm = loadPageModule();
const TODAY = new Date(2026, 7, 17); // 17 Aug 2026, local time

/** A form that passes every rule, so each test can break exactly one thing. */
function validRequest(overrides) {
  return Object.assign({
    orderNumber: 'ORD-4481920',
    orderLineNumber: '2',
    supplierName: 'Acme Parts Supply',
    reasonCode: 'SUPPLIER_CANNOT_FULFILL',
    reasonDetail: '',
    proofType: 'EMAIL_SCREENSHOT',
    supplierConfirmedOn: '2026-08-10',
    requestedBy: 'Marcus Hale',
    requesterEmail: 'marcus.hale@carvana.example',
    requesterPhone: '480-555-0117',
    acknowledged: true
  }, overrides || {});
}

function acceptedVerdict(overrides) {
  return Object.assign({
    status: 'OK',
    decision: 'ACCEPTED',
    documentLikelihood: 0.91,
    confidencePct: 91,
    reasons: ['Read 92 words of text from the attachment.'],
    evidence: {
      supplierConfirmsNoShip: true,
      supplierConfirmsNoBill: true,
      hasSupplierConfirmation: true,
      orderNumberFound: true,
      supplierNameFound: true,
      matchedPhrases: ['will not ship', "won't bill"],
      score: 1
    },
    extracted: { wordCount: 92, textPreview: 'From: Dana Whitfield', ocrSource: 'DOCUMENT_UNDERSTANDING' },
    evaluatedAt: '2026-08-17T09:20:00.000Z'
  }, overrides || {});
}

function preparedFile(overrides) {
  return Object.assign({
    ok: true,
    fileName: 'supplier-email.png',
    mimeType: 'image/png',
    sizeBytes: 214003,
    sizeLabel: '209 KB',
    width: 1440,
    height: 900,
    dataBase64: 'aWdub3JlZA=='
  }, overrides || {});
}

/* =========================================================================
 * Form validation
 * ========================================================================= */

test('a complete request passes validation', () => {
  const result = pm.validateRequestForm(validRequest(), TODAY);
  assert.deepStrictEqual(result.errors, {});
  assert.strictEqual(result.valid, true);
});

test('required fields are reported per field', () => {
  const result = pm.validateRequestForm({}, TODAY);
  assert.strictEqual(result.valid, false);
  ['orderNumber', 'supplierName', 'reasonCode', 'supplierConfirmedOn',
    'requestedBy', 'requesterEmail', 'acknowledged'].forEach((field) => {
    assert.ok(result.errors[field], `expected an error for ${field}`);
  });
  assert.strictEqual(result.messages.length, Object.keys(result.errors).length);
});

test('reason "OTHER" requires a written explanation', () => {
  const short = pm.validateRequestForm(validRequest({ reasonCode: 'OTHER', reasonDetail: 'dunno' }), TODAY);
  assert.ok(short.errors.reasonDetail);

  const explained = pm.validateRequestForm(
    validRequest({ reasonCode: 'OTHER', reasonDetail: 'Supplier merged the order into a later shipment.' }),
    TODAY
  );
  assert.strictEqual(explained.valid, true);
});

test('confirmation date must be real, not in the future, and not stale', () => {
  assert.ok(pm.validateRequestForm(validRequest({ supplierConfirmedOn: 'not a date' }), TODAY)
    .errors.supplierConfirmedOn);

  const future = pm.validateRequestForm(validRequest({ supplierConfirmedOn: '2026-09-01' }), TODAY);
  assert.match(future.errors.supplierConfirmedOn, /cannot be in the future/);

  const stale = pm.validateRequestForm(validRequest({ supplierConfirmedOn: '2025-11-01' }), TODAY);
  assert.match(stale.errors.supplierConfirmedOn, /re-confirm/);

  // Today itself is fine.
  assert.strictEqual(
    pm.validateRequestForm(validRequest({ supplierConfirmedOn: '2026-08-17' }), TODAY).valid,
    true
  );
});

test('the acknowledgement checkbox must be ticked', () => {
  const result = pm.validateRequestForm(validRequest({ acknowledged: false }), TODAY);
  assert.match(result.errors.acknowledged, /not to ship or bill/);
});

test('email and line number formats are checked', () => {
  assert.ok(pm.validateRequestForm(validRequest({ requesterEmail: 'marcus at carvana' }), TODAY)
    .errors.requesterEmail);
  assert.ok(pm.validateRequestForm(validRequest({ orderLineNumber: '2a' }), TODAY)
    .errors.orderLineNumber);
  // Blank line number means "cancel the whole order" and is allowed.
  assert.strictEqual(pm.validateRequestForm(validRequest({ orderLineNumber: '' }), TODAY).valid, true);
});

test('unknown reason codes are rejected, not passed through to the payload', () => {
  const result = pm.validateRequestForm(validRequest({ reasonCode: 'MADE_UP_CODE' }), TODAY);
  assert.match(result.errors.reasonCode, /from the list/);
});

/* =========================================================================
 * Attachment checks
 * ========================================================================= */

test('a normal screenshot passes the local file checks', () => {
  const result = pm.validateProofFile({ name: 'proof.png', type: 'image/png', size: 214003 });
  assert.strictEqual(result.valid, true);
  assert.strictEqual(result.mimeType, 'image/png');
});

test('iPhone HEIC photos are refused with a fix, not a bare error', () => {
  const result = pm.validateProofFile({ name: 'IMG_0421.HEIC', type: 'image/heic', size: 1_400_000 });
  assert.strictEqual(result.valid, false);
  assert.strictEqual(result.code, 'UNREADABLE_FORMAT');
  assert.match(result.message, /PNG, JPEG or PDF/);
});

test('unsupported and oversized files are refused', () => {
  assert.strictEqual(
    pm.validateProofFile({ name: 'proof.zip', type: 'application/zip', size: 5000 }).code,
    'UNSUPPORTED_TYPE'
  );
  assert.strictEqual(
    pm.validateProofFile({ name: 'huge.png', type: 'image/png', size: 9 * 1024 * 1024 }).code,
    'TOO_LARGE'
  );
  assert.strictEqual(
    pm.validateProofFile({ name: 'icon.png', type: 'image/png', size: 400 }).code,
    'TOO_SMALL'
  );
  assert.strictEqual(pm.validateProofFile(null).code, 'NO_FILE');
});

test('a missing browser mime type falls back to the file extension', () => {
  const ok = pm.validateProofFile({ name: 'scan.PDF', type: '', size: 90000 });
  assert.strictEqual(ok.valid, true);
  assert.strictEqual(ok.mimeType, 'application/pdf');

  const bad = pm.validateProofFile({ name: 'email.msg', type: '', size: 90000 });
  assert.strictEqual(bad.code, 'UNREADABLE_FORMAT');
});

test('prepareProofFile reads the file and reports a too-small image', async () => {
  const png = Buffer.from('fake-png-bytes-'.repeat(200));
  const file = { name: 'proof.png', type: 'image/png', size: png.length, _bytes: png };

  // Minimal FileReader stand-in; Image/URL stay undefined so dimensions are unknown.
  global.FileReader = class {
    readAsDataURL(f) {
      this.result = 'data:image/png;base64,' + f._bytes.toString('base64');
      if (this.onload) this.onload();
    }
  };
  try {
    const prepared = await pm.prepareProofFile([file]);
    assert.strictEqual(prepared.ok, true);
    assert.strictEqual(prepared.dataBase64, png.toString('base64'));
    assert.strictEqual(prepared.width, null, 'no Image support means unknown dimensions');
    assert.strictEqual(prepared.mimeType, 'image/png');

    // A rejected file short-circuits before any reading happens.
    const refused = await pm.prepareProofFile([{ name: 'x.zip', type: 'application/zip', size: 5000 }]);
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(refused.code, 'UNSUPPORTED_TYPE');
  } finally {
    delete global.FileReader;
  }
});

/* =========================================================================
 * Validation request + object naming
 * ========================================================================= */

test('the validation request carries context but never thresholds', () => {
  const body = pm.buildValidationRequest(preparedFile(), validRequest());
  assert.strictEqual(body.mimeType, 'image/png');
  assert.strictEqual(body.width, 1440);
  assert.strictEqual(body.dataBase64, 'aWdub3JlZA==');
  assert.strictEqual(body.context.orderNumber, 'ORD-4481920');
  assert.strictEqual(body.context.supplierName, 'Acme Parts Supply');
  assert.strictEqual(body.acceptThreshold, undefined);
  assert.strictEqual(body.config, undefined);
});

test('an Object Storage source replaces the inline payload', () => {
  const body = pm.buildValidationRequest(preparedFile(), validRequest(), {
    namespace: 'axaxnpcrorw5', bucket: 'cancellation-proofs', object: 'proofs/2026/08/x.png'
  });
  assert.strictEqual(body.dataBase64, undefined);
  assert.deepStrictEqual(body.objectStorage, {
    namespace: 'axaxnpcrorw5', bucket: 'cancellation-proofs', object: 'proofs/2026/08/x.png'
  });
});

test('proof object names are partitioned by date and order, and sanitised', () => {
  const name = pm.buildProofObjectName(
    validRequest(),
    'supplier email (final).png',
    new Date(2026, 7, 17, 10, 30)
  );
  assert.match(name, /^proofs\/2026\/08\/ORD4481920\/\d+-supplier-email-final\.png$/);
});

/* =========================================================================
 * Verdict presentation
 * ========================================================================= */

test('an accepted verdict unlocks submit', () => {
  const view = pm.interpretVerdict(acceptedVerdict());
  assert.strictEqual(view.allowSubmit, true);
  assert.strictEqual(view.requiresReview, false);
  assert.strictEqual(view.severity, 'confirmation');
  assert.strictEqual(view.likelihoodPct, 91);
  assert.ok(view.evidenceLines.length >= 2);
});

test('a needs-review verdict allows submit but flags the delay', () => {
  const view = pm.interpretVerdict(acceptedVerdict({
    decision: 'NEEDS_REVIEW', confidencePct: 55, documentLikelihood: 0.55
  }));
  assert.strictEqual(view.allowSubmit, true);
  assert.strictEqual(view.requiresReview, true);
  assert.strictEqual(view.severity, 'warning');
  assert.match(view.message, /takes longer/);
});

test('a rejected verdict blocks submit', () => {
  const view = pm.interpretVerdict({
    status: 'OK', decision: 'REJECTED', confidencePct: 12,
    reasons: ['Image is classified as "Vehicle" (97%) and contains almost no readable text.'],
    evidence: { supplierConfirmsNoShip: false, supplierConfirmsNoBill: false }
  });
  assert.strictEqual(view.allowSubmit, false);
  assert.strictEqual(view.severity, 'error');
  assert.match(view.detailLines.join(' '), /Vehicle/);
});

test('no verdict yet means submit stays locked', () => {
  const view = pm.interpretVerdict(null);
  assert.strictEqual(view.verdictAvailable, false);
  assert.strictEqual(view.allowSubmit, false);
  assert.deepStrictEqual(view.evidenceLines, []);
});

test('an AI service outage does not blame the attachment', () => {
  const view = pm.interpretVerdict({
    status: 'SERVICE_ERROR', decision: 'NEEDS_REVIEW', documentLikelihood: 0, confidencePct: 0,
    reasons: ['Automated attachment checks could not run; the request will be reviewed manually.']
  });
  assert.strictEqual(view.allowSubmit, true);
  assert.strictEqual(view.requiresReview, true);
  assert.strictEqual(view.badgeLabel, 'Check unavailable');
  assert.deepStrictEqual(view.evidenceLines, [], 'no text was analysed, so claim nothing about it');
});

/* =========================================================================
 * Submit gate
 * ========================================================================= */

test('submit is gated on the form, the file and the verdict together', () => {
  const ready = pm.getSubmitState(validRequest(), preparedFile(), acceptedVerdict(), TODAY);
  assert.deepStrictEqual(ready.blockers, []);
  assert.strictEqual(ready.canSubmit, true);

  const noFile = pm.getSubmitState(validRequest(), null, acceptedVerdict(), TODAY);
  assert.strictEqual(noFile.canSubmit, false);
  assert.match(noFile.blockers.join(' '), /Attach a proof/);

  const notChecked = pm.getSubmitState(validRequest(), preparedFile(), null, TODAY);
  assert.strictEqual(notChecked.canSubmit, false);
  assert.match(notChecked.blockers.join(' '), /automated attachment check/);

  const badForm = pm.getSubmitState(validRequest({ orderNumber: '' }), preparedFile(),
    acceptedVerdict(), TODAY);
  assert.strictEqual(badForm.canSubmit, false);
  assert.match(badForm.blockers.join(' '), /Order number is required/);
});

/* =========================================================================
 * Persisted payload
 * ========================================================================= */

test('an accepted request is persisted as SUBMITTED with flattened model output', () => {
  const payload = pm.buildCancellationPayload(validRequest(), preparedFile(), acceptedVerdict(), {
    proofObjectName: 'proofs/2026/08/ORD4481920/1-supplier-email.png',
    submittedBy: 'marcus.hale@carvana.example',
    now: new Date(Date.UTC(2026, 7, 17, 9, 21, 0))
  });

  assert.strictEqual(payload.status, 'SUBMITTED');
  assert.strictEqual(payload.orderNumber, 'ORD-4481920');
  assert.strictEqual(payload.orderLineNumber, 2);
  assert.strictEqual(payload.supplierConfirmedOn, '2026-08-10');
  assert.strictEqual(payload.proofDecision, 'ACCEPTED');
  assert.strictEqual(payload.proofConfidencePct, 91);
  assert.strictEqual(payload.proofSupplierConfirmsNoShip, true);
  assert.strictEqual(payload.proofSupplierConfirmsNoBill, true);
  assert.strictEqual(payload.proofOrderNumberFound, true);
  assert.strictEqual(payload.proofOcrWordCount, 92);
  assert.strictEqual(payload.submittedAt, '2026-08-17T09:21:00.000Z');
  // Full verdict retained for audit.
  assert.deepStrictEqual(JSON.parse(payload.proofVerdictJson).decision, 'ACCEPTED');
});

test('a needs-review request is persisted as PENDING_REVIEW', () => {
  const payload = pm.buildCancellationPayload(
    validRequest(),
    preparedFile(),
    acceptedVerdict({ decision: 'NEEDS_REVIEW', confidencePct: 51 }),
    {}
  );
  assert.strictEqual(payload.status, 'PENDING_REVIEW');
  assert.strictEqual(payload.proofConfidencePct, 51);
});

test('a whole-order cancellation stores a null line number', () => {
  const payload = pm.buildCancellationPayload(
    validRequest({ orderLineNumber: '' }), preparedFile(), acceptedVerdict(), {}
  );
  assert.strictEqual(payload.orderLineNumber, null);
});

test('the support summary states what the models actually found', () => {
  const payload = pm.buildCancellationPayload(validRequest(), preparedFile(), acceptedVerdict(), {});
  assert.match(pm.summarizeForSupport(payload), /ORD-4481920/);
  assert.match(pm.summarizeForSupport(payload), /no ship \+ no bill/);

  const weak = pm.buildCancellationPayload(validRequest(), preparedFile(), acceptedVerdict({
    evidence: { supplierConfirmsNoShip: true, supplierConfirmsNoBill: false }
  }), {});
  assert.match(pm.summarizeForSupport(weak), /no ship only/);
});

/* =========================================================================
 * Reference data
 * ========================================================================= */

test('reference lists are copies, so page state cannot corrupt them', () => {
  const first = pm.getReferenceLists();
  first.reasonCodes.length = 0;
  assert.ok(pm.getReferenceLists().reasonCodes.length > 0);
  assert.strictEqual(pm.getReferenceLists().maxFileLabel, '5.0 MB');
});

test('request defaults are a fresh object each time', () => {
  const a = pm.getRequestDefaults();
  a.orderNumber = 'dirty';
  assert.strictEqual(pm.getRequestDefaults().orderNumber, '');
});
