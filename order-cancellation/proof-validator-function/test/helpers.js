/**
 * helpers.js — build realistic OCI AI responses for the scoring tests.
 *
 * These mirror the fields scoring.js reads: OCR words/lines with normalised
 * bounding polygons, Vision labels/objects, and document classification.
 * Building them from plain text keeps the test cases readable instead of
 * checking in thousands of lines of captured JSON.
 */

'use strict';

/** Four normalised vertices, clockwise from top-left. */
function polygon(left, top, width, height, skew) {
  skew = skew || 0;
  return {
    normalizedVertices: [
      { x: left, y: top },
      { x: left + width, y: top + skew },
      { x: left + width, y: top + height + skew },
      { x: left, y: top + height }
    ]
  };
}

/**
 * Split text into OCR lines + words with plausible geometry.
 *
 * @param {String} text
 * @param {Object} [opts]
 *   confidence  mean OCR confidence to stamp on each line/word (default 0.95)
 *   left        left margin of the text block, 0..1 (default 0.08)
 *   skew        per-line vertical skew, simulating a photographed page (default 0)
 *   columns     number of distinct left edges to spread lines across (default 1)
 */
function ocrLines(text, opts) {
  opts = opts || {};
  var confidence = opts.confidence === undefined ? 0.95 : opts.confidence;
  var baseLeft = opts.left === undefined ? 0.08 : opts.left;
  var skew = opts.skew || 0;
  var columns = opts.columns || 1;

  var rawLines = String(text).split('\n')
    .map(function (l) { return l.trim(); })
    .filter(function (l) { return l.length > 0; });

  var lines = [];
  var words = [];
  var lineHeight = 0.022;
  var wordIndex = 0;

  rawLines.forEach(function (lineText, i) {
    var left = baseLeft + (i % columns) * 0.32;
    var top = 0.04 + i * 0.03;
    var width = Math.min(0.9 - left, 0.012 * lineText.length);
    var tokens = lineText.split(/\s+/);
    var wordIndexes = [];

    tokens.forEach(function (token, t) {
      var wLeft = left + (width * t) / tokens.length;
      var wWidth = (width / tokens.length) * 0.9;
      words.push({
        text: token,
        confidence: confidence,
        boundingPolygon: polygon(wLeft, top, wWidth, lineHeight, skew)
      });
      wordIndexes.push(wordIndex++);
    });

    lines.push({
      text: lineText,
      confidence: confidence,
      wordIndexes: wordIndexes,
      boundingPolygon: polygon(left, top, width, lineHeight, skew)
    });
  });

  return { lines: lines, words: words };
}

/**
 * An OCI Document Understanding analyzeDocument result.
 *
 * @param {Object} opts
 *   text          page text (optional)
 *   documentTypes [{documentType, confidence}] (optional)
 *   pageCount     defaults to 1
 *   plus anything ocrLines() accepts
 */
function documentResponse(opts) {
  opts = opts || {};
  var ocr = opts.text ? ocrLines(opts.text, opts) : { lines: [], words: [] };

  return {
    documentMetadata: { pageCount: opts.pageCount || 1, mimeType: opts.mimeType || 'image/png' },
    detectedDocumentTypes: opts.documentTypes || [],
    pages: [{
      pageNumber: 1,
      dimensions: { width: opts.width || 1000, height: opts.height || 1400, unit: 'PIXEL' },
      words: ocr.words,
      lines: ocr.lines,
      tables: [],
      documentFields: []
    }],
    documentClassificationModelVersion: '1.5.36',
    textExtractionModelVersion: '1.10.2'
  };
}

/**
 * An OCI AI Vision analyzeImage result.
 *
 * @param {Object} opts
 *   labels   [{name, confidence}]
 *   objects  [{name, confidence}]
 *   text     detected image text (optional)
 *   plus anything ocrLines() accepts
 */
function visionResponse(opts) {
  opts = opts || {};
  var ocr = opts.text ? ocrLines(opts.text, opts) : { lines: [], words: [] };

  return {
    labels: (opts.labels || []).map(function (l) {
      return { name: l.name, confidence: l.confidence };
    }),
    imageObjects: (opts.objects || []).map(function (o) {
      return {
        name: o.name,
        confidence: o.confidence,
        boundingPolygon: polygon(0.1, 0.1, 0.7, 0.7)
      };
    }),
    imageText: { words: ocr.words, lines: ocr.lines },
    imageClassificationModelVersion: '1.5.4',
    objectDetectionModelVersion: '1.4.1',
    textDetectionModelVersion: '1.7.0'
  };
}

module.exports = {
  polygon: polygon,
  ocrLines: ocrLines,
  documentResponse: documentResponse,
  visionResponse: visionResponse
};
