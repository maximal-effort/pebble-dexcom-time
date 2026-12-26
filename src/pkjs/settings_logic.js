'use strict';

// Shared ES5 pure helpers for PKJS unit tests and settings validation/formatting.
// Keep each function self-contained (no outer closures or requires) for easy reuse.

var THRESH_MIN = 40;
var THRESH_MAX = 400;

function formatHour12(hour) {
  var h = Number(hour);
  if (!isFinite(h)) {
    h = 0;
  }
  h = Math.floor(h);
  if (h < 0) h = 0;
  if (h > 23) h = 23;
  var suffix = h < 12 ? 'AM' : 'PM';
  var display = h % 12;
  if (display === 0) display = 12;
  return String(display) + ':00 ' + suffix;
}

function formatWindowHr(val) {
  var n = Number(val);
  if (!isFinite(n) || n <= 0) {
    return '2 hrs';
  }
  if (Math.abs(n - 0.5) < 0.001) {
    return '30 min';
  }
  if (Math.abs(n - 1) < 0.001) {
    return '1 hr';
  }
  if (Math.abs(n - Math.floor(n)) < 0.001) {
    return String(Math.floor(n)) + ' hrs';
  }
  return n.toFixed(1) + ' hrs';
}

function parseStrictInt(raw) {
  if (raw === null || raw === undefined) {
    return null;
  }
  var s = String(raw).replace(/^\s+|\s+$/g, '');
  if (!/^\d+$/.test(s)) {
    return null;
  }
  var n = parseInt(s, 10);
  return isFinite(n) ? n : null;
}

function validateTargetRange(rawMin, rawMax) {
  var minLimit = 40;
  var maxLimit = 400;

  function parseVal(v) {
    if (v === null || v === undefined) {
      return null;
    }
    var s = String(v).replace(/^\s+|\s+$/g, '');
    if (!/^\d+$/.test(s)) {
      return null;
    }
    var n = parseInt(s, 10);
    return isFinite(n) ? n : null;
  }

  var tMin = parseVal(rawMin);
  var tMax = parseVal(rawMax);
  if (tMin === null || tMax === null) {
    return {
      valid: false,
      min: null,
      max: null,
      error: 'Enter whole numbers between 40 and 400 mg/dL.'
    };
  }
  if (tMin < minLimit || tMin > maxLimit || tMax < minLimit || tMax > maxLimit) {
    return {
      valid: false,
      min: null,
      max: null,
      error: 'Values must be between 40 and 400 mg/dL.'
    };
  }
  if (tMin >= tMax) {
    return {
      valid: false,
      min: null,
      max: null,
      error: 'Target Low (' + tMin + ') must be less than Target High (' + tMax + ').'
    };
  }
  return { valid: true, min: tMin, max: tMax, error: '' };
}

function validatePlotRange(rawMin, rawMax) {
  var minLimit = 40;
  var maxLimit = 400;

  function parseVal(v) {
    if (v === null || v === undefined) {
      return null;
    }
    var s = String(v).replace(/^\s+|\s+$/g, '');
    if (!/^\d+$/.test(s)) {
      return null;
    }
    var n = parseInt(s, 10);
    return isFinite(n) ? n : null;
  }

  var pMin = parseVal(rawMin);
  var pMax = parseVal(rawMax);
  if (pMin === null || pMax === null) {
    return {
      valid: false,
      min: null,
      max: null,
      error: 'Enter whole numbers between 40 and 400 mg/dL.'
    };
  }
  if (pMin < minLimit || pMin > maxLimit || pMax < minLimit || pMax > maxLimit) {
    return {
      valid: false,
      min: null,
      max: null,
      error: 'Values must be between 40 and 400 mg/dL.'
    };
  }
  if (pMin >= pMax) {
    return {
      valid: false,
      min: null,
      max: null,
      error: 'Bottom (' + pMin + ') must be less than Top (' + pMax + ').'
    };
  }
  return { valid: true, min: pMin, max: pMax, error: '' };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    THRESH_MIN: THRESH_MIN,
    THRESH_MAX: THRESH_MAX,
    formatHour12: formatHour12,
    formatWindowHr: formatWindowHr,
    parseStrictInt: parseStrictInt,
    validateTargetRange: validateTargetRange,
    validatePlotRange: validatePlotRange
  };
}
