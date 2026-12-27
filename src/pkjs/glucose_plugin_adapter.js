'use strict';

// Generic 100% read-only health/glucose Plugin Adapter.
// Self-phase-locking single subscription loop with strict unsolicited BLE dedup,
// silent 'ready' seeding, clinical unit/LOW/HIGH/stale-curve/bounds safety,
// and window-sliced full syncs + compact deltas.
// Read-only source subscription only; no plugin UUIDs or imperative action calls.

var DEXCOM_PLUGIN_UUID = '47e441cf-d9cd-453e-b04d-e9254008e933';
var DEXCOM_PLUGIN_NAME = 'Pebble Dexcom Plugin';

var DEXCOM_STATUS = {
  OK: 0,
  SYNC: 1,
  SETUP: 2,
  AUTH_ERR: 3,
  NET_ERR: 4,
  NONE: 5,
  NO_PLUGIN: 6
};

function normalizeUuid(raw) {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.replace(/^\s+|\s+$/g, '').toLowerCase();
}

function pluginHasGlucoseSource(plugin) {
  if (!plugin || typeof plugin !== 'object' || !Array.isArray(plugin.sources)) {
    return false;
  }
  for (var i = 0; i < plugin.sources.length; i++) {
    var src = plugin.sources[i];
    if (typeof src === 'string') {
      if (src.replace(/^\s+|\s+$/g, '').toLowerCase() === 'health/glucose') {
        return true;
      }
      continue;
    }
    if (!src || typeof src !== 'object') {
      continue;
    }
    var cat = (typeof src.category === 'string')
      ? src.category.replace(/^\s+|\s+$/g, '').toLowerCase()
      : '';
    if (cat !== 'health') {
      continue;
    }
    if (Array.isArray(src.items)) {
      for (var j = 0; j < src.items.length; j++) {
        if (typeof src.items[j] === 'string' &&
            src.items[j].replace(/^\s+|\s+$/g, '').toLowerCase() === 'glucose') {
          return true;
        }
      }
    } else if (typeof src.item === 'string' &&
               src.item.replace(/^\s+|\s+$/g, '').toLowerCase() === 'glucose') {
      return true;
    }
  }
  return false;
}

function hasTargetDexcomPlugin(plugins) {
  if (!Array.isArray(plugins)) {
    return false;
  }
  for (var i = 0; i < plugins.length; i++) {
    var p = plugins[i];
    if (p && typeof p === 'object' &&
        normalizeUuid(p.uuid) === DEXCOM_PLUGIN_UUID &&
        pluginHasGlucoseSource(p)) {
      return true;
    }
  }
  return false;
}

var GLUCOSE_CORE_PROPERTIES = [
  'status',
  'value',
  'trend',
  'time'
];

var GLUCOSE_PROPERTIES = [
  'status',
  'value',
  'trend',
  'time',
  'history'
];

var HISTORY_BINS = 36;
var MAX_HISTORY_BINS = 72;
var MIN_HISTORY_BINS = 6;
var HISTORY_STEP_SEC = 300;
var HISTORY_TOLERANCE_SEC = 150;
var CGM_FRESH_HOLD_SEC = 360;
var MISSING_BIN_SENTINEL = 0xFFFF;
var DELTA_HISTORY_MAGIC = 0xFFFE;
var MAX_DELTA_BINS = 12;
var DEXCOM_DELTA_MIN_STEP_SEC = 150;
var DEXCOM_DELTA_MAX_STEP_SEC = 450;
var DEXCOM_DELTA_MAX_AGE_SEC = 3600;

var MIN_VALID_TS = 1577836800; // 2020-01-01T00:00:00Z
var MAX_FUTURE_SKEW_SEC = 300;
var STALE_CURVE_MAX_AGE_SEC = 21600; // 6 hours
var FRESH_SCALAR_MAX_AGE_SEC = 600;  // 10 minutes
var MIN_SERIES_STEP_SEC = 30;
var MAX_SERIES_STEP_SEC = 3600;
var MAX_SERIES_TAIL = 1440;
var LOW_SENTINEL = 39;
var HIGH_SENTINEL = 401;
var MMOL_TO_MGDL = 18.0182;

var PHASE_LOCK_MAX_AGE_SEC = 45;
var PHASE_ANCHOR_OFFSET_SEC = 315;
var LAG_FALLBACK_OFFSET_SEC = 332;
var OVERDUE_MIN_AGE_SEC = 315;
var LAG_ABSORB_MAX_AGE_SEC = 600;
var LAG_ABSORB_DELAY_MS = 20000;
var SNAPSHOT_TIMEOUT_MS = 15000;
var ERROR_RETRY_BASE_MS = 2000;
var ERROR_RETRY_MAX_DELAY_MS = 16000;
var ERROR_RETRY_MAX_ATTEMPTS = 3;
var ERROR_ENUM_TIMEOUT_MS = 1500;
var PLUGIN_REINSTALL_POLL_MS = 15000;
var PLUGIN_REINSTALL_MAX_ATTEMPTS = 12;
var INSTANCE_ID_STORAGE_KEY = 'LAST_DEXCOM_INSTANCE_ID';

var INT32_MIN = -2147483648;
var INT32_MAX = 2147483647;

function isFiniteNumber(val) {
  return typeof val === 'number' && isFinite(val);
}

function isValidInt32(val) {
  return isFiniteNumber(val) && Math.floor(val) === val && val >= INT32_MIN && val <= INT32_MAX;
}

function resolveHistoryBinCount(binCountOptional) {
  if (isFiniteNumber(binCountOptional) && binCountOptional > 0) {
    var n = Math.floor(binCountOptional);
    if (n < MIN_HISTORY_BINS) return MIN_HISTORY_BINS;
    if (n > MAX_HISTORY_BINS) return MAX_HISTORY_BINS;
    return n;
  }
  return HISTORY_BINS;
}

function parseGlucoseUnit(rawUnit) {
  if (typeof rawUnit !== 'string') {
    return null;
  }
  var u = rawUnit.replace(/^\s+|\s+$/g, '').toLowerCase();
  if (u === 'mg/dl') {
    return 'mg/dl';
  }
  if (u === 'mmol/l') {
    return 'mmol/l';
  }
  return null;
}

function convertGlucoseToMgDl(val, unit) {
  if (!isFiniteNumber(val)) {
    return null;
  }
  if (unit === 'mg/dl') {
    return Math.round(val);
  }
  if (unit === 'mmol/l') {
    return Math.round(val * MMOL_TO_MGDL);
  }
  return null;
}

function clampGlucoseInt(val) {
  var rounded = Math.round(val);
  if (rounded < 1) return 1;
  if (rounded > 1000) return 1000;
  return rounded;
}

function extractText(prop) {
  if (typeof prop === 'string') {
    return prop;
  }
  if (!prop || typeof prop !== 'object') {
    return null;
  }
  if (prop.shortText && typeof prop.shortText === 'object' && typeof prop.shortText.text === 'string') {
    return prop.shortText.text;
  }
  if (typeof prop.shortText === 'string') {
    return prop.shortText;
  }
  if (prop.longText && typeof prop.longText === 'object' && typeof prop.longText.text === 'string') {
    return prop.longText.text;
  }
  if (typeof prop.longText === 'string') {
    return prop.longText;
  }
  if (typeof prop.text === 'string') {
    return prop.text;
  }
  if (typeof prop.value === 'string') {
    return prop.value;
  }
  return null;
}

function extractTimestampSec(prop) {
  var raw = null;
  if (isFiniteNumber(prop)) {
    raw = prop;
  } else if (prop && typeof prop === 'object') {
    if (prop.timestamp && typeof prop.timestamp === 'object' && isFiniteNumber(prop.timestamp.value)) {
      raw = prop.timestamp.value;
    } else if (isFiniteNumber(prop.timestamp)) {
      raw = prop.timestamp;
    } else if (isFiniteNumber(prop.value)) {
      raw = prop.value;
    }
  }
  if (raw === null) {
    return null;
  }
  return Math.floor(raw);
}

function parseDexcomTrend(trend) {
  if (typeof trend === 'number') {
    if (isFinite(trend) && Math.floor(trend) === trend && trend >= 1 && trend <= 7) {
      return trend;
    }
    return 0;
  }
  if (typeof trend !== 'string') {
    return 0;
  }
  var normalized = trend.replace(/^\s+|\s+$/g, '');
  if (/^\d+$/.test(normalized)) {
    var num = parseInt(normalized, 10);
    return (num >= 1 && num <= 7) ? num : 0;
  }
  if (normalized === '↑↑') return 1;
  if (normalized === '↑') return 2;
  if (normalized === '↗') return 3;
  if (normalized === '→') return 4;
  if (normalized === '↘') return 5;
  if (normalized === '↓') return 6;
  if (normalized === '↓↓') return 7;

  var compact = normalized.toLowerCase().replace(/[\s_\-]+/g, '');
  switch (compact) {
    case 'doubleup':
      return 1;
    case 'singleup':
      return 2;
    case 'fortyfiveup':
      return 3;
    case 'flat':
      return 4;
    case 'fortyfivedown':
      return 5;
    case 'singledown':
      return 6;
    case 'doubledown':
      return 7;
    default:
      return 0;
  }
}

function parsePluginTrend(prop) {
  if (prop === undefined || prop === null) {
    return 0;
  }
  if (typeof prop === 'number' || typeof prop === 'string') {
    return parseDexcomTrend(prop);
  }
  if (typeof prop === 'object') {
    if (prop.numericValue && typeof prop.numericValue === 'object' &&
        isFiniteNumber(prop.numericValue.value)) {
      return parseDexcomTrend(prop.numericValue.value);
    }
    if (isFiniteNumber(prop.value)) {
      return parseDexcomTrend(prop.value);
    }
    var txt = extractText(prop);
    if (txt !== null) {
      return parseDexcomTrend(txt);
    }
  }
  return 0;
}

function isTimestampValid(ts, nowSec) {
  return isFiniteNumber(ts) && ts >= MIN_VALID_TS && ts <= (nowSec + MAX_FUTURE_SKEW_SEC);
}

// Quantized display shift matching C cgm_compute_display_shift(ts, ts, now):
//   0 while fresh (< 360s), else floor((now - ts) / 300)
function computeDexcomDisplayShift(readingTs, nowSec, binCountOptional) {
  var maxBins = isFiniteNumber(binCountOptional) && binCountOptional > 0
    ? resolveHistoryBinCount(binCountOptional)
    : MAX_HISTORY_BINS;
  if (!isFiniteNumber(readingTs) || readingTs <= 0 || !isFiniteNumber(nowSec) || nowSec <= readingTs) {
    return 0;
  }
  var diff = nowSec - readingTs;
  if (diff < CGM_FRESH_HOLD_SEC) {
    return 0;
  }
  var shift = Math.floor(diff / HISTORY_STEP_SEC);
  return shift > maxBins ? maxBins : shift;
}

// Linear O(binCount + N) binning over descending-sorted readings using half-open (tBin - 150, tBin + 150]
// intervals so exact 150s midpoints never double-assign across adjacent bins.
function buildDexcomHistoryBytesFromSorted(sorted, anchorTs, binCountOptional) {
  var binCount = resolveHistoryBinCount(binCountOptional);
  var bytes = new Array(binCount * 2);
  var i;
  if (!isFiniteNumber(anchorTs) || anchorTs <= 0 || !Array.isArray(sorted) || sorted.length === 0) {
    for (i = 0; i < binCount; i++) {
      bytes[2 * i] = MISSING_BIN_SENTINEL & 0xFF;
      bytes[2 * i + 1] = (MISSING_BIN_SENTINEL >> 8) & 0xFF;
    }
    return bytes;
  }

  var j = 0;
  var n = sorted.length;
  for (i = binCount - 1; i >= 0; i--) {
    var tBin = anchorTs - (binCount - 1 - i) * HISTORY_STEP_SEC;
    while (j < n && sorted[j].ts > tBin + HISTORY_TOLERANCE_SEC) {
      j += 1;
    }
    var bestDiff = HISTORY_TOLERANCE_SEC + 1;
    var bestVal = MISSING_BIN_SENTINEL;
    var k = j;
    while (k < n && sorted[k].ts > tBin - HISTORY_TOLERANCE_SEC) {
      var diff = Math.abs(sorted[k].ts - tBin);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestVal = sorted[k].value;
      }
      k += 1;
    }
    bytes[2 * i] = bestVal & 0xFF;
    bytes[2 * i + 1] = (bestVal >> 8) & 0xFF;
  }
  return bytes;
}

function normalizePointsInput(readings) {
  if (!Array.isArray(readings) || readings.length === 0) {
    return [];
  }
  var normalized = [];
  for (var i = 0; i < readings.length; i++) {
    var item = readings[i];
    if (!item || typeof item !== 'object') {
      continue;
    }
    if (isFiniteNumber(item.ts) && item.ts > 0 && isFiniteNumber(item.value)) {
      var rounded = Math.round(item.value);
      if (rounded < 1) {
        continue;
      }
      normalized.push({
        ts: Math.floor(item.ts),
        value: rounded > 1000 ? 1000 : rounded
      });
    }
  }
  normalized.sort(function (a, b) {
    return b.ts - a.ts;
  });
  return normalized;
}

function buildDexcomHistoryBytes(readings, latestTsOptional, binCountOptional) {
  var sorted = normalizePointsInput(readings);
  var latestTs = (isFiniteNumber(latestTsOptional) && latestTsOptional > 0)
    ? Math.floor(latestTsOptional)
    : (sorted.length > 0 ? sorted[0].ts : 0);
  return buildDexcomHistoryBytesFromSorted(sorted, latestTs, binCountOptional);
}

function buildDexcomDeltaHistoryBytes(readings, watchLastTs, newestTs) {
  var sorted = normalizePointsInput(readings);
  if (sorted.length === 0 || !isFiniteNumber(newestTs) || newestTs <= 0) {
    return null;
  }
  var gap = (isFiniteNumber(watchLastTs) && watchLastTs > 0 && newestTs > watchLastTs)
    ? (newestTs - watchLastTs)
    : HISTORY_STEP_SEC;
  var k = Math.round(gap / HISTORY_STEP_SEC);
  for (var idx = 0; idx < sorted.length; idx++) {
    if (sorted[idx].ts > watchLastTs) {
      var spanBins = Math.round((newestTs - sorted[idx].ts) / HISTORY_STEP_SEC) + 1;
      if (spanBins > k) {
        k = spanBins;
      }
    }
  }
  if (k < 2) k = 2;
  if (k > MAX_DELTA_BINS) k = MAX_DELTA_BINS;

  var bytes = new Array((k + 1) * 2);
  bytes[0] = DELTA_HISTORY_MAGIC & 0xFF;
  bytes[1] = (DELTA_HISTORY_MAGIC >> 8) & 0xFF;

  var j = 0;
  var n = sorted.length;
  for (var i = k - 1; i >= 0; i--) {
    var tBin = newestTs - (k - 1 - i) * HISTORY_STEP_SEC;
    while (j < n && sorted[j].ts > tBin + HISTORY_TOLERANCE_SEC) {
      j += 1;
    }
    var bestDiff = HISTORY_TOLERANCE_SEC + 1;
    var bestVal = MISSING_BIN_SENTINEL;
    var m = j;
    while (m < n && sorted[m].ts > tBin - HISTORY_TOLERANCE_SEC) {
      var diff = Math.abs(sorted[m].ts - tBin);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestVal = sorted[m].value;
      }
      m += 1;
    }
    bytes[2 * (i + 1)] = bestVal & 0xFF;
    bytes[2 * (i + 1) + 1] = (bestVal >> 8) & 0xFF;
  }
  return bytes;
}

// Resample history.series by (ts = start + i * stepSec, value):
// - validates history.series.numericValue.unit ('mg/dl' or 'mmol/l')
// - requires 30 <= stepSec <= 3600
// - caps tail at 1440 entries
// - filters timestamps to [1577836800, nowSec + 300]
// - clamps values to integer [1, 1000] (null -> omitted -> 0xFFFF during binning)
function resampleGlucoseSeries(historyProp, nowSec) {
  if (!historyProp || typeof historyProp !== 'object') {
    return { ok: false, error: 'invalid_history' };
  }
  var series = historyProp.series;
  if (!series || typeof series !== 'object') {
    return { ok: false, error: 'missing_series' };
  }
  var nv = series.numericValue;
  if (!nv || typeof nv !== 'object') {
    return { ok: false, error: 'missing_numericValue' };
  }
  var unit = parseGlucoseUnit(nv.unit);
  if (!unit) {
    return { ok: false, error: 'invalid_unit' };
  }

  var stepSec = isFiniteNumber(series.stepSec) ? series.stepSec
    : (isFiniteNumber(series.step) ? series.step
      : (isFiniteNumber(series.intervalSec) ? series.intervalSec
        : (isFiniteNumber(series.interval) ? series.interval
          : (isFiniteNumber(nv.stepSec) ? nv.stepSec
            : (isFiniteNumber(nv.step) ? nv.step : NaN)))));

  if (!isFiniteNumber(stepSec) || stepSec < MIN_SERIES_STEP_SEC || stepSec > MAX_SERIES_STEP_SEC) {
    return { ok: false, error: 'invalid_step' };
  }

  var rawValues = Array.isArray(nv.values) ? nv.values
    : (Array.isArray(series.values) ? series.values : null);
  if (!rawValues) {
    return { ok: false, error: 'invalid_values' };
  }

  if (rawValues.length === 0) {
    return { ok: true, points: [], unit: unit, stepSec: stepSec };
  }

  var startSec = isFiniteNumber(series.start) ? series.start
    : (isFiniteNumber(series.startTime) ? series.startTime
      : (isFiniteNumber(series.startSec) ? series.startSec
        : (isFiniteNumber(nv.start) ? nv.start : NaN)));

  if (!isFiniteNumber(startSec)) {
    return { ok: false, error: 'invalid_start' };
  }

  var totalLen = rawValues.length;
  var startIdx = totalLen > MAX_SERIES_TAIL ? (totalLen - MAX_SERIES_TAIL) : 0;
  var points = [];

  for (var i = startIdx; i < totalLen; i++) {
    var rawV = rawValues[i];
    if (rawV === null || rawV === undefined) {
      continue;
    }
    if (!isFiniteNumber(rawV)) {
      continue;
    }
    var ts = Math.floor(startSec + i * stepSec);
    if (!isTimestampValid(ts, nowSec)) {
      continue;
    }
    var converted = convertGlucoseToMgDl(rawV, unit);
    if (converted === null) {
      continue;
    }
    points.push({
      ts: ts,
      value: clampGlucoseInt(converted)
    });
  }

  points.sort(function (a, b) {
    return b.ts - a.ts;
  });

  return { ok: true, points: points, unit: unit, stepSec: stepSec };
}

function enforceInt32Payload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR };
  }
  var keys = Object.keys(payload);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    var v = payload[k];
    if (k === 'DEXCOM_HISTORY') {
      if (!Array.isArray(v) || v.length < 4 || (v.length % 2) !== 0 || v.length > MAX_HISTORY_BINS * 2) {
        return { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR };
      }
      for (var b = 0; b < v.length; b++) {
        if (!isFiniteNumber(v[b]) || Math.floor(v[b]) !== v[b] || v[b] < 0 || v[b] > 255) {
          return { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR };
        }
      }
    } else {
      if (!isValidInt32(v)) {
        return { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR };
      }
    }
  }
  return payload;
}

function extractInstanceId(inst, envelope) {
  var raw = null;
  if (inst && typeof inst === 'object') {
    if (typeof inst.id === 'string' && inst.id.length > 0) {
      raw = inst.id;
    } else if (typeof inst.instanceId === 'string' && inst.instanceId.length > 0) {
      raw = inst.instanceId;
    }
  }
  if (raw === null && envelope && typeof envelope === 'object' &&
      typeof envelope.instanceId === 'string' && envelope.instanceId.length > 0) {
    raw = envelope.instanceId;
  }
  if (raw === null) {
    return '';
  }
  var trimmed = raw.replace(/^\s+|\s+$/g, '');
  if (trimmed.length > 128) {
    trimmed = trimmed.slice(0, 128);
  }
  return trimmed;
}

function unpackGlucoseProps(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, status: DEXCOM_STATUS.NET_ERR, props: null, instanceId: '' };
  }
  if (envelope.instances !== undefined) {
    if (!Array.isArray(envelope.instances)) {
      return { ok: false, status: DEXCOM_STATUS.NET_ERR, props: null, instanceId: '' };
    }
    if (envelope.instances.length === 0) {
      return { ok: false, status: DEXCOM_STATUS.SETUP, props: null, instanceId: '' };
    }
    var inst = envelope.instances[0];
    if (inst && typeof inst === 'object' && !Array.isArray(inst) &&
        inst.properties && typeof inst.properties === 'object' && !Array.isArray(inst.properties)) {
      return {
        ok: true,
        status: DEXCOM_STATUS.OK,
        props: inst.properties,
        instanceId: extractInstanceId(inst, envelope)
      };
    }
    return { ok: false, status: DEXCOM_STATUS.NET_ERR, props: null, instanceId: '' };
  }
  if (envelope.properties !== undefined) {
    if (envelope.properties && typeof envelope.properties === 'object' && !Array.isArray(envelope.properties)) {
      return {
        ok: true,
        status: DEXCOM_STATUS.OK,
        props: envelope.properties,
        instanceId: extractInstanceId(null, envelope)
      };
    }
    return { ok: false, status: DEXCOM_STATUS.NET_ERR, props: null, instanceId: '' };
  }
  return {
    ok: true,
    status: DEXCOM_STATUS.OK,
    props: envelope,
    instanceId: extractInstanceId(null, envelope)
  };
}

// Parse a health/glucose plugin envelope at nowSec with full clinical validation.
// Returns:
//   { status: DEXCOM_STATUS.*, pluginStatus: string, value?, trend?, readingTs?, points?, recoveredFromHistory? }
function parseGlucosePluginEnvelope(envelope, nowSecOptional) {
  var nowSec = isFiniteNumber(nowSecOptional) ? Math.floor(nowSecOptional) : Math.floor(Date.now() / 1000);
  var unpacked = unpackGlucoseProps(envelope);
  if (!unpacked.ok) {
    return { status: unpacked.status, pluginStatus: unpacked.status === DEXCOM_STATUS.SETUP ? 'setup' : 'net' };
  }
  var props = unpacked.props;

  var rawStatus = extractText(props.status);
  var statusText = rawStatus ? rawStatus.replace(/^\s+|\s+$/g, '').toLowerCase() : '';

  if (statusText === 'setup') {
    return { status: DEXCOM_STATUS.SETUP, pluginStatus: 'setup' };
  }
  if (statusText === 'denied') {
    return { status: DEXCOM_STATUS.SETUP, pluginStatus: 'denied' };
  }
  if (statusText === 'auth') {
    return { status: DEXCOM_STATUS.AUTH_ERR, pluginStatus: statusText };
  }
  if (statusText === 'net' || statusText === 'api_err') {
    return { status: DEXCOM_STATUS.NET_ERR, pluginStatus: statusText };
  }

  // Validate history FIRST whenever present (even on LOW/HIGH or nodata)
  var hasHistoryProp = props.history !== undefined && props.history !== null;
  var historyPoints = [];
  if (hasHistoryProp) {
    var resampled = resampleGlucoseSeries(props.history, nowSec);
    if (!resampled.ok) {
      return { status: DEXCOM_STATUS.NET_ERR, pluginStatus: 'net' };
    }
    historyPoints = resampled.points;
  }

  // Filter history points inside the 6-hour clinical display window
  var recentHistory = [];
  for (var h = 0; h < historyPoints.length; h++) {
    var hAge = nowSec - historyPoints[h].ts;
    if (hAge < STALE_CURVE_MAX_AGE_SEC) {
      recentHistory.push(historyPoints[h]);
    }
  }

  // Validate time prop when present
  var hasTimeProp = props.time !== undefined && props.time !== null;
  var validTimeTs = null;
  if (hasTimeProp) {
    var parsedTime = extractTimestampSec(props.time);
    if (parsedTime === null || !isTimestampValid(parsedTime, nowSec)) {
      return { status: DEXCOM_STATUS.NET_ERR, pluginStatus: 'net' };
    }
    validTimeTs = parsedTime;
  }

  // Validate value prop when present
  var hasValueProp = props.value !== undefined && props.value !== null;
  var scalarValue = null;
  if (hasValueProp) {
    if (typeof props.value !== 'object' || Array.isArray(props.value)) {
      return { status: DEXCOM_STATUS.NET_ERR, pluginStatus: 'net' };
    }
    if (props.value.numericValue !== undefined && props.value.numericValue !== null) {
      var nv = props.value.numericValue;
      if (typeof nv !== 'object' || Array.isArray(nv)) {
        return { status: DEXCOM_STATUS.NET_ERR, pluginStatus: 'net' };
      }
      if (nv.value === null || nv.value === undefined) {
        // Hybrid typed property: numericValue.value null with shortText LOW/HIGH sentinel or nodata placeholder
        var nvText = extractText(props.value);
        var nvUpper = nvText ? nvText.replace(/^\s+|\s+$/g, '').toUpperCase() : '';
        if (nvUpper === 'LOW') {
          scalarValue = LOW_SENTINEL;
        } else if (nvUpper === 'HIGH') {
          scalarValue = HIGH_SENTINEL;
        } else if (nvUpper !== '' && (statusText !== 'nodata' || /^\d/.test(nvUpper))) {
          return { status: DEXCOM_STATUS.NET_ERR, pluginStatus: 'net' };
        }
      } else {
        var valUnit = parseGlucoseUnit(nv.unit);
        if (!valUnit || !isFiniteNumber(nv.value)) {
          return { status: DEXCOM_STATUS.NET_ERR, pluginStatus: 'net' };
        }
        var converted = convertGlucoseToMgDl(nv.value, valUnit);
        if (converted === null || converted < 1) {
          return { status: DEXCOM_STATUS.NET_ERR, pluginStatus: 'net' };
        }
        scalarValue = converted > 1000 ? 1000 : converted;
      }
    } else if (props.value.value !== undefined && props.value.value !== null && typeof props.value.value !== 'string') {
      // Numeric/non-string value without explicit unit MUST be rejected
      return { status: DEXCOM_STATUS.NET_ERR, pluginStatus: 'net' };
    } else {
      var valText = extractText(props.value);
      var valUpper = valText ? valText.replace(/^\s+|\s+$/g, '').toUpperCase() : '';
      if (valUpper === 'LOW') {
        scalarValue = LOW_SENTINEL;
      } else if (valUpper === 'HIGH') {
        scalarValue = HIGH_SENTINEL;
      } else if (valUpper !== '' && (statusText !== 'nodata' || /^\d/.test(valUpper))) {
        return { status: DEXCOM_STATUS.NET_ERR, pluginStatus: 'net' };
      }
    }
  }

  // Case 1: Fresh or <6h scalar value present (and not explicitly 'nodata')
  var scalarExpired = false;
  if (scalarValue !== null && statusText !== 'nodata') {
    var readingTs = validTimeTs;
    if (readingTs === null) {
      if (recentHistory.length > 0) {
        readingTs = recentHistory[0].ts;
      } else {
        return { status: DEXCOM_STATUS.NET_ERR, pluginStatus: 'net' };
      }
    }
    var readingAge = nowSec - readingTs;
    if (readingAge < STALE_CURVE_MAX_AGE_SEC) {
      var trendVal = (readingAge >= FRESH_SCALAR_MAX_AGE_SEC) ? 0 : parsePluginTrend(props.trend);

      // Ensure latest scalar reading is represented in points list for history/delta building
      var mergedPoints = historyPoints.slice();
      var hasLatest = false;
      for (var m = 0; m < mergedPoints.length; m++) {
        if (Math.abs(mergedPoints[m].ts - readingTs) <= 60) {
          hasLatest = true;
          break;
        }
      }
      if (!hasLatest) {
        mergedPoints.unshift({ ts: readingTs, value: scalarValue });
        mergedPoints.sort(function (a, b) {
          return b.ts - a.ts;
        });
      }

      return {
        status: DEXCOM_STATUS.OK,
        pluginStatus: statusText || 'ok',
        value: scalarValue,
        trend: trendVal,
        readingTs: readingTs,
        points: mergedPoints,
        recoveredFromHistory: false
      };
    }
    scalarExpired = true;
  }

  // Case 2: value/trend omitted (10m..6h stale) OR status === 'nodata' with non-empty < 6h history
  if (recentHistory.length > 0) {
    var chosen = recentHistory[0];
    if (validTimeTs !== null && (nowSec - validTimeTs) < STALE_CURVE_MAX_AGE_SEC) {
      var exact = null;
      var closest = null;
      var closestDiff = HISTORY_TOLERANCE_SEC + 1;
      for (var r = 0; r < recentHistory.length; r++) {
        var diff = Math.abs(recentHistory[r].ts - validTimeTs);
        if (diff === 0) {
          exact = recentHistory[r];
          break;
        }
        if (diff < closestDiff) {
          closestDiff = diff;
          closest = recentHistory[r];
        }
      }
      if (exact) {
        chosen = exact;
      } else if (closest) {
        chosen = { ts: validTimeTs, value: closest.value };
      }
    }

    return {
      status: DEXCOM_STATUS.OK,
      pluginStatus: statusText || 'ok',
      value: chosen.value,
      trend: 0,
      readingTs: chosen.ts,
      points: recentHistory,
      recoveredFromHistory: true
    };
  }

  // Case 3: Zero valid bins remain in the 6h window
  if (statusText === 'nodata' || scalarExpired ||
      (validTimeTs !== null && (nowSec - validTimeTs) >= STALE_CURVE_MAX_AGE_SEC) ||
      ((statusText === 'ok' || statusText === '') && hasHistoryProp)) {
    return { status: DEXCOM_STATUS.NONE, pluginStatus: statusText || 'nodata' };
  }

  return { status: DEXCOM_STATUS.NET_ERR, pluginStatus: statusText };
}

function historyHasTrailingNull(bytes) {
  if (!Array.isArray(bytes) || bytes.length < 2) {
    return true;
  }
  var lastLo = bytes[bytes.length - 2];
  var lastHi = bytes[bytes.length - 1];
  return ((lastLo | (lastHi << 8)) === MISSING_BIN_SENTINEL);
}

function mapPluginErrorToStatus(err) {
  if (err && typeof err.code === 'string') {
    var code = err.code.toUpperCase();
    if (code === 'PLUGIN_UNAVAILABLE') {
      return DEXCOM_STATUS.NO_PLUGIN;
    }
    if (code === 'PERMISSION_DENIED') {
      return DEXCOM_STATUS.SETUP;
    }
  }
  return DEXCOM_STATUS.NET_ERR;
}

function GlucosePluginAdapter(options) {
  var opts = options || {};
  this._pebble = opts.pebble || (typeof Pebble !== 'undefined' ? Pebble : null);
  this._storage = opts.storage || null;
  this._nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : function () { return Date.now(); };
  this._getPlotWindowMin = typeof opts.getPlotWindowMin === 'function'
    ? opts.getPlotWindowMin
    : function () { return 120; };
  this._onUnsolicitedPayload = typeof opts.onUnsolicitedPayload === 'function'
    ? opts.onUnsolicitedPayload
    : (typeof opts.onPayload === 'function' ? opts.onPayload : null);

  // Required state fields
  this.activeSub = null;
  this.phaseTimer = null;
  this.lagFallbackTimer = null;
  this.lagAbsorbAttempted = false;
  this.suppressInitialIfTsLE = 0;
  this.watchAwaitingReply = false;
  this.watchAckedTs = 0;
  this.lastSentWatchStatus = null;
  this.lastDeliveredTs = 0;
  this.lastEnvelopeCache = null;

  // Internal bookkeeping for 1-bin continuity, status reporting, and sub generations
  this._subGen = 0;
  this._subPending = false;
  this._subHasHistory = false;
  this._lagAbsorbTs = 0;
  this._snapshotTimer = null;
  this._errorRetryTimer = null;
  this._errorRetryCount = 0;
  this._pluginWatchTimer = null;
  this._pluginWatchCount = 0;
  this._pendingPullCallback = null;
  this._pendingPullForceFull = false;
  this._needsFullHistory = false;
  this._lastDeliveredHadTrailingNull = false;
  this._lastStatusCode = DEXCOM_STATUS.SYNC;
  this._lastStatusReason = 'sync';
  this._lastReadingTs = 0;
  this._lastPluginUuid = null;
  this._lastInstanceId = this._readStoredInstanceId();
}

GlucosePluginAdapter.prototype._readStoredInstanceId = function () {
  if (!this._storage || typeof this._storage.getItem !== 'function') {
    return null;
  }
  try {
    var raw = this._storage.getItem(INSTANCE_ID_STORAGE_KEY);
    if (typeof raw === 'string') {
      var trimmed = raw.replace(/^\s+|\s+$/g, '');
      return trimmed.length > 0 ? trimmed.slice(0, 128) : null;
    }
  } catch (err) {
    // Ignore storage errors
  }
  return null;
};

GlucosePluginAdapter.prototype._writeStoredInstanceId = function (instanceId) {
  if (!this._storage || typeof this._storage.setItem !== 'function' || !instanceId) {
    return;
  }
  try {
    this._storage.setItem(INSTANCE_ID_STORAGE_KEY, instanceId);
  } catch (err) {
    // Ignore storage quota errors
  }
};

GlucosePluginAdapter.prototype._nowSec = function () {
  return Math.floor(this._nowFn() / 1000);
};

GlucosePluginAdapter.prototype.isAttached = function () {
  return this.activeSub !== null || this._subPending;
};

GlucosePluginAdapter.prototype.resetToSync = function () {
  this._lastStatusCode = DEXCOM_STATUS.SYNC;
  this._lastStatusReason = 'sync';
};

GlucosePluginAdapter.prototype.getStatusSummary = function () {
  return {
    statusCode: this._lastStatusCode,
    statusReason: this._lastStatusReason,
    lastTs: this._lastReadingTs || this.lastDeliveredTs || this.watchAckedTs || 0,
    pluginUuid: this._lastPluginUuid
  };
};

GlucosePluginAdapter.prototype._clearTimers = function () {
  if (this.phaseTimer !== null) {
    clearTimeout(this.phaseTimer);
    this.phaseTimer = null;
  }
  if (this.lagFallbackTimer !== null) {
    clearTimeout(this.lagFallbackTimer);
    this.lagFallbackTimer = null;
  }
  if (this._snapshotTimer !== null) {
    clearTimeout(this._snapshotTimer);
    this._snapshotTimer = null;
  }
  if (this._errorRetryTimer !== null) {
    clearTimeout(this._errorRetryTimer);
    this._errorRetryTimer = null;
  }
  if (this._pluginWatchTimer !== null) {
    clearTimeout(this._pluginWatchTimer);
    this._pluginWatchTimer = null;
  }
};

GlucosePluginAdapter.prototype._teardownSub = function () {
  this._subGen += 1;
  this._subPending = false;
  this._clearTimers();
  if (this.activeSub) {
    var handle = this.activeSub;
    this.activeSub = null;
    if (typeof handle.unsubscribe === 'function') {
      try {
        handle.unsubscribe();
      } catch (err) {
        // Ignore unsubscribe error
      }
    }
  }
};

GlucosePluginAdapter.prototype.dispose = function () {
  this._teardownSub();
  this._errorRetryCount = 0;
  this._pluginWatchCount = 0;
  this.lastEnvelopeCache = null;
  this._lastReadingTs = 0;
  this.lastDeliveredTs = 0;
  this.watchAwaitingReply = false;
  this._pendingPullForceFull = false;
  this._needsFullHistory = false;
  var cb = this._pendingPullCallback;
  this._pendingPullCallback = null;
  if (typeof cb === 'function') {
    cb(null);
  }
};

GlucosePluginAdapter.prototype.markWatchAcked = function (readingTs, statusCode) {
  if (statusCode === DEXCOM_STATUS.OK && isFiniteNumber(readingTs) && readingTs > 0) {
    this.watchAckedTs = Math.floor(readingTs);
    this.lastDeliveredTs = Math.floor(readingTs);
    this.lastSentWatchStatus = DEXCOM_STATUS.OK;
  } else if (isFiniteNumber(statusCode)) {
    this.lastSentWatchStatus = statusCode;
    if (statusCode === DEXCOM_STATUS.SETUP ||
        statusCode === DEXCOM_STATUS.AUTH_ERR ||
        statusCode === DEXCOM_STATUS.NONE ||
        statusCode === DEXCOM_STATUS.NO_PLUGIN) {
      // Watch clears persisted history on SETUP/AUTH_ERR/NONE/NO_PLUGIN (dexcom_layer.c clear_history)
      this.watchAckedTs = 0;
      this.lastDeliveredTs = 0;
      this._lastDeliveredHadTrailingNull = true;
    }
  }
};

GlucosePluginAdapter.prototype.onDeliveryFailed = function () {
  // Self-heal on BLE NACK/failure: force next tick or pull to emit a full resync
  this.watchAckedTs = 0;
  this.lastSentWatchStatus = null;
  this._lastDeliveredHadTrailingNull = true;
};

GlucosePluginAdapter.prototype._buildOkPayload = function (parsed, nowSec, winMin, watchLastTs, forceFull) {
  var winBins = resolveHistoryBinCount(Math.floor(winMin / 5));
  var readingTs = parsed.readingTs;
  var points = Array.isArray(parsed.points) ? parsed.points : [];
  var currentShift = computeDexcomDisplayShift(readingTs, nowSec, winBins);

  var payload = {
    DEXCOM_VALUE: parsed.value,
    DEXCOM_TREND: parsed.trend,
    DEXCOM_TIMESTAMP: readingTs,
    DEXCOM_STATUS: DEXCOM_STATUS.OK
  };

  if (!forceFull && isFiniteNumber(watchLastTs) && watchLastTs > 0 && readingTs === watchLastTs) {
    // Explicit reply to unchanged reading: omit history
    return {
      payload: enforceInt32Payload(payload),
      hadTrailingNull: currentShift > 0
    };
  }

  var mustFull = Boolean(forceFull) || Boolean(parsed.recoveredFromHistory) ||
                 !isFiniteNumber(watchLastTs) || watchLastTs <= 0;

  if (!mustFull && readingTs > watchLastTs) {
    var stepSec = readingTs - watchLastTs;
    var oneNew = (points.length < 2 || points[1].ts <= watchLastTs);
    var noShiftGap = (currentShift === 0 && !this._lastDeliveredHadTrailingNull);

    // 1-bin steady-state advance: omit DEXCOM_HISTORY when 150 <= step <= 450 and no trailing shift gap
    if (oneNew && stepSec >= DEXCOM_DELTA_MIN_STEP_SEC && stepSec <= DEXCOM_DELTA_MAX_STEP_SEC && noShiftGap) {
      return {
        payload: enforceInt32Payload(payload),
        hadTrailingNull: false
      };
    }

    // 2..12 bin gap: compact 0xFFFE multi-point delta when gap <= 3600s and no trailing shift gap
    if (stepSec >= DEXCOM_DELTA_MIN_STEP_SEC && stepSec <= DEXCOM_DELTA_MAX_AGE_SEC && noShiftGap && points.length > 0) {
      var oldestTs = points[points.length - 1].ts;
      var coversGap = oldestTs <= (watchLastTs + HISTORY_TOLERANCE_SEC);
      if (coversGap) {
        var deltaBytes = buildDexcomDeltaHistoryBytes(points, watchLastTs, readingTs);
        if (deltaBytes && deltaBytes.length > 0) {
          payload.DEXCOM_HISTORY = deltaBytes;
          return {
            payload: enforceInt32Payload(payload),
            hadTrailingNull: false
          };
        }
      }
    }
  }

  // Window-sliced full sync: ONLY the newest winBins = plotWindowMin / 5 bins (48B for 2h default)
  var anchorTs = readingTs + currentShift * HISTORY_STEP_SEC;
  var fullBytes = buildDexcomHistoryBytesFromSorted(points, anchorTs, winBins);
  payload.DEXCOM_HISTORY = fullBytes;

  return {
    payload: enforceInt32Payload(payload),
    hadTrailingNull: (currentShift > 0) || historyHasTrailingNull(fullBytes)
  };
};

// Serve widened/narrowed winBins instantly from lastEnvelopeCache with 0 extra plugin requests.
GlucosePluginAdapter.prototype.buildPayloadForWindow = function (windowMin, nowSecOptional) {
  if (this._lastStatusCode !== DEXCOM_STATUS.OK || !this.lastEnvelopeCache) {
    return null;
  }
  var winMin = (isFiniteNumber(windowMin) && windowMin > 0) ? windowMin : this._getPlotWindowMin();
  var nowSec = isFiniteNumber(nowSecOptional) ? Math.floor(nowSecOptional) : this._nowSec();
  var parsed = parseGlucosePluginEnvelope(this.lastEnvelopeCache, nowSec);
  if (parsed.status !== DEXCOM_STATUS.OK) {
    this.lastEnvelopeCache = null;
    this._lastReadingTs = 0;
    return null;
  }
  var built = this._buildOkPayload(parsed, nowSec, winMin, 0, true);
  return built.payload;
};

GlucosePluginAdapter.prototype._schedulePhaseControl = function (parsed, nowSec) {
  var self = this;
  this._clearTimers();

  if (parsed.status !== DEXCOM_STATUS.OK || !isFiniteNumber(parsed.readingTs) || parsed.readingTs <= 0) {
    return;
  }

  var readingTs = parsed.readingTs;
  var ageSec = nowSec - readingTs;

  // Overdue (nowSec - readingTs >= 315 and readingTs === watchAckedTs):
  // fire at most ONE +20s lag-absorb re-subscribe (~T+352s, clearing 15s dedup floor before watch T+370s)
  if (ageSec >= OVERDUE_MIN_AGE_SEC && readingTs === this.watchAckedTs) {
    if ((!this.watchAwaitingReply || ageSec < LAG_ABSORB_MAX_AGE_SEC) && this._lagAbsorbTs !== readingTs) {
      this._lagAbsorbTs = readingTs;
      this.lagAbsorbAttempted = true;
      this.lagFallbackTimer = setTimeout(function () {
        self.lagFallbackTimer = null;
        self._resubscribe(self.watchAckedTs);
      }, LAG_ABSORB_DELAY_MS);
      if (this.lagFallbackTimer && typeof this.lagFallbackTimer.unref === 'function') {
        this.lagFallbackTimer.unref();
      }
    }
    return;
  }

  // Already phase-locked to T+15..45s (allowing minor negative clock skew): arm ONLY passive T+332s lag-fallback timer
  if (ageSec >= -MAX_FUTURE_SKEW_SEC && ageSec <= PHASE_LOCK_MAX_AGE_SEC) {
    this.lagAbsorbAttempted = false;
    this._lagAbsorbTs = 0;
    var fallbackDelaySec = (readingTs + LAG_FALLBACK_OFFSET_SEC) - nowSec;
    if (fallbackDelaySec < 1) fallbackDelaySec = 1;
    this.lagFallbackTimer = setTimeout(function () {
      self.lagFallbackTimer = null;
      self._resubscribe(self.watchAckedTs);
    }, fallbackDelaySec * 1000);
    if (this.lagFallbackTimer && typeof this.lagFallbackTimer.unref === 'function') {
      this.lagFallbackTimer.unref();
    }
    return;
  }

  // Out of phase (45 < ageSec < 315): schedule one-time phase-anchor re-subscribe at readingTs + 315s
  if (ageSec > PHASE_LOCK_MAX_AGE_SEC && ageSec < OVERDUE_MIN_AGE_SEC) {
    var anchorDelaySec = (readingTs + PHASE_ANCHOR_OFFSET_SEC) - nowSec;
    if (anchorDelaySec < 1) anchorDelaySec = 1;
    this.phaseTimer = setTimeout(function () {
      self.phaseTimer = null;
      self._resubscribe(self.watchAckedTs);
    }, anchorDelaySec * 1000);
    if (this.phaseTimer && typeof this.phaseTimer.unref === 'function') {
      this.phaseTimer.unref();
    }
  }
};

GlucosePluginAdapter.prototype._dispatchToConsumer = function (payload, hadTrailingNull, readingTs, mappedStatus) {
  var prevAckedTs = this.watchAckedTs;
  var prevSentStatus = this.lastSentWatchStatus;
  var isReply = this.watchAwaitingReply;
  var pullCb = this._pendingPullCallback;
  this.watchAwaitingReply = false;
  this._pendingPullCallback = null;
  this._pendingPullForceFull = false;

  if (payload) {
    if (mappedStatus === DEXCOM_STATUS.OK && isFiniteNumber(readingTs) && readingTs > 0) {
      var hasFullHist = Array.isArray(payload.DEXCOM_HISTORY) &&
                        payload.DEXCOM_HISTORY.length >= 4 &&
                        ((payload.DEXCOM_HISTORY[0] | (payload.DEXCOM_HISTORY[1] << 8)) !== DELTA_HISTORY_MAGIC);
      if (hasFullHist) {
        this._needsFullHistory = false;
      }
      this.watchAckedTs = readingTs;
      this.lastDeliveredTs = readingTs;
      this.lastSentWatchStatus = DEXCOM_STATUS.OK;
      this._lastDeliveredHadTrailingNull = Boolean(hadTrailingNull);
    } else {
      this.lastSentWatchStatus = mappedStatus;
      if (mappedStatus === DEXCOM_STATUS.SETUP ||
          mappedStatus === DEXCOM_STATUS.AUTH_ERR ||
          mappedStatus === DEXCOM_STATUS.NONE ||
          mappedStatus === DEXCOM_STATUS.NO_PLUGIN) {
        // Watch clears persisted history on SETUP/AUTH_ERR/NONE/NO_PLUGIN (dexcom_layer.c clear_history)
        this._needsFullHistory = false;
        this.watchAckedTs = 0;
        this.lastDeliveredTs = 0;
        this._lastDeliveredHadTrailingNull = true;
      }
    }
  }

  if (isReply && typeof pullCb === 'function') {
    pullCb(payload);
    return;
  }

  if (payload && typeof this._onUnsolicitedPayload === 'function') {
    this._onUnsolicitedPayload(payload, { prevAckedTs: prevAckedTs, prevSentStatus: prevSentStatus });
  }
};

GlucosePluginAdapter.prototype._canServeCoreWithoutHistory = function (parsed, nowSec) {
  if (parsed.status !== DEXCOM_STATUS.OK || parsed.recoveredFromHistory) {
    return false;
  }
  if (!isFiniteNumber(parsed.readingTs) || parsed.readingTs <= 0) {
    return false;
  }
  if (!isFiniteNumber(this.watchAckedTs) || this.watchAckedTs <= 0) {
    return false;
  }
  if (this._pendingPullForceFull || this._needsFullHistory || this._lastDeliveredHadTrailingNull) {
    return false;
  }
  if (parsed.readingTs === this.watchAckedTs) {
    return true;
  }
  var winBins = resolveHistoryBinCount(Math.floor(this._getPlotWindowMin() / 5));
  if (computeDexcomDisplayShift(parsed.readingTs, nowSec, winBins) !== 0) {
    return false;
  }
  var stepSec = parsed.readingTs - this.watchAckedTs;
  return stepSec >= DEXCOM_DELTA_MIN_STEP_SEC && stepSec <= DEXCOM_DELTA_MAX_STEP_SEC;
};

GlucosePluginAdapter.prototype._handleData = function (envelope) {
  // Defense-in-depth: host treats subscribeToSource({ plugin }) as preferred, not exclusive.
  var envUuid = (envelope && typeof envelope === 'object' && typeof envelope.pluginUuid === 'string')
    ? normalizeUuid(envelope.pluginUuid)
    : '';
  if (envUuid !== DEXCOM_PLUGIN_UUID) {
    this._handleError({ code: 'PLUGIN_UNAVAILABLE' });
    return;
  }

  this._errorRetryCount = 0;
  this._pluginWatchCount = 0;

  var nowSec = this._nowSec();
  if (this.watchAckedTs > nowSec + MAX_FUTURE_SKEW_SEC) {
    this.watchAckedTs = 0;
    this.lastDeliveredTs = 0;
    this._lastDeliveredHadTrailingNull = true;
    this.lagAbsorbAttempted = false;
    this._lagAbsorbTs = 0;
  }
  if (this.suppressInitialIfTsLE > nowSec + MAX_FUTURE_SKEW_SEC) {
    this.suppressInitialIfTsLE = 0;
  }

  var unpackedCheck = unpackGlucoseProps(envelope);
  var instanceId = (unpackedCheck.ok && typeof unpackedCheck.instanceId === 'string')
    ? unpackedCheck.instanceId
    : '';
  if (instanceId && this._lastInstanceId && instanceId !== this._lastInstanceId) {
    this.watchAckedTs = 0;
    this.lastDeliveredTs = 0;
    this._lastDeliveredHadTrailingNull = true;
    this.lastEnvelopeCache = null;
    this._lastReadingTs = 0;
    this.suppressInitialIfTsLE = 0;
    this.lagAbsorbAttempted = false;
    this._lagAbsorbTs = 0;
  }
  if (instanceId) {
    this._lastInstanceId = instanceId;
    this._writeStoredInstanceId(instanceId);
  }

  var parsed = parseGlucosePluginEnvelope(envelope, nowSec);
  var mappedStatus = parsed.status;
  var readingTs = (mappedStatus === DEXCOM_STATUS.OK && isFiniteNumber(parsed.readingTs)) ? parsed.readingTs : 0;
  var hasHistoryProp = Boolean(unpackedCheck.ok && unpackedCheck.props &&
                               unpackedCheck.props.history !== undefined &&
                               unpackedCheck.props.history !== null);

  var suppressThreshold = this.suppressInitialIfTsLE;
  var watchIsOk = (this.lastSentWatchStatus === null || this.lastSentWatchStatus === DEXCOM_STATUS.OK);
  var isSilentSuppressed = (
    watchIsOk &&
    !this.watchAwaitingReply &&
    mappedStatus === DEXCOM_STATUS.OK &&
    suppressThreshold > 0 &&
    readingTs <= suppressThreshold
  );
  var isOverdueUnchanged = (
    watchIsOk &&
    mappedStatus === DEXCOM_STATUS.OK &&
    readingTs > 0 &&
    readingTs === this.watchAckedTs &&
    (nowSec - readingTs) >= OVERDUE_MIN_AGE_SEC
  );

  // If a core-only subscription (no 'history' requested) receives anything that cannot be served
  // as a clean 1-bin advance or silent suppression, upgrade to full GLUCOSE_PROPERTIES before
  // touching caches or dispatching to the watch.
  if (!this._subHasHistory && !hasHistoryProp) {
    var needsUpgradeOk = (mappedStatus === DEXCOM_STATUS.OK) &&
      !isSilentSuppressed && !isOverdueUnchanged &&
      !this._canServeCoreWithoutHistory(parsed, nowSec);
    var needsUpgradeMissing = (mappedStatus === DEXCOM_STATUS.NONE) ||
      (mappedStatus === DEXCOM_STATUS.NET_ERR &&
       (parsed.pluginStatus === 'ok' || parsed.pluginStatus === '' || parsed.pluginStatus === 'nodata'));
    if (needsUpgradeOk || needsUpgradeMissing) {
      this._subscribe(suppressThreshold, true);
      return;
    }
  }

  if (envelope && typeof envelope === 'object' && typeof envelope.pluginUuid === 'string' && envelope.pluginUuid) {
    this._lastPluginUuid = envelope.pluginUuid;
  }
  this._lastStatusCode = mappedStatus;
  if (mappedStatus === DEXCOM_STATUS.OK) {
    this._lastStatusReason = 'ok';
  } else if (parsed.pluginStatus === 'denied') {
    this._lastStatusReason = 'permission_denied';
  } else if (mappedStatus === DEXCOM_STATUS.SETUP) {
    this._lastStatusReason = 'setup';
  } else if (mappedStatus === DEXCOM_STATUS.AUTH_ERR) {
    this._lastStatusReason = 'auth_err';
  } else if (mappedStatus === DEXCOM_STATUS.NONE) {
    this._lastStatusReason = 'none';
  } else {
    this._lastStatusReason = 'net_err';
  }
  if (mappedStatus === DEXCOM_STATUS.OK) {
    if (hasHistoryProp) {
      this.lastEnvelopeCache = envelope;
    } else if (readingTs !== this._lastReadingTs) {
      this.lastEnvelopeCache = null;
    }
    this._lastReadingTs = readingTs;
    if (readingTs > this.lastDeliveredTs && readingTs > this.watchAckedTs) {
      this.lagAbsorbAttempted = false;
      this._lagAbsorbTs = 0;
    }
  } else if (mappedStatus === DEXCOM_STATUS.SETUP ||
             mappedStatus === DEXCOM_STATUS.AUTH_ERR ||
             mappedStatus === DEXCOM_STATUS.NONE ||
             mappedStatus === DEXCOM_STATUS.NO_PLUGIN) {
    this.lastEnvelopeCache = null;
    this._lastReadingTs = 0;
  }

  // Schedule phase-locking / lag-fallback / lag-absorb BEFORE potentially mutating watchAckedTs
  this._schedulePhaseControl(parsed, nowSec);

  this.suppressInitialIfTsLE = 0;

  // Watch explicitly waiting for a reply (appmessage REQUEST_DATA)
  if (this.watchAwaitingReply) {
    if (mappedStatus === DEXCOM_STATUS.OK) {
      var winMin = this._getPlotWindowMin();
      var built = this._buildOkPayload(parsed, nowSec, winMin, this.watchAckedTs, this._pendingPullForceFull || this._needsFullHistory);
      this._dispatchToConsumer(built.payload, built.hadTrailingNull, readingTs, mappedStatus);
    } else {
      this._dispatchToConsumer(enforceInt32Payload({ DEXCOM_STATUS: mappedStatus }), false, 0, mappedStatus);
    }
    return;
  }

  // Unsolicited path:
  // 1. Overdue unchanged -> suppress BLE (0 packets)
  if (isOverdueUnchanged) {
    return;
  }

  // 2. Silent 'ready' seeding suppression
  if (watchIsOk && mappedStatus === DEXCOM_STATUS.OK && suppressThreshold > 0 && readingTs <= suppressThreshold) {
    if (this.watchAckedTs < readingTs) {
      this.watchAckedTs = readingTs;
    }
    if (this.lastSentWatchStatus === null) {
      this.lastSentWatchStatus = DEXCOM_STATUS.OK;
    }
    return;
  }

  // 3. Strict Unsolicited BLE Dedup Gate:
  //    NEVER emit DEXCOM_* over BLE unless:
  //      (mappedStatus === DEXCOM_STATUS.OK && readingTs > watchAckedTs)
  //      OR (mappedStatus !== lastSentWatchStatus)
  var allowed = (mappedStatus === DEXCOM_STATUS.OK && readingTs > this.watchAckedTs) ||
                (mappedStatus !== this.lastSentWatchStatus);
  if (!allowed) {
    return;
  }

  if (mappedStatus === DEXCOM_STATUS.OK) {
    var winMinPush = this._getPlotWindowMin();
    var builtPush = this._buildOkPayload(parsed, nowSec, winMinPush, this.watchAckedTs, this._needsFullHistory);
    this._dispatchToConsumer(builtPush.payload, builtPush.hadTrailingNull, readingTs, mappedStatus);
  } else {
    this._dispatchToConsumer(enforceInt32Payload({ DEXCOM_STATUS: mappedStatus }), false, 0, mappedStatus);
  }
};

GlucosePluginAdapter.prototype._scheduleErrorRetry = function () {
  var self = this;
  if (!this._pebble || typeof this._pebble.subscribeToSource !== 'function') {
    return;
  }
  if (this._errorRetryCount >= ERROR_RETRY_MAX_ATTEMPTS) {
    return;
  }
  if (this._errorRetryTimer !== null) {
    clearTimeout(this._errorRetryTimer);
    this._errorRetryTimer = null;
  }
  if (this._pluginWatchTimer !== null) {
    clearTimeout(this._pluginWatchTimer);
    this._pluginWatchTimer = null;
  }
  var attempt = this._errorRetryCount;
  this._errorRetryCount += 1;
  var delayMs = ERROR_RETRY_BASE_MS * Math.pow(2, attempt);
  if (delayMs > ERROR_RETRY_MAX_DELAY_MS) {
    delayMs = ERROR_RETRY_MAX_DELAY_MS;
  }
  var myGen = this._subGen;
  this._errorRetryTimer = setTimeout(function () {
    self._errorRetryTimer = null;
    if (myGen !== self._subGen) {
      return;
    }
    var retrySuppressTs = (self.lastSentWatchStatus === null || self.lastSentWatchStatus === DEXCOM_STATUS.OK)
      ? self.watchAckedTs
      : 0;
    self._resubscribe(retrySuppressTs);
  }, delayMs);
  if (this._errorRetryTimer && typeof this._errorRetryTimer.unref === 'function') {
    this._errorRetryTimer.unref();
  }
};

GlucosePluginAdapter.prototype._schedulePluginWatch = function () {
  var self = this;
  if (!this._pebble ||
      typeof this._pebble.enumeratePlugins !== 'function' ||
      typeof this._pebble.subscribeToSource !== 'function') {
    return;
  }
  if (this._pluginWatchCount >= PLUGIN_REINSTALL_MAX_ATTEMPTS) {
    return;
  }
  if (this._pluginWatchTimer !== null) {
    clearTimeout(this._pluginWatchTimer);
    this._pluginWatchTimer = null;
  }
  var myGen = this._subGen;
  this._pluginWatchCount += 1;

  function handleList(list) {
    if (myGen !== self._subGen || self.isAttached()) {
      return;
    }
    if (Array.isArray(list) && hasTargetDexcomPlugin(list)) {
      self._pluginWatchCount = 0;
      self.watchAckedTs = 0;
      self.lastDeliveredTs = 0;
      self._lastDeliveredHadTrailingNull = true;
      self._subscribe(0, true);
      return;
    }
    self._schedulePluginWatch();
  }

  this._pluginWatchTimer = setTimeout(function () {
    self._pluginWatchTimer = null;
    if (myGen !== self._subGen || self.isAttached()) {
      return;
    }
    var raw = null;
    try {
      raw = self._pebble.enumeratePlugins();
    } catch (e) {
      self._schedulePluginWatch();
      return;
    }
    if (Array.isArray(raw)) {
      handleList(raw);
      return;
    }
    if (raw && typeof raw.then === 'function') {
      raw.then(handleList, function () {
        if (myGen === self._subGen && !self.isAttached()) {
          self._schedulePluginWatch();
        }
      });
      return;
    }
    self._schedulePluginWatch();
  }, PLUGIN_REINSTALL_POLL_MS);
  if (this._pluginWatchTimer && typeof this._pluginWatchTimer.unref === 'function') {
    this._pluginWatchTimer.unref();
  }
};

GlucosePluginAdapter.prototype._finalizeError = function (err, scheduleRetry) {
  var prevStatusCode = this._lastStatusCode;
  var mappedStatus = mapPluginErrorToStatus(err);
  this._lastStatusCode = mappedStatus;
  var errCode = (err && typeof err.code === 'string') ? err.code.toUpperCase() : '';
  if (errCode === 'PERMISSION_DENIED') {
    this._lastStatusReason = 'permission_denied';
    this.lastEnvelopeCache = null;
    this._lastReadingTs = 0;
  } else if (errCode === 'PLUGIN_UNAVAILABLE') {
    this._lastStatusReason = 'plugin_unavailable';
    this.lastEnvelopeCache = null;
    this._lastReadingTs = 0;
  } else {
    this._lastStatusReason = 'net_err';
  }

  if (this.watchAwaitingReply) {
    this._dispatchToConsumer(enforceInt32Payload({ DEXCOM_STATUS: mappedStatus }), false, 0, mappedStatus);
  } else if (mappedStatus !== this.lastSentWatchStatus) {
    // Strict Unsolicited BLE Dedup Gate on error status transitions
    this._dispatchToConsumer(enforceInt32Payload({ DEXCOM_STATUS: mappedStatus }), false, 0, mappedStatus);
  }

  if (errCode === 'PLUGIN_UNAVAILABLE' && prevStatusCode !== DEXCOM_STATUS.NO_PLUGIN) {
    this._pluginWatchCount = 0;
    this._schedulePluginWatch();
  } else if (scheduleRetry) {
    this._scheduleErrorRetry();
  }
};

GlucosePluginAdapter.prototype._handleError = function (err) {
  var self = this;
  var wasSubPending = this._subPending;
  this._teardownSub();
  var errGen = this._subGen;
  var errCode = (err && typeof err.code === 'string') ? err.code.toUpperCase() : '';

  if (errCode === 'PLUGIN_UNAVAILABLE' || errCode === 'PERMISSION_DENIED') {
    this._errorRetryCount = 0;
    this._finalizeError(err, false);
    return;
  }

  // If enumeratePlugins() itself hung until SNAPSHOT_TIMEOUT_MS, finalize immediately without re-invoking it.
  if (errCode === 'TIMEOUT' && wasSubPending) {
    this._finalizeError(err, true);
    return;
  }

  if (this._pebble && typeof this._pebble.enumeratePlugins === 'function') {
    var rawPlugins = null;
    try {
      rawPlugins = this._pebble.enumeratePlugins();
    } catch (e) {
      rawPlugins = null;
    }
    if (Array.isArray(rawPlugins)) {
      if (!hasTargetDexcomPlugin(rawPlugins)) {
        this._errorRetryCount = 0;
        this._finalizeError({ code: 'PLUGIN_UNAVAILABLE' }, false);
        return;
      }
      this._finalizeError(err, true);
      return;
    }
    if (rawPlugins && typeof rawPlugins.then === 'function') {
      var settled = false;
      var enumTimer = setTimeout(function () {
        if (settled || errGen !== self._subGen) {
          return;
        }
        settled = true;
        self._finalizeError(err, true);
      }, ERROR_ENUM_TIMEOUT_MS);
      if (enumTimer && typeof enumTimer.unref === 'function') {
        enumTimer.unref();
      }
      rawPlugins.then(
        function (list) {
          if (settled || errGen !== self._subGen) {
            return;
          }
          settled = true;
          clearTimeout(enumTimer);
          if (Array.isArray(list) && !hasTargetDexcomPlugin(list)) {
            self._errorRetryCount = 0;
            self._finalizeError({ code: 'PLUGIN_UNAVAILABLE' }, false);
            return;
          }
          self._finalizeError(err, true);
        },
        function () {
          if (settled || errGen !== self._subGen) {
            return;
          }
          settled = true;
          clearTimeout(enumTimer);
          self._finalizeError(err, true);
        }
      );
      return;
    }
  }

  this._finalizeError(err, true);
};

GlucosePluginAdapter.prototype._shouldRequestHistory = function (suppressTs) {
  if (this._pendingPullForceFull || this._needsFullHistory || this._lastDeliveredHadTrailingNull) {
    return true;
  }
  var refTs = (isFiniteNumber(suppressTs) && suppressTs > 0) ? suppressTs : this.watchAckedTs;
  if (!isFiniteNumber(refTs) || refTs <= 0) {
    return true;
  }
  var age = this._nowSec() - refTs;
  return age < -60 || age > DEXCOM_DELTA_MAX_STEP_SEC;
};

GlucosePluginAdapter.prototype._subscribe = function (suppressTs, forceHistoryOptional) {
  var self = this;
  this._teardownSub();
  this.suppressInitialIfTsLE = (isFiniteNumber(suppressTs) && suppressTs > 0) ? Math.floor(suppressTs) : 0;

  if (!this._pebble || typeof this._pebble.subscribeToSource !== 'function') {
    this._handleError({ code: 'PLUGIN_UNAVAILABLE' });
    return;
  }

  var myGen = this._subGen;
  var wantHistory = Boolean(forceHistoryOptional) || this._shouldRequestHistory(this.suppressInitialIfTsLE);
  this._subHasHistory = wantHistory;
  var reqProps = wantHistory
    ? GLUCOSE_PROPERTIES.slice()
    : GLUCOSE_CORE_PROPERTIES.slice();

  this._subPending = true;

  if (this.watchAwaitingReply) {
    this._snapshotTimer = setTimeout(function () {
      if (myGen !== self._subGen || !self.watchAwaitingReply) {
        return;
      }
      self._snapshotTimer = null;
      self._handleError({ code: 'TIMEOUT' });
    }, SNAPSHOT_TIMEOUT_MS);
    if (this._snapshotTimer && typeof this._snapshotTimer.unref === 'function') {
      this._snapshotTimer.unref();
    }
  }

  function openSub() {
    if (myGen !== self._subGen) {
      return;
    }
    var handle = null;
    try {
      handle = self._pebble.subscribeToSource({
        category: 'health',
        item: 'glucose',
        plugin: DEXCOM_PLUGIN_UUID,
        properties: reqProps,
        onData: function (envelope) {
          if (myGen !== self._subGen) {
            return;
          }
          self._handleData(envelope);
        },
        onError: function (err) {
          if (myGen !== self._subGen) {
            return;
          }
          self._handleError(err);
        }
      });
    } catch (err) {
      self._subPending = false;
      if (myGen === self._subGen) {
        self._handleError(err);
      }
      return;
    }

    self._subPending = false;
    if (myGen !== self._subGen) {
      // Synchronous callback already triggered dispose() or another re-subscribe
      if (handle && typeof handle.unsubscribe === 'function') {
        try {
          handle.unsubscribe();
        } catch (e) {
          // Ignore unsubscribe error
        }
      }
      return;
    }
    self.activeSub = handle;
  }

  // Pre-check enumeratePlugins() so we never subscribe to (or prompt for) an unrelated health/glucose plugin.
  if (typeof this._pebble.enumeratePlugins === 'function') {
    var rawPlugins = null;
    try {
      rawPlugins = this._pebble.enumeratePlugins();
    } catch (err) {
      rawPlugins = null;
    }
    if (Array.isArray(rawPlugins)) {
      if (!hasTargetDexcomPlugin(rawPlugins)) {
        this._subPending = false;
        this._handleError({ code: 'PLUGIN_UNAVAILABLE' });
        return;
      }
      openSub();
      return;
    }
    if (rawPlugins && typeof rawPlugins.then === 'function') {
      rawPlugins.then(
        function (list) {
          if (myGen !== self._subGen) {
            return;
          }
          if (Array.isArray(list) && !hasTargetDexcomPlugin(list)) {
            self._subPending = false;
            self._handleError({ code: 'PLUGIN_UNAVAILABLE' });
            return;
          }
          openSub();
        },
        function () {
          if (myGen !== self._subGen) {
            return;
          }
          openSub();
        }
      );
      return;
    }
  }

  openSub();
};

GlucosePluginAdapter.prototype._resubscribe = function (suppressTs) {
  this._subscribe(suppressTs);
};

// Silent 'ready' seeding: attaches health/glucose without sending an initial BLE packet
// if readingTs <= suppressInitialIfTsLE (when watch last status is OK / omitted / null).
// When initialWatchStatusOptional is non-OK, suppresses duplicate error pushes while
// allowing immediate recovery to OK (and full history after SETUP/NONE).
GlucosePluginAdapter.prototype.attachSilent = function (suppressInitialIfTsLE, initialWatchStatusOptional) {
  var prevCb = this._pendingPullCallback;
  var seedTs = (isFiniteNumber(suppressInitialIfTsLE) && suppressInitialIfTsLE > 0)
    ? Math.floor(suppressInitialIfTsLE)
    : 0;
  this._errorRetryCount = 0;
  this.watchAwaitingReply = false;
  this._pendingPullCallback = null;
  this._pendingPullForceFull = false;
  if (typeof prevCb === 'function') {
    prevCb(null);
  }

  var hasExplicitNonOk = isFiniteNumber(initialWatchStatusOptional) &&
                         initialWatchStatusOptional !== DEXCOM_STATUS.OK;
  if (hasExplicitNonOk) {
    this.lastSentWatchStatus = initialWatchStatusOptional;
    this._lastStatusCode = initialWatchStatusOptional;
    if (initialWatchStatusOptional === DEXCOM_STATUS.NO_PLUGIN) {
      this._lastStatusReason = 'plugin_unavailable';
    } else if (initialWatchStatusOptional === DEXCOM_STATUS.SETUP) {
      this._lastStatusReason = 'setup';
    } else if (initialWatchStatusOptional === DEXCOM_STATUS.AUTH_ERR) {
      this._lastStatusReason = 'auth_err';
    } else if (initialWatchStatusOptional === DEXCOM_STATUS.NONE) {
      this._lastStatusReason = 'none';
    } else {
      this._lastStatusReason = 'net_err';
    }
    if (initialWatchStatusOptional === DEXCOM_STATUS.NET_ERR) {
      this.watchAckedTs = seedTs;
      this._lastDeliveredHadTrailingNull = !(seedTs > 0);
    } else {
      this.watchAckedTs = 0;
      this._lastDeliveredHadTrailingNull = true;
    }
    this._subscribe(0);
    return;
  }

  if (seedTs > 0) {
    this._needsFullHistory = false;
    if (this.watchAckedTs < seedTs) {
      this.watchAckedTs = seedTs;
    }
    if (this.lastSentWatchStatus === null) {
      this.lastSentWatchStatus = DEXCOM_STATUS.OK;
    }
  }
  this._subscribe(seedTs);
};

// Explicit watch pull (e.g. appmessage REQUEST_DATA or settings fallback when cache empty).
GlucosePluginAdapter.prototype.requestSnapshot = function (watchLastTs, onResult, forceFull) {
  var prevCb = this._pendingPullCallback;
  this._pendingPullCallback = null;
  if (typeof prevCb === 'function') {
    prevCb(null);
  }

  this._errorRetryCount = 0;
  var ts = (isFiniteNumber(watchLastTs) && watchLastTs > 0) ? Math.floor(watchLastTs) : 0;
  this.watchAckedTs = ts;
  if (ts === 0) {
    this.lastSentWatchStatus = null;
    this._lastDeliveredHadTrailingNull = true;
    this.lagAbsorbAttempted = false;
    this._lagAbsorbTs = 0;
  }
  this.watchAwaitingReply = true;
  this._pendingPullCallback = (typeof onResult === 'function') ? onResult : null;
  var wantFull = Boolean(forceFull) || (ts === 0);
  this._pendingPullForceFull = wantFull;
  if (wantFull) {
    this._needsFullHistory = true;
  }

  this._subscribe(0);
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    GlucosePluginAdapter: GlucosePluginAdapter,
    DEXCOM_PLUGIN_UUID: DEXCOM_PLUGIN_UUID,
    DEXCOM_PLUGIN_NAME: DEXCOM_PLUGIN_NAME,
    hasTargetDexcomPlugin: hasTargetDexcomPlugin,
    DEXCOM_STATUS: DEXCOM_STATUS,
    GLUCOSE_PROPERTIES: GLUCOSE_PROPERTIES,
    GLUCOSE_CORE_PROPERTIES: GLUCOSE_CORE_PROPERTIES,
    HISTORY_BINS: HISTORY_BINS,
    MAX_HISTORY_BINS: MAX_HISTORY_BINS,
    HISTORY_STEP_SEC: HISTORY_STEP_SEC,
    HISTORY_TOLERANCE_SEC: HISTORY_TOLERANCE_SEC,
    CGM_FRESH_HOLD_SEC: CGM_FRESH_HOLD_SEC,
    MISSING_BIN_SENTINEL: MISSING_BIN_SENTINEL,
    DELTA_HISTORY_MAGIC: DELTA_HISTORY_MAGIC,
    LOW_SENTINEL: LOW_SENTINEL,
    HIGH_SENTINEL: HIGH_SENTINEL,
    MIN_VALID_TS: MIN_VALID_TS,
    MAX_FUTURE_SKEW_SEC: MAX_FUTURE_SKEW_SEC,
    SNAPSHOT_TIMEOUT_MS: SNAPSHOT_TIMEOUT_MS,
    ERROR_RETRY_BASE_MS: ERROR_RETRY_BASE_MS,
    ERROR_RETRY_MAX_ATTEMPTS: ERROR_RETRY_MAX_ATTEMPTS,
    PLUGIN_REINSTALL_POLL_MS: PLUGIN_REINSTALL_POLL_MS,
    PLUGIN_REINSTALL_MAX_ATTEMPTS: PLUGIN_REINSTALL_MAX_ATTEMPTS,
    PHASE_LOCK_MAX_AGE_SEC: PHASE_LOCK_MAX_AGE_SEC,
    PHASE_ANCHOR_OFFSET_SEC: PHASE_ANCHOR_OFFSET_SEC,
    LAG_FALLBACK_OFFSET_SEC: LAG_FALLBACK_OFFSET_SEC,
    LAG_ABSORB_MAX_AGE_SEC: LAG_ABSORB_MAX_AGE_SEC,
    LAG_ABSORB_DELAY_MS: LAG_ABSORB_DELAY_MS,
    parseGlucoseUnit: parseGlucoseUnit,
    convertGlucoseToMgDl: convertGlucoseToMgDl,
    parseDexcomTrend: parseDexcomTrend,
    parsePluginTrend: parsePluginTrend,
    resolveHistoryBinCount: resolveHistoryBinCount,
    computeDexcomDisplayShift: computeDexcomDisplayShift,
    buildDexcomHistoryBytes: buildDexcomHistoryBytes,
    buildDexcomHistoryBytesFromSorted: buildDexcomHistoryBytesFromSorted,
    buildDexcomDeltaHistoryBytes: buildDexcomDeltaHistoryBytes,
    resampleGlucoseSeries: resampleGlucoseSeries,
    parseGlucosePluginEnvelope: parseGlucosePluginEnvelope,
    enforceInt32Payload: enforceInt32Payload,
    mapPluginErrorToStatus: mapPluginErrorToStatus
  };
}
