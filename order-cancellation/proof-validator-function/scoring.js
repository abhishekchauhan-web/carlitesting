/**
 * scoring.js
 * ---------------------------------------------------------------------------
 * Turns raw OCI AI Vision / OCI Document Understanding responses into a single
 * verdict: "does this attachment look like a document or a screenshot?"
 *
 * This is the AUTHORITATIVE scorer. It runs inside the OCI Function (server
 * side) so a user cannot tamper with the result by editing the browser payload.
 * The VBCS page module only does cheap local checks (file type / size /
 * dimensions) and renders whatever verdict this file produces.
 *
 * Pure CommonJS, zero dependencies, no I/O — so it is trivially unit-testable
 * (see test/scoring.test.js).
 *
 * Signals used, in rough order of usefulness:
 *
 *   text      – how much machine-readable text OCR found, and how confidently.
 *               A document or a screenshot of an email is dense with text; a
 *               photo of a car, a selfie or a blank frame is not. This is the
 *               strongest single discriminator.
 *   layout    – are the OCR lines laid out like text (level, left-aligned into
 *               a few columns) rather than scattered like incidental text in a
 *               photo (a licence plate, a road sign, a T-shirt logo)?
 *   labels    – OCI Vision IMAGE_CLASSIFICATION / OBJECT_DETECTION labels,
 *               scored against a positive list ("Screenshot", "Document",
 *               "Text", "Paper", …) and a negative list ("Car", "Person",
 *               "Food", …).
 *   docType   – OCI Document Understanding DOCUMENT_CLASSIFICATION. Useful when
 *               it fires (INVOICE / RECEIPT / …) but screenshots legitimately
 *               come back as OTHERS, so it is weighted lightly and a bare
 *               OTHERS is treated as neutral rather than as a failure.
 *   geometry  – aspect ratio and pixel size. Weak, low weight: paper scans and
 *               screen captures both live in a predictable band of ratios, and
 *               a 120x90 thumbnail is not readable proof whatever else says.
 *
 * Every signal is optional. If a signal is missing (e.g. a PDF proof, where
 * Vision image classification does not apply) its weight is redistributed over
 * the signals that ARE present, instead of scoring it as zero.
 * ---------------------------------------------------------------------------
 */

'use strict';

/* =========================================================================
 * Tunables
 * ========================================================================= */

/**
 * Start from these and adjust once you have labelled examples of your real
 * supplier proofs. `acceptThreshold` / `reviewThreshold` are the two knobs the
 * support team will actually want to move.
 */
var DEFAULT_CONFIG = {
  // Decision boundaries on the final 0..1 documentLikelihood score.
  acceptThreshold: 0.72,
  reviewThreshold: 0.40,

  // Text density ramp (word counts from OCR).
  minWordCount: 12, // below this it is not a readable document
  strongWordCount: 60, // at/above this, text density is fully satisfied
  minMeanConfidence: 0.55, // OCR mean confidence we consider trustworthy

  // Signal weights. Renormalised over the signals actually present.
  weights: {
    text: 0.40,
    layout: 0.15,
    labels: 0.25,
    docType: 0.12,
    geometry: 0.08
  },

  // A negative label this confident, with no real text on the image, is an
  // instant reject (someone attached a photo of the car instead of the email).
  hardRejectLabelConfidence: 0.70,

  // Bonus applied when OCR text actually contains supplier no-ship / no-bill
  // wording — real proof text, not just "some document".
  evidenceBoost: 0.08,

  // How much of the OCR text to keep on the request record for triage.
  textPreviewChars: 400,

  /**
   * Vision labels that point at "document or screenshot".
   * Names are matched case-insensitively against the label name.
   */
  positiveLabels: [
    'screenshot', 'document', 'text', 'paper', 'font', 'handwriting', 'letter',
    'envelope', 'receipt', 'invoice', 'email', 'form', 'page', 'web page',
    'webpage', 'website', 'number', 'print', 'publication', 'paper product',
    'user interface', 'software', 'computer icon', 'website screenshot',
    'menu', 'table', 'spreadsheet', 'line', 'rectangle', 'parallel', 'brand',
    'logo', 'label', 'newspaper', 'book', 'writing', 'calligraphy', 'note'
  ],

  /** Vision labels that point at "this is a photo of a thing, not proof". */
  negativeLabels: [
    'vehicle', 'car', 'automobile', 'truck', 'van', 'suv', 'motorcycle',
    'wheel', 'tire', 'bumper', 'windshield', 'headlamp', 'engine', 'hood',
    'person', 'face', 'selfie', 'smile', 'hair', 'clothing', 'shoe',
    'food', 'drink', 'animal', 'dog', 'cat', 'bird', 'plant', 'tree',
    'flower', 'grass', 'sky', 'cloud', 'landscape', 'beach', 'water',
    'building', 'house', 'room', 'furniture', 'toy', 'sports equipment'
  ],

  /**
   * Document Understanding classes that confirm "this is a business document".
   * Anything else (including OTHERS) falls back to the neutral score.
   */
  knownDocumentTypes: [
    'INVOICE', 'RECEIPT', 'PURCHASE_ORDER', 'BANK_STATEMENT', 'CHECK',
    'PAYSLIP', 'TAX_FORM', 'RESUME', 'DRIVER_LICENSE', 'PASSPORT'
  ]
};

/* =========================================================================
 * Small helpers
 * ========================================================================= */

function clamp(n, lo, hi) {
  if (typeof n !== 'number' || isNaN(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

function norm(v) {
  return (v === null || v === undefined) ? '' : String(v).trim().toLowerCase();
}

function isArray(v) {
  return Array.isArray(v);
}

function round(n, places) {
  var f = Math.pow(10, places === undefined ? 3 : places);
  return Math.round(n * f) / f;
}

/** Merge a caller-supplied config over the defaults (one level deep). */
function withConfig(config) {
  var cfg = {};
  Object.keys(DEFAULT_CONFIG).forEach(function (k) { cfg[k] = DEFAULT_CONFIG[k]; });
  if (config) {
    Object.keys(config).forEach(function (k) {
      if (config[k] === undefined || config[k] === null) return;
      if (k === 'weights') {
        cfg.weights = {};
        Object.keys(DEFAULT_CONFIG.weights).forEach(function (w) {
          cfg.weights[w] = config.weights[w] !== undefined
            ? config.weights[w]
            : DEFAULT_CONFIG.weights[w];
        });
      } else {
        cfg[k] = config[k];
      }
    });
  }
  return cfg;
}

/**
 * Noisy-OR over a list of confidences: the probability that at least one of
 * them is right. Saturates at 1 instead of running away like a plain sum.
 */
function noisyOr(confidences) {
  var inverse = 1;
  confidences.forEach(function (c) {
    inverse *= (1 - clamp(c, 0, 1));
  });
  return 1 - inverse;
}

/** Does a label name match any entry in a keyword list? */
function matchesAny(labelName, keywords) {
  var n = norm(labelName);
  if (!n) return false;
  for (var i = 0; i < keywords.length; i++) {
    var kw = norm(keywords[i]);
    // whole-word-ish containment: "car" must not match "cardboard"
    if (n === kw) return true;
    if (n.indexOf(kw) !== -1) {
      var boundaryBefore = n.charAt(n.indexOf(kw) - 1);
      var boundaryAfter = n.charAt(n.indexOf(kw) + kw.length);
      var ok = function (ch) { return ch === '' || /[^a-z0-9]/.test(ch); };
      if (ok(boundaryBefore) && ok(boundaryAfter)) return true;
    }
  }
  return false;
}

/* =========================================================================
 * Response parsing (tolerant — OCI response shapes vary by API version)
 * ========================================================================= */

/**
 * Pull the bounding box of an OCR line/word into {left, top, right, bottom}
 * using normalised (0..1) coordinates. Returns null when there is no polygon.
 */
function boxOf(item) {
  var poly = item && (item.boundingPolygon || item.bounding_polygon);
  var verts = poly && (poly.normalizedVertices || poly.normalized_vertices || poly.vertices);
  if (!isArray(verts) || verts.length === 0) return null;
  var xs = [], ys = [];
  verts.forEach(function (v) {
    if (!v) return;
    var x = Number(v.x), y = Number(v.y);
    if (!isNaN(x)) xs.push(x);
    if (!isNaN(y)) ys.push(y);
  });
  if (!xs.length || !ys.length) return null;
  return {
    left: Math.min.apply(null, xs),
    right: Math.max.apply(null, xs),
    top: Math.min.apply(null, ys),
    bottom: Math.max.apply(null, ys)
  };
}

/**
 * Collect OCR words + lines from either service. Document Understanding
 * (TEXT_EXTRACTION) is preferred when present because it is page-aware;
 * Vision (TEXT_DETECTION) is the fallback for plain images.
 *
 * `attempted` is true whenever either service answered at all: we always ask
 * for text, so "a response with no words in it" means the attachment really
 * has no readable text — which is a finding, not a missing signal.
 *
 * @returns {{words: Array, lines: Array, source: String|null, attempted: Boolean,
 *            text: String, wordCount: Number, lineCount: Number,
 *            meanConfidence: Number|null}}
 */
function collectText(documentResponse, visionResponse) {
  var words = [], lines = [], source = null;
  var attempted = !!(documentResponse || visionResponse);

  if (documentResponse && isArray(documentResponse.pages) && documentResponse.pages.length) {
    documentResponse.pages.forEach(function (page) {
      if (isArray(page.words)) words = words.concat(page.words);
      if (isArray(page.lines)) lines = lines.concat(page.lines);
    });
    if (words.length || lines.length) source = 'DOCUMENT_UNDERSTANDING';
  }

  if (!source && visionResponse) {
    var imageText = visionResponse.imageText || visionResponse.image_text;
    if (imageText) {
      if (isArray(imageText.words)) words = words.concat(imageText.words);
      if (isArray(imageText.lines)) lines = lines.concat(imageText.lines);
      if (words.length || lines.length) source = 'VISION_TEXT_DETECTION';
    }
  }

  // Words are the reliable unit for density; fall back to splitting lines when
  // only line-level output is available.
  var wordCount = words.length;
  var textParts = [];
  var confidences = [];

  if (lines.length) {
    lines.forEach(function (l) {
      if (l && l.text) textParts.push(String(l.text));
      if (l && typeof l.confidence === 'number') confidences.push(l.confidence);
    });
  } else {
    words.forEach(function (w) {
      if (w && w.text) textParts.push(String(w.text));
    });
  }

  if (!confidences.length) {
    words.forEach(function (w) {
      if (w && typeof w.confidence === 'number') confidences.push(w.confidence);
    });
  }

  var text = textParts.join('\n');
  if (!wordCount) {
    wordCount = text.split(/\s+/).filter(function (t) { return t.length > 0; }).length;
  }

  var meanConfidence = null;
  if (confidences.length) {
    var sum = 0;
    confidences.forEach(function (c) { sum += c; });
    meanConfidence = sum / confidences.length;
  }

  return {
    words: words,
    lines: lines,
    source: source || (attempted ? 'NO_TEXT_FOUND' : null),
    attempted: attempted,
    text: text,
    wordCount: wordCount,
    lineCount: lines.length,
    meanConfidence: meanConfidence
  };
}

/**
 * Vision labels + detected objects, flattened to [{name, confidence, kind}].
 * OBJECT_DETECTION hits are strong evidence of a photo subject, so objects are
 * kept alongside classification labels.
 */
function collectLabels(visionResponse) {
  var out = [];
  if (!visionResponse) return out;

  var labels = visionResponse.labels || visionResponse.imageClassification;
  if (isArray(labels)) {
    labels.forEach(function (l) {
      if (l && l.name) out.push({ name: l.name, confidence: Number(l.confidence) || 0, kind: 'label' });
    });
  }

  var objects = visionResponse.imageObjects || visionResponse.image_objects;
  if (isArray(objects)) {
    objects.forEach(function (o) {
      if (o && o.name) out.push({ name: o.name, confidence: Number(o.confidence) || 0, kind: 'object' });
    });
  }

  return out;
}

/**
 * Document classification results, wherever the API put them (top level or
 * per page, snake or camel case).
 */
function collectDocumentTypes(documentResponse) {
  var out = [];
  if (!documentResponse) return out;

  var push = function (list) {
    if (!isArray(list)) return;
    list.forEach(function (t) {
      if (!t) return;
      var name = t.documentType || t.document_type || t.type;
      if (!name) return;
      out.push({ documentType: String(name), confidence: Number(t.confidence) || 0 });
    });
  };

  push(documentResponse.detectedDocumentTypes);
  push(documentResponse.detected_document_types);
  if (documentResponse.documentClassification) {
    push(documentResponse.documentClassification.documentTypes);
    push(documentResponse.documentClassification.document_types);
  }
  if (isArray(documentResponse.pages)) {
    documentResponse.pages.forEach(function (p) {
      push(p.detectedDocumentTypes);
      push(p.detected_document_types);
    });
  }

  return out;
}

/* =========================================================================
 * Individual signals — each returns {present, score, ...detail}
 * ========================================================================= */

/** How much readable text is there, and do we trust the OCR? */
function textSignal(textStats, cfg) {
  if (!textStats.attempted) {
    return { present: false, score: 0, wordCount: 0, reason: 'no OCR result available' };
  }

  var wc = textStats.wordCount;
  var density;
  if (wc <= 0) {
    density = 0;
  } else if (wc < cfg.minWordCount) {
    // Sparse text: a licence plate or a sign. Cap the contribution low.
    density = 0.30 * (wc / cfg.minWordCount);
  } else {
    var span = Math.max(1, cfg.strongWordCount - cfg.minWordCount);
    density = 0.30 + 0.70 * clamp((wc - cfg.minWordCount) / span, 0, 1);
  }

  // Confidence factor never zeroes the signal outright — bad lighting on a
  // genuine photo of a printed email should degrade, not disqualify.
  var confFactor = 1;
  if (typeof textStats.meanConfidence === 'number') {
    var lo = 0.30, hi = Math.max(cfg.minMeanConfidence + 0.20, 0.80);
    confFactor = 0.55 + 0.45 * clamp((textStats.meanConfidence - lo) / (hi - lo), 0, 1);
  }

  return {
    present: true,
    score: round(clamp(density * confFactor, 0, 1)),
    wordCount: wc,
    lineCount: textStats.lineCount,
    meanConfidence: textStats.meanConfidence === null ? null : round(textStats.meanConfidence),
    ocrSource: textStats.source
  };
}

/**
 * Is the text laid out like a page (level lines, aligned left edges) or
 * scattered across a photo?
 */
function layoutSignal(textStats) {
  var lines = (textStats.lines || []).map(function (l) {
    return { box: boxOf(l), raw: l };
  }).filter(function (l) { return !!l.box; });

  if (lines.length < 4) {
    return { present: false, score: 0, reason: 'fewer than 4 positioned lines' };
  }

  // 1. Level lines: top edge and bottom edge roughly parallel to the x-axis.
  var level = 0;
  lines.forEach(function (l) {
    var verts = (l.raw.boundingPolygon || {}).normalizedVertices;
    if (isArray(verts) && verts.length >= 2) {
      var skew = Math.abs(Number(verts[0].y) - Number(verts[1].y));
      if (!isNaN(skew) && skew < 0.02) level++;
    } else if ((l.box.bottom - l.box.top) < 0.12) {
      // No per-vertex data: a short vertical extent is a decent proxy.
      level++;
    }
  });

  // 2. Left-edge alignment: cluster left edges into 5%-of-width buckets and
  //    take the share held by the biggest bucket (documents have 1-3 columns).
  var buckets = {};
  lines.forEach(function (l) {
    var b = Math.round(l.box.left / 0.05);
    buckets[b] = (buckets[b] || 0) + 1;
  });
  var biggest = 0;
  Object.keys(buckets).forEach(function (k) {
    if (buckets[k] > biggest) biggest = buckets[k];
  });

  var levelShare = level / lines.length;
  var alignShare = biggest / lines.length;

  return {
    present: true,
    score: round(clamp(0.5 * levelShare + 0.5 * alignShare, 0, 1)),
    positionedLines: lines.length,
    levelShare: round(levelShare),
    leftAlignedShare: round(alignShare)
  };
}

/** Vision labels scored against the positive / negative keyword lists. */
function labelSignal(labels, cfg) {
  if (!labels.length) {
    return { present: false, score: 0, reason: 'no Vision labels available' };
  }

  var positives = [], negatives = [];
  labels.forEach(function (l) {
    if (matchesAny(l.name, cfg.positiveLabels)) positives.push(l);
    else if (matchesAny(l.name, cfg.negativeLabels)) negatives.push(l);
  });

  var posOr = noisyOr(positives.map(function (l) { return l.confidence; }));
  var negOr = noisyOr(negatives.map(function (l) { return l.confidence; }));

  var strongestNegative = null;
  negatives.forEach(function (l) {
    if (!strongestNegative || l.confidence > strongestNegative.confidence) strongestNegative = l;
  });

  return {
    present: true,
    score: round(clamp(posOr - negOr, 0, 1)),
    positive: positives.map(function (l) { return l.name + ':' + round(l.confidence, 2); }),
    negative: negatives.map(function (l) { return l.name + ':' + round(l.confidence, 2); }),
    strongestNegative: strongestNegative,
    positiveStrength: round(posOr),
    negativeStrength: round(negOr)
  };
}

/**
 * DOCUMENT_CLASSIFICATION. A named business-document class is a strong yes;
 * OTHERS is deliberately neutral, because screenshots of emails land there.
 */
function docTypeSignal(documentTypes, cfg) {
  if (!documentTypes.length) {
    return { present: false, score: 0, reason: 'no document classification available' };
  }

  var best = documentTypes[0];
  documentTypes.forEach(function (t) {
    if (t.confidence > best.confidence) best = t;
  });

  var known = cfg.knownDocumentTypes.some(function (k) {
    return norm(k) === norm(best.documentType);
  });

  return {
    present: true,
    score: known ? round(clamp(0.5 + 0.5 * best.confidence, 0, 1)) : 0.45,
    documentType: best.documentType,
    confidence: round(best.confidence),
    recognisedBusinessDocument: known
  };
}

/** Aspect ratio / pixel size / PDF-ness. Weak but cheap. */
function geometrySignal(meta) {
  meta = meta || {};
  var mime = norm(meta.mimeType);

  if (mime === 'application/pdf') {
    return { present: true, score: 0.90, note: 'PDF container is document-shaped by construction' };
  }

  var w = Number(meta.width), h = Number(meta.height);
  if (!w || !h || isNaN(w) || isNaN(h)) {
    return { present: false, score: 0, reason: 'image dimensions not supplied' };
  }

  var ratio = Math.max(w, h) / Math.min(w, h);
  var score;
  if (ratio >= 1.15 && ratio <= 2.40) score = 1.0; // A4/Letter scans and phone/desktop screenshots
  else if (ratio < 1.15) score = 0.75; // square-ish crop
  else if (ratio <= 3.20) score = 0.60; // tall crop of a long email thread
  else score = 0.30; // panorama / banner

  var longEdge = Math.max(w, h);
  if (longEdge < 320) score *= 0.5; // too small for anyone to read as proof
  else if (longEdge < 640) score *= 0.85;

  return {
    present: true,
    score: round(clamp(score, 0, 1)),
    width: w,
    height: h,
    aspectRatio: round(ratio, 2)
  };
}

/* =========================================================================
 * Business evidence: does the text actually say "we will not ship or bill"?
 * ========================================================================= */

var NO_SHIP_PATTERNS = [
  { re: /\b(will|shall)\s+not\s+(be\s+)?ship/i, label: 'will not ship' },
  { re: /\bwon'?t\s+(be\s+)?ship/i, label: "won't ship" },
  { re: /\bnot\s+(be\s+)?shipp?(ed|ing)\b/i, label: 'not being shipped' },
  { re: /\bdo\s+not\s+ship\b/i, label: 'do not ship' },
  { re: /\bno\s+(shipment|delivery)\b/i, label: 'no shipment' },
  { re: /\bstop(ped)?\s+(the\s+)?ship(ment|ping)?\b/i, label: 'shipment stopped' },
  { re: /\border\s+(has\s+been\s+)?cancell?ed\b/i, label: 'order cancelled' },
  { re: /\bcancell?(ation|ed|ing)\b/i, label: 'cancellation wording' },
  { re: /\bvoid(ed)?\b/i, label: 'voided' }
];

var NO_BILL_PATTERNS = [
  { re: /\b(will|shall)\s+not\s+(be\s+)?(bill|charg|invoic)/i, label: 'will not bill' },
  { re: /\bwon'?t\s+(be\s+)?(bill|charg|invoic)/i, label: "won't bill" },
  { re: /\bno\s+(charge|invoice|billing|cost)\b/i, label: 'no charge' },
  { re: /\bnot\s+be\s+(charged|billed|invoiced)\b/i, label: 'not be charged' },
  { re: /\bcredit\s+(memo|note|issued)\b/i, label: 'credit issued' },
  { re: /\bfull\s+refund\b|\brefund(ed|ing)?\b/i, label: 'refund' },
  { re: /\bzero\s+(balance|amount)\b/i, label: 'zero balance' },
  { re: /\bwaiv(e|ed|er)\b/i, label: 'charge waived' }
];

/** Strip everything but letters+digits, for tolerant identifier matching. */
function squash(v) {
  return norm(v).replace(/[^a-z0-9]/g, '');
}

/**
 * Look for supplier no-ship / no-bill confirmation language, plus the order
 * number and supplier name, in the OCR text.
 *
 * @param {String} text                OCR text
 * @param {Object} [context]           { orderNumber, supplierName }
 */
function checkCancellationEvidence(text, context) {
  context = context || {};
  var haystack = String(text || '');
  var squashed = squash(haystack);

  var matchedPhrases = [];
  var noShip = false, noBill = false;

  NO_SHIP_PATTERNS.forEach(function (p) {
    if (p.re.test(haystack)) { noShip = true; matchedPhrases.push(p.label); }
  });
  NO_BILL_PATTERNS.forEach(function (p) {
    if (p.re.test(haystack)) { noBill = true; matchedPhrases.push(p.label); }
  });

  var orderNumberFound = false;
  if (context.orderNumber && squash(context.orderNumber).length >= 4) {
    orderNumberFound = squashed.indexOf(squash(context.orderNumber)) !== -1;
  }

  var supplierNameFound = false;
  if (context.supplierName && squash(context.supplierName).length >= 3) {
    supplierNameFound = squashed.indexOf(squash(context.supplierName)) !== -1;
  }

  // Simple additive score, purely for support triage ordering.
  var score = 0;
  if (noShip) score += 0.40;
  if (noBill) score += 0.30;
  if (orderNumberFound) score += 0.20;
  if (supplierNameFound) score += 0.10;

  return {
    supplierConfirmsNoShip: noShip,
    supplierConfirmsNoBill: noBill,
    hasSupplierConfirmation: noShip || noBill,
    orderNumberFound: orderNumberFound,
    supplierNameFound: supplierNameFound,
    matchedPhrases: matchedPhrases.filter(function (p, i, a) { return a.indexOf(p) === i; }),
    score: round(clamp(score, 0, 1))
  };
}

/* =========================================================================
 * The verdict
 * ========================================================================= */

/**
 * Combine every available signal into one decision.
 *
 * @param {Object} input
 *   @param {Object} [input.vision]    raw analyzeImage response
 *   @param {Object} [input.document]  raw analyzeDocument response
 *   @param {Object} [input.meta]      { mimeType, width, height, sizeBytes, fileName }
 *   @param {Object} [input.context]   { orderNumber, supplierName }
 *   @param {Object} [input.config]    overrides for DEFAULT_CONFIG
 * @returns {Object} verdict — safe to persist straight onto the request record
 */
function evaluateProof(input) {
  input = input || {};
  var cfg = withConfig(input.config);
  var meta = input.meta || {};

  var textStats = collectText(input.document, input.vision);
  var labels = collectLabels(input.vision);
  var docTypes = collectDocumentTypes(input.document);

  var signals = {
    text: textSignal(textStats, cfg),
    layout: layoutSignal(textStats),
    labels: labelSignal(labels, cfg),
    docType: docTypeSignal(docTypes, cfg),
    geometry: geometrySignal(meta)
  };

  // Weighted mean over the signals that are actually present.
  var weightSum = 0, weighted = 0, missing = [];
  Object.keys(cfg.weights).forEach(function (key) {
    var s = signals[key];
    if (s && s.present) {
      weightSum += cfg.weights[key];
      weighted += cfg.weights[key] * s.score;
    } else {
      missing.push(key);
    }
  });

  var baseScore = weightSum > 0 ? weighted / weightSum : 0;

  var evidence = checkCancellationEvidence(textStats.text, input.context);
  var boosted = clamp(baseScore + (evidence.hasSupplierConfirmation ? cfg.evidenceBoost : 0), 0, 1);

  var reasons = [];

  // --- hard reject: a confident photo subject with no readable text ---
  var hardReject = false;
  var sn = signals.labels.strongestNegative;
  if (sn && sn.confidence >= cfg.hardRejectLabelConfidence &&
      signals.text.wordCount < cfg.minWordCount) {
    hardReject = true;
    reasons.push('Image is classified as "' + sn.name + '" (' +
      Math.round(sn.confidence * 100) + '%) and contains almost no readable text.');
  }
  if (signals.text.present && signals.text.wordCount === 0) {
    hardReject = true;
    reasons.push('No text could be read from the attachment.');
  }
  // Neither service answered. Geometry alone (a file we merely measured) must
  // never be enough to pass an attachment.
  if (!textStats.attempted || !weightSum) {
    hardReject = true;
    reasons.push('No usable analysis was returned for the attachment.');
  }

  var score = hardReject ? Math.min(boosted, cfg.reviewThreshold - 0.01) : boosted;

  var decision;
  if (hardReject) decision = 'REJECTED';
  else if (score >= cfg.acceptThreshold) decision = 'ACCEPTED';
  else if (score >= cfg.reviewThreshold) decision = 'NEEDS_REVIEW';
  else decision = 'REJECTED';

  // --- explain the outcome in words the requester can act on ---
  if (!hardReject) {
    if (signals.text.present) {
      if (signals.text.wordCount < cfg.minWordCount) {
        reasons.push('Only ' + signals.text.wordCount +
          ' words of text were found — proof should be readable text, not a photo of an object.');
      } else {
        reasons.push('Read ' + signals.text.wordCount + ' words of text from the attachment.');
      }
    }
    if (signals.labels.present && signals.labels.negativeStrength > signals.labels.positiveStrength) {
      reasons.push('Image content looks more like a photograph (' +
        signals.labels.negative.join(', ') + ') than a document.');
    } else if (signals.labels.present && signals.labels.positive.length) {
      reasons.push('Image content classified as ' + signals.labels.positive.slice(0, 4).join(', ') + '.');
    }
    if (signals.docType.present && signals.docType.recognisedBusinessDocument) {
      reasons.push('Recognised as a ' + signals.docType.documentType + ' document.');
    }
    if (signals.geometry.present && signals.geometry.score <= 0.5) {
      reasons.push('Attachment dimensions (' + signals.geometry.width + 'x' +
        signals.geometry.height + ') are unusual for a document or screen capture.');
    }
  }

  if (evidence.hasSupplierConfirmation) {
    reasons.push('Text mentions supplier confirmation wording: ' +
      evidence.matchedPhrases.slice(0, 4).join(', ') + '.');
  } else if (signals.text.wordCount >= cfg.minWordCount) {
    reasons.push('No explicit "will not ship / will not bill" wording was found in the text.');
  }
  if (evidence.orderNumberFound) reasons.push('The order number appears in the attachment.');

  return {
    decision: decision,
    documentLikelihood: round(score),
    confidencePct: Math.round(score * 100),
    baseScore: round(baseScore),
    thresholds: { accept: cfg.acceptThreshold, review: cfg.reviewThreshold },
    hardReject: hardReject,
    signals: signals,
    signalsMissing: missing,
    evidence: evidence,
    extracted: {
      ocrSource: textStats.source,
      wordCount: textStats.wordCount,
      lineCount: textStats.lineCount,
      meanConfidence: textStats.meanConfidence === null ? null : round(textStats.meanConfidence),
      textPreview: textStats.text.slice(0, cfg.textPreviewChars)
    },
    modelVersions: {
      imageClassification: input.vision && input.vision.imageClassificationModelVersion,
      textDetection: input.vision && input.vision.textDetectionModelVersion,
      objectDetection: input.vision && input.vision.objectDetectionModelVersion,
      documentClassification: input.document && input.document.documentClassificationModelVersion,
      textExtraction: input.document && input.document.textExtractionModelVersion
    },
    reasons: reasons
  };
}

module.exports = {
  DEFAULT_CONFIG: DEFAULT_CONFIG,
  evaluateProof: evaluateProof,
  checkCancellationEvidence: checkCancellationEvidence,
  collectText: collectText,
  collectLabels: collectLabels,
  collectDocumentTypes: collectDocumentTypes,
  // exported for tests / tuning
  _internals: {
    textSignal: textSignal,
    layoutSignal: layoutSignal,
    labelSignal: labelSignal,
    docTypeSignal: docTypeSignal,
    geometrySignal: geometrySignal,
    withConfig: withConfig,
    matchesAny: matchesAny,
    noisyOr: noisyOr
  }
};
