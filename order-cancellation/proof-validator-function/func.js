/**
 * func.js — OCI Function: "validate order-cancellation proof"
 * ---------------------------------------------------------------------------
 * A thin, signed proxy in front of two OCI AI services:
 *
 *   OCI AI Vision              -> analyzeImage  (IMAGE_CLASSIFICATION,
 *                                                OBJECT_DETECTION, TEXT_DETECTION)
 *   OCI Document Understanding -> analyzeDocument (DOCUMENT_CLASSIFICATION,
 *                                                  TEXT_EXTRACTION)
 *
 * Why a function at all? Calling the AI services requires an OCI request
 * signature. Signing in the browser would mean shipping a private key to every
 * requester, so the browser never talks to the AI services directly: VBCS calls
 * this function through API Gateway, the function signs with its own resource
 * principal, and scoring happens here where the requester cannot influence it.
 *
 * Request body (JSON)
 * -------------------
 * {
 *   "fileName":   "supplier-confirmation.png",
 *   "mimeType":   "image/png",
 *   "sizeBytes":  183422,
 *   "width":      1440,                 // optional, improves the geometry signal
 *   "height":     900,                  // optional
 *   "dataBase64": "iVBORw0KGgo...",     // OR use "objectStorage" below
 *   "objectStorage": { "namespace": "...", "bucket": "...", "object": "..." },
 *   "context":    { "orderNumber": "ORD-4481920", "supplierName": "Acme Parts" }
 * }
 *
 * Response body (JSON) — the verdict from scoring.js, plus timing/echo fields.
 * Thresholds are NOT accepted from the caller; they come from function config.
 * ---------------------------------------------------------------------------
 */

'use strict';

const fdk = require('@fnproject/fdk');
const common = require('oci-common');
const vision = require('oci-aivision');
const aidocument = require('oci-aidocument');

const scoring = require('./scoring');

/* =========================================================================
 * Configuration (set as function config / env vars, never from the caller)
 * ========================================================================= */

const COMPARTMENT_OCID = process.env.COMPARTMENT_OCID;
const MAX_FILE_BYTES = Number(process.env.MAX_FILE_BYTES || 5 * 1024 * 1024);
const VISION_CUSTOM_MODEL_ID = process.env.VISION_CUSTOM_MODEL_ID || '';

const SCORING_CONFIG = {};
if (process.env.ACCEPT_THRESHOLD) SCORING_CONFIG.acceptThreshold = Number(process.env.ACCEPT_THRESHOLD);
if (process.env.REVIEW_THRESHOLD) SCORING_CONFIG.reviewThreshold = Number(process.env.REVIEW_THRESHOLD);
if (process.env.MIN_WORD_COUNT) SCORING_CONFIG.minWordCount = Number(process.env.MIN_WORD_COUNT);

/** Mime types we will hand to the AI services. */
const IMAGE_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/tiff', 'image/bmp', 'image/webp'];
const DOCUMENT_TYPES = ['application/pdf', 'image/tiff'];
const ALLOWED_TYPES = IMAGE_TYPES.concat(['application/pdf']);

/* =========================================================================
 * Clients — built once per container, reused across invocations
 * ========================================================================= */

let clientsPromise = null;

function getClients() {
  if (!clientsPromise) {
    clientsPromise = (async () => {
      const provider = await common.ResourcePrincipalAuthenticationDetailsProvider.builder();
      return {
        visionClient: new vision.AIServiceVisionClient({ authenticationDetailsProvider: provider }),
        documentClient: new aidocument.AIServiceDocumentClient({ authenticationDetailsProvider: provider })
      };
    })().catch((err) => {
      clientsPromise = null; // let the next invocation retry
      throw err;
    });
  }
  return clientsPromise;
}

/* =========================================================================
 * Request builders
 * ========================================================================= */

function buildSource(body) {
  const os = body.objectStorage;
  if (os && os.namespace && os.bucket && os.object) {
    return {
      source: 'OBJECT_STORAGE',
      namespaceName: os.namespace,
      bucketName: os.bucket,
      objectName: os.object
    };
  }
  return { source: 'INLINE', data: body.dataBase64 };
}

function visionFeatures() {
  const features = [
    { featureType: 'IMAGE_CLASSIFICATION', maxResults: 10 },
    { featureType: 'OBJECT_DETECTION', maxResults: 10 },
    { featureType: 'TEXT_DETECTION' }
  ];
  // A custom Vision classifier trained on your own document/screenshot vs.
  // photo examples slots in here and its labels flow through the same scorer.
  if (VISION_CUSTOM_MODEL_ID) {
    features.push({
      featureType: 'IMAGE_CLASSIFICATION',
      modelId: VISION_CUSTOM_MODEL_ID,
      maxResults: 5
    });
  }
  return features;
}

function documentFeatures() {
  return [
    { featureType: 'DOCUMENT_CLASSIFICATION', maxResults: 5 },
    { featureType: 'TEXT_EXTRACTION', generateSearchablePdf: false }
  ];
}

/* =========================================================================
 * Service calls — each resolves to {ok, result} or {ok:false, error}
 * ========================================================================= */

async function callVision(clients, body) {
  const started = Date.now();
  try {
    const response = await clients.visionClient.analyzeImage({
      analyzeImageDetails: {
        features: visionFeatures(),
        image: buildSource(body),
        compartmentId: COMPARTMENT_OCID
      }
    });
    return {
      ok: true,
      ms: Date.now() - started,
      result: response.analyzeImageResult || response
    };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, error: describeError(err) };
  }
}

async function callDocumentUnderstanding(clients, body) {
  const started = Date.now();
  try {
    const response = await clients.documentClient.analyzeDocument({
      analyzeDocumentDetails: {
        features: documentFeatures(),
        document: buildSource(body),
        compartmentId: COMPARTMENT_OCID
      }
    });
    return {
      ok: true,
      ms: Date.now() - started,
      result: response.analyzeDocumentResult || response
    };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, error: describeError(err) };
  }
}

function describeError(err) {
  return {
    message: (err && err.message) || String(err),
    statusCode: (err && (err.statusCode || err.status)) || null,
    serviceCode: (err && err.serviceCode) || null
  };
}

/* =========================================================================
 * Input validation (server side — the browser's checks are only for UX)
 * ========================================================================= */

function validateBody(body) {
  if (!body || typeof body !== 'object') return 'Request body must be a JSON object.';
  if (!COMPARTMENT_OCID) return 'Function is misconfigured: COMPARTMENT_OCID is not set.';

  const hasInline = typeof body.dataBase64 === 'string' && body.dataBase64.length > 0;
  const os = body.objectStorage;
  const hasObject = !!(os && os.namespace && os.bucket && os.object);
  if (!hasInline && !hasObject) return 'Provide either dataBase64 or objectStorage {namespace, bucket, object}.';

  const mime = String(body.mimeType || '').toLowerCase();
  if (!mime) return 'mimeType is required.';
  if (ALLOWED_TYPES.indexOf(mime) === -1) {
    return 'Unsupported attachment type "' + mime + '". Allowed: ' + ALLOWED_TYPES.join(', ') + '.';
  }

  if (hasInline) {
    // base64 inflates by ~4/3; compare against the decoded size.
    const approxBytes = Math.floor(body.dataBase64.length * 3 / 4);
    if (approxBytes > MAX_FILE_BYTES) {
      return 'Attachment is too large (' + Math.round(approxBytes / 1024) + ' KB); limit is ' +
        Math.round(MAX_FILE_BYTES / 1024) + ' KB.';
    }
  }

  return null;
}

/* =========================================================================
 * Handler
 * ========================================================================= */

async function handler(input) {
  const started = Date.now();
  const body = typeof input === 'string' ? safeParse(input) : (input || {});

  const invalid = validateBody(body);
  if (invalid) {
    return {
      status: 'INVALID_REQUEST',
      decision: 'REJECTED',
      documentLikelihood: 0,
      confidencePct: 0,
      reasons: [invalid]
    };
  }

  const mime = String(body.mimeType).toLowerCase();
  const runVision = IMAGE_TYPES.indexOf(mime) !== -1;
  // Document Understanding handles PDFs and images; skip it for formats it
  // does not read (e.g. webp) so we don't burn a call on a guaranteed error.
  const runDocument = mime === 'application/pdf' ||
    DOCUMENT_TYPES.indexOf(mime) !== -1 ||
    ['image/jpeg', 'image/jpg', 'image/png'].indexOf(mime) !== -1;

  let clients;
  try {
    clients = await getClients();
  } catch (err) {
    return {
      status: 'SERVICE_ERROR',
      decision: 'NEEDS_REVIEW',
      documentLikelihood: 0,
      confidencePct: 0,
      reasons: ['Could not authenticate to OCI AI services: ' + describeError(err).message],
      errors: { auth: describeError(err) }
    };
  }

  const [visionOutcome, documentOutcome] = await Promise.all([
    runVision ? callVision(clients, body) : Promise.resolve(null),
    runDocument ? callDocumentUnderstanding(clients, body) : Promise.resolve(null)
  ]);

  const errors = {};
  if (visionOutcome && !visionOutcome.ok) errors.vision = visionOutcome.error;
  if (documentOutcome && !documentOutcome.ok) errors.document = documentOutcome.error;

  const visionResult = visionOutcome && visionOutcome.ok ? visionOutcome.result : null;
  const documentResult = documentOutcome && documentOutcome.ok ? documentOutcome.result : null;

  // Both services down: do not reject the requester for our own outage — park
  // the request for a human instead.
  if (!visionResult && !documentResult) {
    return {
      status: 'SERVICE_ERROR',
      decision: 'NEEDS_REVIEW',
      documentLikelihood: 0,
      confidencePct: 0,
      reasons: ['Automated attachment checks could not run; the request will be reviewed manually.'],
      errors: errors,
      timings: { totalMs: Date.now() - started }
    };
  }

  const verdict = scoring.evaluateProof({
    vision: visionResult,
    document: documentResult,
    meta: {
      mimeType: mime,
      width: body.width,
      height: body.height,
      sizeBytes: body.sizeBytes,
      fileName: body.fileName
    },
    context: body.context || {},
    config: SCORING_CONFIG
  });

  verdict.status = 'OK';
  verdict.partial = Object.keys(errors).length > 0;
  if (verdict.partial) {
    verdict.errors = errors;
    verdict.reasons.push('One of the two AI services did not respond; the score is based on the other.');
  }
  verdict.fileName = body.fileName || null;
  verdict.mimeType = mime;
  verdict.evaluatedAt = new Date().toISOString();
  verdict.timings = {
    visionMs: visionOutcome ? visionOutcome.ms : null,
    documentMs: documentOutcome ? documentOutcome.ms : null,
    totalMs: Date.now() - started
  };

  return verdict;
}

function safeParse(s) {
  try { return JSON.parse(s); } catch (e) { return null; }
}

fdk.handle(handler);

// Exported so the handler can be unit-tested without the Fn runtime.
module.exports = { handler: handler, validateBody: validateBody, buildSource: buildSource };
