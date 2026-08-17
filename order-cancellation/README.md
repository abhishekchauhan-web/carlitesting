# Order cancellation requests, with ML-checked proof (VBCS + OCI AI)

A requester fills in a form to ask the support team to cancel a purchase order,
and attaches proof — usually a screenshot of the supplier's email — that the
supplier has confirmed they will **not ship and not bill** the order. Before the
request is accepted, the attachment is run through OCI AI models to check that it
actually *looks like a document or a screenshot*, rather than a photo of a car, a
selfie, or a blank frame.

- **`OrderCancellationModule.js`** – the VBCS page module (form validation, file
  handling, verdict rendering, payload building).
- **`proof-validator-function/`** – the OCI Function that calls the AI services
  and produces the verdict. `scoring.js` holds the decision logic.
- **`test/`** – tests for the page module.

---

## Contents

1. [How it fits together](#1-how-it-fits-together)
2. [How the ML check decides](#2-how-the-ml-check-decides)
3. [OCI setup](#3-oci-setup)
4. [VBCS setup](#4-vbcs-setup)
5. [The request page, step by step](#5-the-request-page-step-by-step)
6. [The support review page](#6-the-support-review-page)
7. [Tuning the model thresholds](#7-tuning-the-model-thresholds)
8. [Security, privacy and limits](#8-security-privacy-and-limits)
9. [Tests](#9-tests)
10. [Function reference](#10-function-reference)

---

## 1. How it fits together

```
  Browser (VBCS page)                VBCS server            OCI
  ┌──────────────────────┐        ┌──────────────┐      ┌─────────────────────────┐
  │ form + oj-file-picker│        │              │      │                         │
  │                      │        │  Service     │      │  OCI Function           │
  │ 1 local checks       │        │  connection  │      │  validate-cancellation- │
  │   (type/size/pixels) │        │  (signed,    │      │  proof                  │
  │ 2 read to base64 ────┼───────▶│  server-side)├─────▶│    │                    │
  │                      │        │              │      │    ├─▶ AI Vision        │
  │ 4 render verdict  ◀──┼────────┤              │◀─────┤    │   analyzeImage     │
  │ 5 submit (BO) ───────┼───────▶│  Business    │      │    └─▶ Document         │
  │                      │        │  Object      │      │        Understanding    │
  └──────────────────────┘        └──────────────┘      │        analyzeDocument  │
                                                        └─────────────────────────┘
        3 optional: PUT the original file to Object Storage (pre-authenticated
          request) so support can open it later
```

Three deliberate choices:

**The browser never calls the AI services.** Those calls need an OCI request
signature; signing in the page would mean shipping a private key to every
requester. VBCS calls the function through a service connection whose
authentication is evaluated **server side**, so no credential reaches the client.

**Scoring happens in the function, not in the page.** If the browser decided
whether a proof passed, a requester could flip the answer with dev tools. The
page module only does cheap local checks (is this even a PNG under 5 MB?) and
renders whatever the function returns. There is exactly one copy of the rules,
in `proof-validator-function/scoring.js`.

**A failed check does not always mean a refusal.** There are three outcomes —
`ACCEPTED`, `NEEDS_REVIEW`, `REJECTED` — because a real supplier email
photographed badly in a warehouse should slow the request down, not block it.
If the AI services themselves are unavailable, the request goes through as
`PENDING_REVIEW`; an outage on our side is not the requester's problem.

---

## 2. How the ML check decides

Two OCI services are called in parallel on the same attachment:

| Service | Features requested | What it contributes |
| --- | --- | --- |
| **OCI AI Vision** — `analyzeImage` | `IMAGE_CLASSIFICATION`, `OBJECT_DETECTION`, `TEXT_DETECTION` | scene labels (`Screenshot`, `Document`, `Text`, `Paper` vs. `Car`, `Person`, `Food`), detected objects, and OCR |
| **OCI Document Understanding** — `analyzeDocument` | `DOCUMENT_CLASSIFICATION`, `TEXT_EXTRACTION` | document class (`INVOICE`, `RECEIPT`, … / `OTHERS`) and page-aware OCR with line geometry |

`scoring.js` reduces those responses to five signals, each scored 0–1:

| Signal | Weight | What it measures |
| --- | --- | --- |
| `text` | 0.40 | how many words OCR read, and how confidently. The strongest discriminator: documents and screenshots are dense with text; photos of parts are not. |
| `labels` | 0.25 | Vision labels/objects scored against a positive list and a negative list (noisy-OR, then positives minus negatives). |
| `layout` | 0.15 | are the OCR lines level and aligned into a few left edges (a page), or scattered (incidental text in a photo — a licence plate, a sign)? |
| `docType` | 0.12 | `DOCUMENT_CLASSIFICATION`. A named business document scores high; **`OTHERS` is treated as neutral (0.45), not as a failure** — screenshots of emails legitimately land there. |
| `geometry` | 0.08 | aspect ratio and pixel size. Paper scans and screen captures both sit in a predictable ratio band; a 200×150 thumbnail is not readable proof whatever else says. |

Two behaviours worth knowing:

- **Missing signals are redistributed, not zeroed.** A PDF never goes to Vision,
  so `labels` is absent — its weight is spread over the remaining signals rather
  than scoring the PDF as if Vision had said "not a document".
- **Hard rejects bypass the arithmetic.** A confident negative label
  (`Vehicle` at 97%) combined with almost no readable text is an instant
  `REJECTED`, as is "OCR ran and found zero words".

The final score is compared against two thresholds:

```
  score ≥ 0.72   ACCEPTED       submit immediately
  score ≥ 0.40   NEEDS_REVIEW   submit, but queued for a human
  score <  0.40  REJECTED       ask for a different attachment
```

### The business evidence check

Separately from "is this a document", the OCR text is searched for the wording
the process actually requires — the supplier saying they will not ship and will
not bill — plus the order number and supplier name:

```json
"evidence": {
  "supplierConfirmsNoShip": true,
  "supplierConfirmsNoBill": true,
  "orderNumberFound": true,
  "supplierNameFound": true,
  "matchedPhrases": ["will not ship", "won't bill", "order cancelled"],
  "score": 1
}
```

This is **not** a gate. Regex over OCR text is far too blunt to auto-reject a
request on — suppliers phrase things in endless ways, and OCR drops characters.
It does two useful things: it adds a small confidence bonus when the wording is
present (real proof text, not just "some document"), and it lets the support
queue sort "supplier confirms no ship + no bill, order number matches" ahead of
"a document, but nothing about shipping in it". The final call stays with a
person.

If you want that call automated later, the honest route is an LLM check (OCI
Generative AI) over the extracted text rather than more regex — the OCR text is
already on the payload, so it slots in as a sixth signal without touching the
page.

---

## 3. OCI setup

### 3.1 Compartment and bucket

Create (or pick) a compartment, e.g. `order-cancellation`. If you want to keep
the original attachments — recommended, so support can open the real file —
create a private bucket `cancellation-proofs` in it, with a lifecycle rule that
deletes objects after your retention period.

### 3.2 Dynamic group and policies

The function authenticates with a **resource principal**, so no keys are stored
in it. Create a dynamic group `cancellation-proof-fns`:

```
ALL {resource.type = 'fnfunc', resource.compartment.id = '<compartment-ocid>'}
```

Then, in the compartment (or tenancy) policies:

```
allow dynamic-group cancellation-proof-fns to use ai-service-vision-family in compartment order-cancellation
allow dynamic-group cancellation-proof-fns to use ai-service-document-family in compartment order-cancellation

# only if you analyse files already in Object Storage rather than inline base64
allow dynamic-group cancellation-proof-fns to read objects in compartment order-cancellation where target.bucket.name = 'cancellation-proofs'
```

### 3.3 Deploy the function

```bash
cd proof-validator-function

# one-off: an application in a subnet with a service/NAT gateway
fn create app cancellation-proof --annotation oracle.com/oci/subnetIds='["<subnet-ocid>"]'

fn -v deploy --app cancellation-proof

fn config function cancellation-proof validate-cancellation-proof \
    COMPARTMENT_OCID  "<compartment-ocid>"
fn config function cancellation-proof validate-cancellation-proof ACCEPT_THRESHOLD "0.72"
fn config function cancellation-proof validate-cancellation-proof REVIEW_THRESHOLD "0.40"
fn config function cancellation-proof validate-cancellation-proof MAX_FILE_BYTES   "5242880"
```

Smoke-test it with a real screenshot:

```bash
base64 -w0 supplier-email.png > /tmp/proof.b64
jq -n --rawfile d /tmp/proof.b64 '{
  fileName:"supplier-email.png", mimeType:"image/png", width:1440, height:900,
  dataBase64:$d,
  context:{orderNumber:"ORD-4481920", supplierName:"Acme Parts Supply"}
}' | fn invoke cancellation-proof validate-cancellation-proof | jq '{decision, confidencePct, reasons, evidence}'
```

Function config (all optional except the first):

| Key | Default | Purpose |
| --- | --- | --- |
| `COMPARTMENT_OCID` | — | **required**; compartment the AI calls are billed to |
| `MAX_FILE_BYTES` | `5242880` | server-side size limit; keep in step with `MAX_FILE_BYTES` in the page module |
| `ACCEPT_THRESHOLD` | `0.72` | score at/above which a proof is accepted outright |
| `REVIEW_THRESHOLD` | `0.40` | score below which a proof is rejected |
| `MIN_WORD_COUNT` | `12` | fewer words than this is "not a readable document" |
| `VISION_CUSTOM_MODEL_ID` | — | OCID of a custom Vision classifier (see §7) |

### 3.4 Exposing the function to VBCS

Two supported options:

**A. VBCS calls the Functions invoke endpoint directly** (fewest moving parts).
The service connection uses OCI Signature v1 (§4.2) against:

```
POST https://<function-invoke-endpoint>/20181201/functions/<function-ocid>/actions/invoke
```

The API user needs `use functions-family` in the compartment.

**B. Put API Gateway in front** (choose this when you want throttling, CORS
control, an IDCS-token authorizer, or a stable URL that outlives the function).
Create a deployment with one route — `POST /proof/validate` → your function —
and give the gateway permission to invoke it:

```
allow any-user to use functions-family in compartment order-cancellation where ALL {request.principal.type = 'ApiGateway', request.resource.compartment.id = '<compartment-ocid>'}
```

Then point the service connection at the gateway route and protect it with an
authorizer — do not leave an unauthenticated public route that runs paid AI
calls.

---

## 4. VBCS setup

### 4.1 Business Object

Create `OrderCancellationRequest`. The fields match
`buildCancellationPayload()` exactly, so the payload can be assigned straight to
a create-record action.

| Field | Type | Notes |
| --- | --- | --- |
| `orderNumber` | String | required |
| `orderLineNumber` | Number | null = cancel the whole order |
| `supplierName` | String | |
| `reasonCode` | String | one of the codes in `getReferenceLists().reasonCodes` |
| `reasonDetail` | String (long) | required when `reasonCode = OTHER` |
| `supplierConfirmedOn` | Date | date only |
| `requestedBy` | String | |
| `requesterEmail` | String | |
| `requesterPhone` | String | |
| `acknowledged` | Boolean | requester's own attestation |
| `status` | String | `SUBMITTED` / `PENDING_REVIEW` / `APPROVED` / `REJECTED` / `CANCELLED_IN_SYSTEM` |
| `submittedAt` | Timestamp | |
| `submittedBy` | String | |
| `proofType` | String | |
| `proofFileName` / `proofMimeType` | String | |
| `proofSizeBytes` / `proofWidth` / `proofHeight` | Number | |
| `proofObjectName` | String | Object Storage key of the original |
| `proofDecision` | String | `ACCEPTED` / `NEEDS_REVIEW` / `REJECTED` |
| `proofConfidencePct` | Number | 0–100, for list views and reporting |
| `proofDocumentLikelihood` | Number | the raw 0–1 score |
| `proofOcrWordCount` | Number | |
| `proofOcrTextPreview` | String (long) | first 400 chars of OCR text |
| `proofSupplierConfirmsNoShip` | Boolean | |
| `proofSupplierConfirmsNoBill` | Boolean | |
| `proofOrderNumberFound` | Boolean | |
| `proofEvaluatedAt` | Timestamp | |
| `proofPartialAnalysis` | Boolean | true when only one of the two services answered |
| `proofVerdictJson` | String (long) | full verdict, for audit |
| `reviewedBy` / `reviewedAt` / `reviewNotes` | String / Timestamp / String | filled in by support |

Keep `proofVerdictJson`: when someone asks in three months why a request was
auto-accepted, that field and the model versions inside it are the answer.

### 4.2 Service connection — `proofValidator`

**Service connections → + → Define by endpoint**, `POST` to the URL from §3.4.

- Authentication: **Oracle Cloud Infrastructure API Signature Version 1**
  (tenancy OCID, user OCID, fingerprint, private key), or the gateway's scheme
  for option B.
- Authentication scope: **server-side** — VBCS signs from its backend and the
  browser never sees the credential.
- Request body: paste a sample from §3.3 so VBCS generates the type.
- Response body: paste a verdict so `decision`, `confidencePct`, `reasons`,
  `evidence` and `extracted` become typed fields.

### 4.3 Optional: Object Storage upload

To keep the original file, create a second connection that `PUT`s to a
pre-authenticated request (PAR) URL for the `cancellation-proofs` bucket, and
call it with the key from `buildProofObjectName()`. Generate write-only PARs
with a short expiry from a small function or your backend — do not embed a
long-lived PAR in the app.

Once the object exists you can send `objectStorage: {namespace, bucket, object}`
to the validator instead of `dataBase64` (`buildValidationRequest()` takes it as
a third argument). Prefer that route for large files: it keeps a multi-megabyte
base64 string out of the VBCS proxy.

### 4.4 Page module

Copy `OrderCancellationModule.js` over the page's JavaScript module, or merge its
prototype functions into the existing one.

---

## 5. The request page, step by step

### Variables

| Variable | Type | Purpose |
| --- | --- | --- |
| `request` | Object (structure of `getRequestDefaults()`) | the form |
| `refLists` | Object | option lists for the selects |
| `proofFile` | Object | output of `prepareProofFile()` |
| `verdict` | Object (type from the service response) | what the function returned |
| `verdictView` | Object | output of `interpretVerdict()`, bound to the UI |
| `formErrors` | Object | per-field messages |
| `checking` | Boolean | drives the spinner / disables submit while the call runs |

### `vbEnter` — initialise

1. **Call Module Function** `getRequestDefaults` → assign to `request`.
2. **Call Module Function** `getReferenceLists` → assign to `refLists`.
3. Bind the reason select's `options` to `{{ $variables.refLists.reasonCodes }}`
   and the proof-type select's to `{{ $variables.refLists.proofTypes }}`.
4. Bind the file picker's `accept` to
   `{{ $variables.refLists.allowedMimeTypes }}` and show
   `{{ $variables.refLists.maxFileLabel }}` in the hint text.

### File picker `ojSelect` — check the attachment

On `oj-file-picker`'s **ojSelect** event, one action chain:

1. **Assign** `checking = true`; `verdict = null`; `verdictView = null`.
2. **Call Module Function** `prepareProofFile`, argument
   `files = {{ $event.detail.files }}` → assign to `proofFile`.
   *(Runs the local checks, reads the file to base64, measures the image.)*
3. **If** `{{ $variables.proofFile.ok === false }}`:
   - **Fire Notification** with `{{ $variables.proofFile.message }}`
     (`type: error`), **Assign** `checking = false`, and **Return**. No ML call
     is made for a file that could never pass.
4. **Call Module Function** `buildValidationRequest`
   (`proofFile`, `request`) → the request body.
5. **Call REST** `proofValidator` with that body → assign the response to
   `verdict`.
   - On failure, **Assign**
     `verdict = {"status":"SERVICE_ERROR","decision":"NEEDS_REVIEW","reasons":["The automated check could not run."]}`
     so the page degrades to manual review instead of dead-ending.
6. **Call Module Function** `interpretVerdict` (`verdict`) → assign to
   `verdictView`.
7. **Assign** `checking = false`.

### Rendering the result

Bind one `oj-messages`/panel to `verdictView`:

| Bind | To |
| --- | --- |
| visible | `{{ $variables.verdictView.verdictAvailable }}` |
| severity | `{{ $variables.verdictView.severity }}` |
| summary | `{{ $variables.verdictView.title }}` |
| detail | `{{ $variables.verdictView.message }}` |
| badge | `{{ $variables.verdictView.badgeLabel }}` |
| confidence meter | `{{ $variables.verdictView.likelihoodPct }}` |
| "what we found" list | `{{ $variables.verdictView.detailLines }}` |
| "supplier confirmation" list | `{{ $variables.verdictView.evidenceLines }}` |

Show the requester *why* a proof was refused — `detailLines` carries text like
*"Image is classified as 'Vehicle' (97%) and contains almost no readable text."*
That single sentence removes most support tickets about the upload.

### Submit button

- `disabled`: `{{ $variables.checking || !$page.functions.getSubmitState($variables.request, $variables.proofFile, $variables.verdict).canSubmit }}`
  — or precompute it into a `submitState` variable on every change if you prefer
  keeping expressions short.
- Action chain:
  1. **Call Module Function** `validateRequestForm` (`request`) → assign
     `formErrors = result.errors`; if `result.valid` is false, **Return** (the
     per-field messages are already bound to the inputs).
  2. *(optional)* **Call Module Function** `buildProofObjectName`
     (`request`, `proofFile.fileName`) and **Call REST** to PUT the file to the
     bucket.
  3. **Call Module Function** `buildCancellationPayload`
     (`request`, `proofFile`, `verdict`, `{proofObjectName, submittedBy}`).
  4. **Create Record** on `OrderCancellationRequest` with that payload — it maps
     field-for-field.
  5. **Fire Notification**: "Request submitted" or, when
     `verdictView.requiresReview` is true, "Request submitted — the support team
     will review your attachment."
  6. **Assign** `request = getRequestDefaults()`, clear `proofFile`/`verdict`.

`buildCancellationPayload()` sets `status` itself: `SUBMITTED` when the proof was
accepted, `PENDING_REVIEW` when a human needs to look. Downstream automation can
key off `status = 'SUBMITTED'` alone.

---

## 6. The support review page

A table over `OrderCancellationRequest`, most useful sorted by
`proofDecision` then `submittedAt`:

| Column | Field |
| --- | --- |
| Order | `orderNumber` / `orderLineNumber` |
| Supplier | `supplierName` |
| Reason | `reasonCode` |
| Proof | `proofDecision` + `proofConfidencePct` as a badge |
| Confirms | ✓/✗ from `proofSupplierConfirmsNoShip` and `proofSupplierConfirmsNoBill` |
| Requested | `requestedBy`, `submittedAt` |

The detail panel should show `proofOcrTextPreview` next to the original file
(via a read PAR on `proofObjectName`), so a reviewer can confirm the decision
without re-running anything. Approve/Reject writes `status`, `reviewedBy`,
`reviewedAt`, `reviewNotes`.

Those review outcomes are the labelled dataset for §7 — worth capturing from
day one even if nobody trains a model for months.

---

## 7. Tuning the model thresholds

Start with the defaults, then let real traffic move them:

1. Run for a week or two with `ACCEPT_THRESHOLD` deliberately high (say `0.85`)
   so most requests land in review. Nothing is auto-rejected that a human does
   not see.
2. Compare `proofDecision` and `proofConfidencePct` against what reviewers
   actually decided. `proofVerdictJson.signals` shows which signal was wrong.
3. Move the thresholds with `fn config` — no redeploy, no VBCS change.
4. Adjust word-count and label lists in `scoring.js` if a specific supplier's
   format trips it up (a portal screenshot that is mostly a table, say).

**Custom Vision model (the real upgrade path).** Once you have a few hundred
reviewed attachments, train a custom OCI Vision image-classification model on
two classes — *document/screenshot* and *photo/other* — and set
`VISION_CUSTOM_MODEL_ID`. The function adds it as a second
`IMAGE_CLASSIFICATION` feature and its labels flow through the same scorer, so
the only change needed is the config value. A model trained on your own proofs
beats generic labels, particularly for supplier portals that look nothing like a
letter.

---

## 8. Security, privacy and limits

- **No OCI credentials in the browser.** The service connection's auth is
  server-side; the function uses a resource principal.
- **Thresholds are server-owned.** `buildValidationRequest()` deliberately sends
  no config, and the function ignores any that arrives. The verdict cannot be
  talked up from the page.
- **Local checks are UX, not security.** Every check the page makes is repeated
  in `validateBody()` in the function.
- **Attachments contain third-party data** — supplier names, staff names, email
  addresses, sometimes pricing. Keep the bucket private, keep the retention rule
  short, and note that only a 400-character OCR preview lands on the BO row;
  the full text is not persisted.
- **Cost.** Every attachment is two AI calls. The local checks exist partly to
  avoid paying for files that could never pass, and re-checking the same
  unchanged file should not re-call the service.
- **Size.** The page caps raw files at 5 MB (~6.7 MB as base64). Above that, use
  the Object Storage route rather than raising the cap: it keeps large payloads
  out of the VBCS proxy and the function's request body.
- **Multi-page PDFs.** Synchronous `analyzeDocument` is aimed at short
  documents. For long PDFs, either analyse the first page only (enough to answer
  "is this a document?") or move to an asynchronous processor job and store the
  verdict when it completes.
- **Availability.** If both AI services fail, the request is accepted as
  `PENDING_REVIEW` with `proofPartialAnalysis`/`SERVICE_ERROR` recorded. Failing
  closed here would block legitimate cancellations during an unrelated outage.

---

## 9. Tests

Both suites use node's built-in runner — no dependencies to install.

```bash
# scoring logic (the ML decision rules)
cd proof-validator-function && node test/scoring.test.js

# VBCS page module (form, file checks, verdict rendering, payload)
cd .. && node test/module.test.js
```

`proof-validator-function/test/helpers.js` builds realistic OCI responses from
plain text, so cases read as "an email screenshot", "a photo of the car", "a
blurry packing slip" rather than as pages of captured JSON. Add a case there
whenever a real attachment is scored wrongly — that is how the thresholds stay
honest.

---

## 10. Function reference

### `OrderCancellationModule.js` (VBCS page module)

| Function | Returns |
| --- | --- |
| `getRequestDefaults()` | a blank request object |
| `getReferenceLists()` | reason codes, proof types, allowed mime types, size limit |
| `validateRequestForm(request[, today])` | `{valid, errors, messages}` — `errors` keyed by field |
| `validateProofFile(file)` | `{valid, code, message, fileName, mimeType, sizeBytes}` |
| `readFileAsBase64(file)` | `Promise<String>` (no data-URL prefix) |
| `getImageDimensions(file)` | `Promise<{width, height}>` (nulls for PDFs) |
| `prepareProofFile(files)` | `Promise<{ok, …, dataBase64}>` — local checks + read + measure |
| `buildValidationRequest(proofFile, request[, objectStorage])` | request body for the validator |
| `buildProofObjectName(request, fileName[, now])` | Object Storage key, date/order partitioned |
| `interpretVerdict(verdict)` | display state: `allowSubmit`, `severity`, `title`, `message`, `detailLines`, `evidenceLines` |
| `getSubmitState(request, proofFile, verdict[, today])` | `{canSubmit, blockers}` |
| `buildCancellationPayload(request, proofFile, verdict[, options])` | the Business Object record |
| `summarizeForSupport(payload)` | one-line summary for the queue or a notification |

### `proof-validator-function/scoring.js`

| Function | Returns |
| --- | --- |
| `evaluateProof({vision, document, meta, context, config})` | the verdict: `decision`, `documentLikelihood`, `signals`, `evidence`, `extracted`, `reasons`, `modelVersions` |
| `checkCancellationEvidence(text[, context])` | no-ship / no-bill / order-number findings |
| `collectText(documentResponse, visionResponse)` | merged OCR words, lines, text, mean confidence |
| `collectLabels(visionResponse)` | flattened Vision labels + detected objects |
| `collectDocumentTypes(documentResponse)` | document classification results |
| `DEFAULT_CONFIG` | thresholds, weights, label lists |

All page-module functions are null-safe and do not mutate their inputs.
