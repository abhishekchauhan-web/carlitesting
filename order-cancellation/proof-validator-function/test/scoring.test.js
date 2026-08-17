/**
 * scoring.test.js — run with `npm test` (or `node test/scoring.test.js`).
 * No dependencies: node's built-in test runner + assert only.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');

const scoring = require('../scoring');
const { documentResponse, visionResponse } = require('./helpers');

/* =========================================================================
 * Sample proof texts
 * ========================================================================= */

const SUPPLIER_EMAIL = `
From: Dana Whitfield <dana.whitfield@acmeparts.com>
Sent: Monday, August 10, 2026 9:14 AM
To: Parts Procurement <parts@carvana.example>
Subject: RE: Order ORD-4481920 - cancellation confirmation
Hi Marcus,
Confirming that order ORD-4481920 for the two front control arms has been
cancelled on our side. The parts will not ship and you will not be billed
for this order. No invoice will be raised and the reserved stock has been
released back into inventory this morning.
Apologies for the delay in getting this sorted out for you.
Thanks,
Dana Whitfield
Inside Sales, Acme Parts Supply
Direct 480-555-0117
`;

const PACKING_SLIP = `
ACME PARTS SUPPLY
Packing slip 88-41203
Order ORD-4481920
Qty 2 Control arm front left
Qty 1 Bushing kit
Warehouse Phoenix AZ
Carrier ground service
Expected delivery August 14 2026
Total units three
Handled by night shift crew
`;

/* =========================================================================
 * End-to-end verdicts
 * ========================================================================= */

test('screenshot of a supplier email confirming no ship / no bill is accepted', () => {
  const verdict = scoring.evaluateProof({
    vision: visionResponse({
      text: SUPPLIER_EMAIL,
      labels: [
        { name: 'Screenshot', confidence: 0.94 },
        { name: 'Text', confidence: 0.92 },
        { name: 'Font', confidence: 0.88 },
        { name: 'Web page', confidence: 0.71 }
      ]
    }),
    document: documentResponse({
      text: SUPPLIER_EMAIL,
      documentTypes: [{ documentType: 'OTHERS', confidence: 0.58 }]
    }),
    meta: { mimeType: 'image/png', width: 1440, height: 900, sizeBytes: 214_003 },
    context: { orderNumber: 'ORD-4481920', supplierName: 'Acme Parts Supply' }
  });

  assert.strictEqual(verdict.decision, 'ACCEPTED');
  assert.ok(verdict.documentLikelihood >= 0.72, `score was ${verdict.documentLikelihood}`);
  assert.strictEqual(verdict.hardReject, false);
  assert.strictEqual(verdict.evidence.supplierConfirmsNoShip, true);
  assert.strictEqual(verdict.evidence.supplierConfirmsNoBill, true);
  assert.strictEqual(verdict.evidence.orderNumberFound, true);
  assert.strictEqual(verdict.evidence.supplierNameFound, true);
  assert.strictEqual(verdict.extracted.ocrSource, 'DOCUMENT_UNDERSTANDING');
});

test('photo of the vehicle instead of the proof is hard-rejected', () => {
  const verdict = scoring.evaluateProof({
    vision: visionResponse({
      text: 'TRD OFF ROAD',
      labels: [
        { name: 'Vehicle', confidence: 0.97 },
        { name: 'Car', confidence: 0.96 },
        { name: 'Wheel', confidence: 0.91 },
        { name: 'Tire', confidence: 0.86 }
      ],
      objects: [{ name: 'Car', confidence: 0.95 }]
    }),
    meta: { mimeType: 'image/jpeg', width: 4032, height: 3024, sizeBytes: 3_100_000 },
    context: { orderNumber: 'ORD-4481920' }
  });

  assert.strictEqual(verdict.decision, 'REJECTED');
  assert.strictEqual(verdict.hardReject, true);
  assert.ok(verdict.documentLikelihood < verdict.thresholds.review);
  assert.match(verdict.reasons.join(' '), /classified as "Vehicle"/);
});

test('scanned PDF letter is accepted from Document Understanding alone', () => {
  const verdict = scoring.evaluateProof({
    // No Vision call at all — PDFs only go to Document Understanding.
    document: documentResponse({
      text: SUPPLIER_EMAIL,
      mimeType: 'application/pdf',
      documentTypes: [{ documentType: 'OTHERS', confidence: 0.61 }]
    }),
    meta: { mimeType: 'application/pdf', sizeBytes: 96_400 },
    context: { orderNumber: 'ORD-4481920' }
  });

  assert.strictEqual(verdict.decision, 'ACCEPTED');
  assert.strictEqual(verdict.signals.labels.present, false);
  assert.ok(verdict.signalsMissing.includes('labels'));
  assert.ok(verdict.documentLikelihood >= 0.72, `score was ${verdict.documentLikelihood}`);
});

test('a missing signal is redistributed, not scored as zero', () => {
  const doc = documentResponse({
    text: SUPPLIER_EMAIL,
    documentTypes: [{ documentType: 'OTHERS', confidence: 0.6 }]
  });
  const meta = { mimeType: 'image/png', width: 1440, height: 900 };

  const withVision = scoring.evaluateProof({
    vision: visionResponse({
      text: SUPPLIER_EMAIL,
      labels: [{ name: 'Screenshot', confidence: 0.93 }, { name: 'Text', confidence: 0.9 }]
    }),
    document: doc,
    meta
  });
  const withoutVision = scoring.evaluateProof({ document: doc, meta });

  assert.strictEqual(withVision.decision, 'ACCEPTED');
  assert.strictEqual(withoutVision.decision, 'ACCEPTED');
  assert.ok(
    Math.abs(withVision.documentLikelihood - withoutVision.documentLikelihood) < 0.15,
    `scores diverged too far: ${withVision.documentLikelihood} vs ${withoutVision.documentLikelihood}`
  );
});

test('sparse, low-confidence photograph of a slip lands in manual review', () => {
  const verdict = scoring.evaluateProof({
    vision: visionResponse({
      text: 'ACME PARTS SUPPLY\nPacking slip 88-41203\nQty 2 control arm\nPhoenix AZ',
      confidence: 0.42,
      skew: 0.05,
      labels: [
        { name: 'Paper', confidence: 0.62 },
        { name: 'Text', confidence: 0.51 },
        { name: 'Hand', confidence: 0.38 }
      ]
    }),
    meta: { mimeType: 'image/jpeg', width: 900, height: 1200, sizeBytes: 480_000 },
    context: { orderNumber: 'ORD-4481920' }
  });

  assert.strictEqual(verdict.decision, 'NEEDS_REVIEW');
  assert.strictEqual(verdict.hardReject, false);
  assert.ok(verdict.documentLikelihood >= verdict.thresholds.review);
  assert.ok(verdict.documentLikelihood < verdict.thresholds.accept);
});

test('an image with no readable text is rejected even when labels are neutral', () => {
  const verdict = scoring.evaluateProof({
    vision: visionResponse({
      labels: [{ name: 'Sky', confidence: 0.44 }, { name: 'Azure', confidence: 0.31 }]
    }),
    meta: { mimeType: 'image/png', width: 1200, height: 800 }
  });

  assert.strictEqual(verdict.decision, 'REJECTED');
  assert.strictEqual(verdict.hardReject, true);
  assert.match(verdict.reasons.join(' '), /No text could be read/);
});

test('no analysis at all is rejected rather than silently passed', () => {
  const verdict = scoring.evaluateProof({ meta: { mimeType: 'image/png' } });

  assert.strictEqual(verdict.decision, 'REJECTED');
  assert.strictEqual(verdict.hardReject, true);
  assert.match(verdict.reasons.join(' '), /No usable analysis/);
});

test('geometry alone cannot pass an attachment when no service answered', () => {
  // Document-shaped dimensions are the only signal available; without OCR or
  // labels there is nothing to say the file is a document at all.
  const verdict = scoring.evaluateProof({
    meta: { mimeType: 'image/png', width: 1240, height: 1754, sizeBytes: 300_000 }
  });

  assert.strictEqual(verdict.signals.geometry.score, 1);
  assert.strictEqual(verdict.decision, 'REJECTED');
  assert.strictEqual(verdict.hardReject, true);
});

test('a genuine document with no cancellation wording is not treated as proof', () => {
  const verdict = scoring.evaluateProof({
    document: documentResponse({
      text: PACKING_SLIP,
      documentTypes: [{ documentType: 'RECEIPT', confidence: 0.81 }]
    }),
    meta: { mimeType: 'image/png', width: 1000, height: 1400 },
    context: { orderNumber: 'ORD-4481920' }
  });

  // It *is* a document, so the attachment check passes...
  assert.strictEqual(verdict.decision, 'ACCEPTED');
  // ...but it does not evidence a supplier no-ship/no-bill confirmation.
  assert.strictEqual(verdict.evidence.hasSupplierConfirmation, false);
  assert.strictEqual(verdict.evidence.orderNumberFound, true);
  assert.match(verdict.reasons.join(' '), /No explicit "will not ship \/ will not bill" wording/);
});

/* =========================================================================
 * Evidence extraction
 * ========================================================================= */

test('order number matching ignores punctuation and case', () => {
  const a = scoring.checkCancellationEvidence('Ref: ord 4481920 cancelled', { orderNumber: 'ORD-4481920' });
  assert.strictEqual(a.orderNumberFound, true);

  const b = scoring.checkCancellationEvidence('Ref: ORD-4481921 cancelled', { orderNumber: 'ORD-4481920' });
  assert.strictEqual(b.orderNumberFound, false);
});

test('no-bill wording is detected independently of no-ship wording', () => {
  const shipOnly = scoring.checkCancellationEvidence('We have stopped the shipment for you.');
  assert.strictEqual(shipOnly.supplierConfirmsNoShip, true);
  assert.strictEqual(shipOnly.supplierConfirmsNoBill, false);

  const billOnly = scoring.checkCancellationEvidence('There will be no charge on your account.');
  assert.strictEqual(billOnly.supplierConfirmsNoShip, false);
  assert.strictEqual(billOnly.supplierConfirmsNoBill, true);
});

test('unrelated text produces no evidence and a zero score', () => {
  const none = scoring.checkCancellationEvidence('Thanks for the quick call earlier today.', {
    orderNumber: 'ORD-4481920'
  });
  assert.strictEqual(none.hasSupplierConfirmation, false);
  assert.strictEqual(none.score, 0);
  assert.deepStrictEqual(none.matchedPhrases, []);
});

/* =========================================================================
 * Internals worth pinning down
 * ========================================================================= */

test('label matching respects word boundaries', () => {
  const { matchesAny } = scoring._internals;
  assert.strictEqual(matchesAny('Motor vehicle', ['vehicle']), true);
  assert.strictEqual(matchesAny('Cardboard', ['car']), false);
  assert.strictEqual(matchesAny('Carton', ['car']), false);
  assert.strictEqual(matchesAny('Car', ['car']), true);
});

test('thresholds are configurable', () => {
  const input = {
    document: documentResponse({
      text: SUPPLIER_EMAIL,
      documentTypes: [{ documentType: 'OTHERS', confidence: 0.6 }]
    }),
    meta: { mimeType: 'image/png', width: 1440, height: 900 }
  };

  const relaxed = scoring.evaluateProof(input);
  assert.strictEqual(relaxed.decision, 'ACCEPTED');

  // Raise the bar just above what this proof scored: same proof, new outcome.
  const strict = scoring.evaluateProof(Object.assign({
    config: { acceptThreshold: Math.min(1, relaxed.documentLikelihood + 0.005) }
  }, input));
  assert.strictEqual(strict.decision, 'NEEDS_REVIEW');
  assert.strictEqual(strict.documentLikelihood, relaxed.documentLikelihood);
});

test('text preview is truncated so we do not persist whole documents', () => {
  const verdict = scoring.evaluateProof({
    document: documentResponse({ text: SUPPLIER_EMAIL }),
    meta: { mimeType: 'image/png', width: 1440, height: 900 },
    config: { textPreviewChars: 50 }
  });
  assert.strictEqual(verdict.extracted.textPreview.length, 50);
});
