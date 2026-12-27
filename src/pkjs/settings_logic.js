'use strict';

// Shared ES5 pure helpers for PKJS unit tests and settings validation/formatting.
// Keep each function self-contained (no outer closures or requires) for easy reuse.

var THRESH_MIN = 40;
var THRESH_MAX = 400;
var GLUCOSE_UNIT_MGDL = 'mgdl';
var GLUCOSE_UNIT_MMOL = 'mmol';
var MMOL_THRESH_MIN = 2.2;
var MMOL_THRESH_MAX = 22.2;

function normalizeGlucoseUnit(raw) {
  return raw === 'mmol' ? 'mmol' : 'mgdl';
}

function mgdlToMmol10(mgdl) {
  var n = Number(mgdl);
  if (!isFinite(n) || n <= 0) {
    return 0;
  }
  return Math.floor((Math.round(n) * 100000 + 90091) / 180182);
}

function mmol10ToMgdl(mmol10) {
  var n = Number(mmol10);
  if (!isFinite(n) || n <= 0) {
    return 0;
  }
  return Math.floor((Math.round(n) * 180182 + 50000) / 100000);
}

function formatGlucoseForUnit(mgdl, unit) {
  if (unit === 'mmol') {
    var m10 = mgdlToMmol10(mgdl);
    return (m10 / 10).toFixed(1);
  }
  return String(Math.round(Number(mgdl)));
}

function parseMmolTenths(raw) {
  if (raw === null || raw === undefined) {
    return null;
  }
  var s = String(raw).replace(/^\s+|\s+$/g, '');
  if (!/^\d+(?:[.,]\d)?$/.test(s)) {
    return null;
  }
  var parts = s.split(/[.,]/);
  var tenths = parseInt(parts[0], 10) * 10 + (parts.length > 1 ? parseInt(parts[1], 10) : 0);
  return isFinite(tenths) ? tenths : null;
}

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

function validateTargetRange(rawMin, rawMax, unit) {
  var isMmol = (unit === 'mmol');

  if (isMmol) {
    var minT = parseMmolTenths(rawMin);
    var maxT = parseMmolTenths(rawMax);
    if (minT === null || maxT === null) {
      return {
        valid: false,
        min: null,
        max: null,
        invalidMin: minT === null,
        invalidMax: maxT === null,
        error: 'Enter numbers with up to 1 decimal place between 2.2 and 22.2 mmol/L.'
      };
    }
    var minOut = (minT < 22 || minT > 222);
    var maxOut = (maxT < 22 || maxT > 222);
    if (minOut || maxOut) {
      var tErr;
      if (minOut && maxOut) {
        tErr = 'Values must be between 2.2 and 22.2 mmol/L.';
      } else if (minOut) {
        tErr = (minT >= maxT)
          ? 'Target Low must be 2.2 to 22.2 mmol/L (and below Target High).'
          : 'Target Low must be between 2.2 and 22.2 mmol/L.';
      } else {
        tErr = (minT >= maxT)
          ? 'Target High must be 2.2 to 22.2 mmol/L (and above Target Low).'
          : 'Target High must be between 2.2 and 22.2 mmol/L.';
      }
      return {
        valid: false,
        min: null,
        max: null,
        invalidMin: minOut,
        invalidMax: maxOut,
        error: tErr
      };
    }
    if (minT >= maxT) {
      return {
        valid: false,
        min: null,
        max: null,
        invalidMin: true,
        invalidMax: true,
        error: 'Target Low (' + (minT / 10).toFixed(1) + ') must be less than Target High (' + (maxT / 10).toFixed(1) + ').'
      };
    }
    return {
      valid: true,
      min: mmol10ToMgdl(minT),
      max: mmol10ToMgdl(maxT),
      displayMin: (minT / 10).toFixed(1),
      displayMax: (maxT / 10).toFixed(1),
      error: ''
    };
  }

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
      invalidMin: tMin === null,
      invalidMax: tMax === null,
      error: 'Enter whole numbers between 40 and 400 mg/dL.'
    };
  }
  var tMinOut = (tMin < minLimit || tMin > maxLimit);
  var tMaxOut = (tMax < minLimit || tMax > maxLimit);
  if (tMinOut || tMaxOut) {
    return {
      valid: false,
      min: null,
      max: null,
      invalidMin: tMinOut,
      invalidMax: tMaxOut,
      error: 'Values must be between 40 and 400 mg/dL.'
    };
  }
  if (tMin >= tMax) {
    return {
      valid: false,
      min: null,
      max: null,
      invalidMin: true,
      invalidMax: true,
      error: 'Target Low (' + tMin + ') must be less than Target High (' + tMax + ').'
    };
  }
  return { valid: true, min: tMin, max: tMax, error: '' };
}

function validatePlotRange(rawMin, rawMax, unit) {
  var isMmol = (unit === 'mmol');

  if (isMmol) {
    var minT = parseMmolTenths(rawMin);
    var maxT = parseMmolTenths(rawMax);
    if (minT === null || maxT === null) {
      return {
        valid: false,
        min: null,
        max: null,
        invalidMin: minT === null,
        invalidMax: maxT === null,
        error: 'Enter numbers with up to 1 decimal place between 2.2 and 22.2 mmol/L.'
      };
    }
    var pMinOut = (minT < 22 || minT > 222);
    var pMaxOut = (maxT < 22 || maxT > 222);
    if (pMinOut || pMaxOut) {
      var pErr;
      if (pMinOut && pMaxOut) {
        pErr = 'Values must be between 2.2 and 22.2 mmol/L.';
      } else if (pMinOut) {
        pErr = (minT >= maxT)
          ? 'Bottom must be 2.2 to 22.2 mmol/L (and below Top).'
          : 'Bottom must be between 2.2 and 22.2 mmol/L.';
      } else {
        pErr = (minT >= maxT)
          ? 'Top must be 2.2 to 22.2 mmol/L (and above Bottom).'
          : 'Top must be between 2.2 and 22.2 mmol/L.';
      }
      return {
        valid: false,
        min: null,
        max: null,
        invalidMin: pMinOut,
        invalidMax: pMaxOut,
        error: pErr
      };
    }
    if (minT >= maxT) {
      return {
        valid: false,
        min: null,
        max: null,
        invalidMin: true,
        invalidMax: true,
        error: 'Bottom (' + (minT / 10).toFixed(1) + ') must be less than Top (' + (maxT / 10).toFixed(1) + ').'
      };
    }
    return {
      valid: true,
      min: mmol10ToMgdl(minT),
      max: mmol10ToMgdl(maxT),
      displayMin: (minT / 10).toFixed(1),
      displayMax: (maxT / 10).toFixed(1),
      error: ''
    };
  }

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
      invalidMin: pMin === null,
      invalidMax: pMax === null,
      error: 'Enter whole numbers between 40 and 400 mg/dL.'
    };
  }
  var pMinOutMg = (pMin < minLimit || pMin > maxLimit);
  var pMaxOutMg = (pMax < minLimit || pMax > maxLimit);
  if (pMinOutMg || pMaxOutMg) {
    return {
      valid: false,
      min: null,
      max: null,
      invalidMin: pMinOutMg,
      invalidMax: pMaxOutMg,
      error: 'Values must be between 40 and 400 mg/dL.'
    };
  }
  if (pMin >= pMax) {
    return {
      valid: false,
      min: null,
      max: null,
      invalidMin: true,
      invalidMax: true,
      error: 'Bottom (' + pMin + ') must be less than Top (' + pMax + ').'
    };
  }
  return { valid: true, min: pMin, max: pMax, error: '' };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    THRESH_MIN: THRESH_MIN,
    THRESH_MAX: THRESH_MAX,
    GLUCOSE_UNIT_MGDL: GLUCOSE_UNIT_MGDL,
    GLUCOSE_UNIT_MMOL: GLUCOSE_UNIT_MMOL,
    MMOL_THRESH_MIN: MMOL_THRESH_MIN,
    MMOL_THRESH_MAX: MMOL_THRESH_MAX,
    normalizeGlucoseUnit: normalizeGlucoseUnit,
    mgdlToMmol10: mgdlToMmol10,
    mmol10ToMgdl: mmol10ToMgdl,
    formatGlucoseForUnit: formatGlucoseForUnit,
    parseMmolTenths: parseMmolTenths,
    formatHour12: formatHour12,
    formatWindowHr: formatWindowHr,
    parseStrictInt: parseStrictInt,
    validateTargetRange: validateTargetRange,
    validatePlotRange: validatePlotRange
  };
}
