'use strict';

var glucoseModule = require('./glucose_plugin_adapter');
var weatherModule = require('./weather_plugin_adapter');
var discoveryModule = require('./plugin_discovery_service');
var settingsLogic = require('./settings_logic');

var GlucosePluginAdapter = glucoseModule.GlucosePluginAdapter;
var WeatherPluginAdapter = weatherModule.WeatherPluginAdapter;
var PluginDiscoveryService = discoveryModule.PluginDiscoveryService;

var DEBUG = false;

var THRESHOLD_MIN = settingsLogic.THRESH_MIN;
var THRESHOLD_MAX = settingsLogic.THRESH_MAX;
var DEFAULT_THRESHOLDS = {
  plot_min: 60,
  target_min: 80,
  target_max: 180,
  plot_max: 240
};
var DEFAULT_GLUCOSE_UNIT = 'mgdl';
var DEFAULT_MMOL_THRESHOLDS = {
  plot_min: 54,
  target_min: 72,
  target_max: 180,
  plot_max: 252
};
var THRESHOLDS_CUSTOMIZED_KEY = 'CGM_THRESHOLDS_CUSTOMIZED';

var DEFAULT_PLOT_WINDOW_MIN = 120;
var MIN_PLOT_WINDOW_MIN = 30;
var MAX_PLOT_WINDOW_MIN = 360;
var PLOT_WINDOW_STEP_MIN = 30;
var DEFAULT_PLOT_DYNAMIC_MAX = false;
var DEFAULT_PLOT_DYNAMIC_MIN = false;
var DEFAULT_WEATHER_UNIT = 'auto';

var THEME_MODE = {
  LIGHT: 0,
  DARK: 1,
  AUTO: 2
};
var DEFAULT_THEME_CONFIG = {
  mode: THEME_MODE.LIGHT,
  dark_start: 20,
  dark_end: 7
};

var DEXCOM_STATUS = glucoseModule.DEXCOM_STATUS;
var DEXCOM_PLUGIN_UUID = glucoseModule.DEXCOM_PLUGIN_UUID;
var DEXCOM_PLUGIN_NAME = glucoseModule.DEXCOM_PLUGIN_NAME;
var WEATHER_STATUS = weatherModule.WEATHER_STATUS;

var HISTORY_BINS = glucoseModule.HISTORY_BINS;
var MAX_HISTORY_BINS = glucoseModule.MAX_HISTORY_BINS;
var HISTORY_STEP_SEC = glucoseModule.HISTORY_STEP_SEC;
var HISTORY_TOLERANCE_SEC = glucoseModule.HISTORY_TOLERANCE_SEC;
var CGM_FRESH_HOLD_SEC = glucoseModule.CGM_FRESH_HOLD_SEC;
var MISSING_BIN_SENTINEL = glucoseModule.MISSING_BIN_SENTINEL;
var DELTA_HISTORY_MAGIC = glucoseModule.DELTA_HISTORY_MAGIC;
var DEXCOM_DELTA_MAX_AGE_SEC = 3600;
var DEXCOM_DELTA_MIN_STEP_SEC = 150;
var DEXCOM_DELTA_MAX_STEP_SEC = 450;

var INT32_MAX = 2147483647;
var PLOT_MAX_MIGRATED_KEY = 'CGM_PLOT_MAX_MIGRATED_V2';
var SETTINGS_SYNC_KEY = 'LAST_SYNCED_SETTINGS_V2';

var READY_DEFER_MS = 200;                  // Defer 'ready' so OS-respawned 'appmessage' runs first
var READY_DEXCOM_FRESH_SEC = 360;          // Match watch POLL_DEXCOM_SLACK_SEC
var READY_REPLY_STALE_SEC = 330;           // 5.5 min phone skew cushion (> 320s) for stale relaunch replies
var ERROR_ENUM_TIMEOUT_MS = 1500;          // Timeout for async enumeratePlugins() check during fail cooldown
var READY_WEATHER_FRESH_MS = 1800000;      // 30 min (day: 06:00..23:59)
var READY_WEATHER_OVERNIGHT_FRESH_MS = 7200000; // 2 hrs (overnight: 00:00..05:59)
var WEATHER_PIGGYBACK_LEAD_MS = 150000;    // 2m30s lead matching C POLL_WEATHER_PIGGYBACK_LEAD_SEC
var READY_FAIL_COOLDOWN_MS = 120000;       // Avoid 'ready' bypassing outage backoff on app switches
var WEATHER_MAX_FAIL_BACKOFF_MS = 1800000; // 30m daytime cap (2h overnight once maxed)
var COALESCE_DEADLINE_MS = 3500;
var MIN_VALID_TS = glucoseModule.MIN_VALID_TS;

var ALLOWED_SETTINGS_INPUT_KEYS = {
  CGM_PLOT_MIN: true, CGM_TARGET_MIN: true, CGM_TARGET_MAX: true, CGM_PLOT_MAX: true,
  plot_min: true, target_min: true, target_max: true, plot_max: true,
  CGM_PLOT_WINDOW_HR: true, CGM_PLOT_WINDOW_MIN: true,
  CGM_PLOT_DYNAMIC_MAX: true,
  CGM_PLOT_DYNAMIC_MIN: true,
  CGM_GLUCOSE_UNIT: true,
  THEME_MODE: true, THEME_DARK_START: true, THEME_DARK_END: true,
  mode: true, dark_start: true, dark_end: true,
  WEATHER_UNIT: true
};
var ALLOWED_GLUCOSE_REASONS = {
  ok: true, setup: true, auth_err: true, none: true, net_err: true,
  permission_denied: true, plugin_unavailable: true
};
var ALLOWED_WEATHER_STATUSES = {
  ok: true, net_err: true, permission_denied: true, plugin_unavailable: true
};

function lsGet(storage, key) {
  if (!storage || typeof storage.getItem !== 'function') return null;
  try { return storage.getItem(key); } catch (err) { return null; }
}
function lsSet(storage, key, val) {
  if (!storage || typeof storage.setItem !== 'function') return;
  try { storage.setItem(key, val); } catch (err) { /* ignore quota/storage errors */ }
}
function lsRemove(storage, key) {
  if (!storage || typeof storage.removeItem !== 'function') return;
  try { storage.removeItem(key); } catch (err) { /* ignore quota/storage errors */ }
}
function loadValidatedDexcomTs(storage, nowMs) {
  var raw = lsGet(storage, 'LAST_DEXCOM_TS');
  var parsed = coerceStrictInt(raw);
  var nowSec = Math.floor(nowMs / 1000);
  if (parsed !== null && parsed >= MIN_VALID_TS && parsed <= (nowSec + 60)) {
    return parsed;
  }
  return 0;
}
function providerListContains(list, name) {
  if (!Array.isArray(list) || !name) return false;
  for (var i = 0; i < list.length; i++) {
    if (list[i] && list[i].name === name) return true;
  }
  return false;
}

var DEXCOM_DATA_KEYS = ['DEXCOM_VALUE', 'DEXCOM_TREND', 'DEXCOM_TIMESTAMP', 'DEXCOM_HISTORY', 'DEXCOM_STATUS'];
var WEATHER_DATA_KEYS = ['WEATHER_TEMP', 'WEATHER_ICON', 'WEATHER_IS_DAY', 'WEATHER_MAX_TEMP', 'WEATHER_MIN_TEMP', 'WEATHER_STATUS'];
var SETTINGS_DATA_KEYS = [
  'CGM_PLOT_MIN', 'CGM_TARGET_MIN', 'CGM_TARGET_MAX', 'CGM_PLOT_MAX',
  'CGM_PLOT_WINDOW_MIN', 'CGM_PLOT_DYNAMIC_MAX', 'CGM_PLOT_DYNAMIC_MIN', 'CGM_GLUCOSE_UNIT',
  'THEME_MODE', 'THEME_DARK_START', 'THEME_DARK_END'
];

function debugLog(msg) {
  if (DEBUG) {
    console.log(msg);
  }
}

function isFiniteNumber(val) {
  return typeof val === 'number' && isFinite(val);
}

function extractClayValue(entry) {
  if (entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'value')) {
    return entry.value;
  }
  return entry;
}

function coerceStrictInt(val) {
  if (typeof val === 'number') {
    if (isFinite(val) && Math.floor(val) === val && val >= 0 && val <= INT32_MAX) {
      return val;
    }
    return null;
  }
  if (typeof val === 'string' && /^\d+$/.test(val)) {
    var parsed = parseInt(val, 10);
    return (isFinite(parsed) && parsed >= 0 && parsed <= INT32_MAX) ? parsed : null;
  }
  return null;
}

function extractThresholdCandidates(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  var plotMinRaw = Object.prototype.hasOwnProperty.call(raw, 'CGM_PLOT_MIN')
    ? extractClayValue(raw.CGM_PLOT_MIN)
    : raw.plot_min;
  var targetMinRaw = Object.prototype.hasOwnProperty.call(raw, 'CGM_TARGET_MIN')
    ? extractClayValue(raw.CGM_TARGET_MIN)
    : raw.target_min;
  var targetMaxRaw = Object.prototype.hasOwnProperty.call(raw, 'CGM_TARGET_MAX')
    ? extractClayValue(raw.CGM_TARGET_MAX)
    : raw.target_max;
  var plotMaxRaw = Object.prototype.hasOwnProperty.call(raw, 'CGM_PLOT_MAX')
    ? extractClayValue(raw.CGM_PLOT_MAX)
    : raw.plot_max;

  var plotMin = coerceStrictInt(plotMinRaw);
  var targetMin = coerceStrictInt(targetMinRaw);
  var targetMax = coerceStrictInt(targetMaxRaw);
  var plotMax = coerceStrictInt(plotMaxRaw);

  if (plotMin === null || targetMin === null || targetMax === null || plotMax === null) {
    return null;
  }

  return {
    plot_min: plotMin,
    target_min: targetMin,
    target_max: targetMax,
    plot_max: plotMax
  };
}

function isValidRangePair(minVal, maxVal) {
  return (
    isFiniteNumber(minVal) &&
    isFiniteNumber(maxVal) &&
    minVal >= THRESHOLD_MIN &&
    minVal < maxVal &&
    maxVal <= THRESHOLD_MAX
  );
}

function extractRangePair(raw, minKey, maxKey, fallbackMinKey, fallbackMaxKey) {
  if (!raw || typeof raw !== 'object') {
    return { present: false, valid: false, min: null, max: null };
  }
  var hasMin = Object.prototype.hasOwnProperty.call(raw, minKey) ||
               Object.prototype.hasOwnProperty.call(raw, fallbackMinKey);
  var hasMax = Object.prototype.hasOwnProperty.call(raw, maxKey) ||
               Object.prototype.hasOwnProperty.call(raw, fallbackMaxKey);
  if (!hasMin && !hasMax) {
    return { present: false, valid: false, min: null, max: null };
  }
  var minRaw = Object.prototype.hasOwnProperty.call(raw, minKey)
    ? extractClayValue(raw[minKey])
    : raw[fallbackMinKey];
  var maxRaw = Object.prototype.hasOwnProperty.call(raw, maxKey)
    ? extractClayValue(raw[maxKey])
    : raw[fallbackMaxKey];
  var minVal = coerceStrictInt(minRaw);
  var maxVal = coerceStrictInt(maxRaw);
  return {
    present: true,
    valid: (minVal !== null && maxVal !== null && isValidRangePair(minVal, maxVal)),
    min: minVal,
    max: maxVal
  };
}

function isValidThresholds(t) {
  if (!t || typeof t !== 'object') {
    return false;
  }
  return (
    isValidRangePair(t.plot_min, t.plot_max) &&
    isValidRangePair(t.target_min, t.target_max)
  );
}

function validateAndNormalizeThresholds(raw, fallback) {
  var parsed = extractThresholdCandidates(raw);
  if (parsed && isValidThresholds(parsed)) {
    return parsed;
  }

  if (fallback) {
    var parsedFallback = extractThresholdCandidates(fallback);
    if (parsedFallback && isValidThresholds(parsedFallback)) {
      return parsedFallback;
    }
  }

  return {
    plot_min: DEFAULT_THRESHOLDS.plot_min,
    target_min: DEFAULT_THRESHOLDS.target_min,
    target_max: DEFAULT_THRESHOLDS.target_max,
    plot_max: DEFAULT_THRESHOLDS.plot_max
  };
}

function migrateLegacyPlotMax(storage) {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
    return false;
  }
  if (lsGet(storage, PLOT_MAX_MIGRATED_KEY) === '1') {
    return false;
  }
  var migrated = false;
  var storedMax = lsGet(storage, 'CGM_PLOT_MAX');
  if (storedMax === '300') {
    lsSet(storage, 'CGM_PLOT_MAX', '240');
    migrated = true;
  }
  var clayRaw = lsGet(storage, 'clay-settings');
  if (clayRaw) {
    try {
      var clayObj = JSON.parse(clayRaw);
      if (clayObj && typeof clayObj === 'object' &&
          (clayObj.CGM_PLOT_MAX === '300' || clayObj.CGM_PLOT_MAX === 300)) {
        clayObj.CGM_PLOT_MAX = '240';
        lsSet(storage, 'clay-settings', JSON.stringify(clayObj));
        migrated = true;
      }
    } catch (err) {
      // Ignore malformed clay-settings JSON
    }
  }
  lsSet(storage, PLOT_MAX_MIGRATED_KEY, '1');
  return migrated;
}

function coerceStrictHour(val) {
  var parsed = coerceStrictInt(val);
  if (parsed !== null && parsed >= 0 && parsed <= 23) {
    return parsed;
  }
  return null;
}

function normalizeWeatherUnitPref(raw) {
  var val = extractClayValue(raw);
  if (val === 'auto' || val === 'f' || val === 'c') {
    return val;
  }
  return DEFAULT_WEATHER_UNIT;
}

function loadStoredWeatherUnit(storage) {
  var stored = lsGet(storage, 'WEATHER_UNIT');
  if (stored === 'auto' || stored === 'f' || stored === 'c') {
    return stored;
  }
  return DEFAULT_WEATHER_UNIT;
}

function loadStoredGlucoseUnit(storage) {
  var stored = lsGet(storage, 'CGM_GLUCOSE_UNIT');
  return settingsLogic.normalizeGlucoseUnit(stored);
}

function glucoseUnitToWire(unit) {
  return unit === settingsLogic.GLUCOSE_UNIT_MMOL ? 1 : 0;
}

function isThresholdsCustomized(storage) {
  var flag = lsGet(storage, THRESHOLDS_CUSTOMIZED_KEY);
  if (flag === 'true') {
    return true;
  }
  if (flag === 'false') {
    return false;
  }
  migrateLegacyPlotMax(storage);
  var checks = [
    ['CGM_PLOT_MIN', DEFAULT_THRESHOLDS.plot_min],
    ['CGM_TARGET_MIN', DEFAULT_THRESHOLDS.target_min],
    ['CGM_TARGET_MAX', DEFAULT_THRESHOLDS.target_max],
    ['CGM_PLOT_MAX', DEFAULT_THRESHOLDS.plot_max]
  ];
  for (var i = 0; i < checks.length; i++) {
    var raw = lsGet(storage, checks[i][0]);
    if (raw !== null && raw !== undefined && raw !== '') {
      var parsed = coerceStrictInt(raw);
      if (parsed !== null && parsed !== checks[i][1]) {
        return true;
      }
    }
  }
  return false;
}

function normalizePlotWindowMinutes(rawHoursOrMin, fallbackMin) {
  var fallback = (isFiniteNumber(fallbackMin) && fallbackMin >= MIN_PLOT_WINDOW_MIN &&
                  fallbackMin <= MAX_PLOT_WINDOW_MIN && (fallbackMin % PLOT_WINDOW_STEP_MIN) === 0)
    ? Math.floor(fallbackMin)
    : DEFAULT_PLOT_WINDOW_MIN;

  if (rawHoursOrMin === null || rawHoursOrMin === undefined || rawHoursOrMin === '') {
    return fallback;
  }
  var unwrapped = extractClayValue(rawHoursOrMin);
  var t = typeof unwrapped;
  if (t !== 'number' && t !== 'string' && t !== 'boolean') {
    return fallback;
  }
  var num = Number(unwrapped);
  if (!isFiniteNumber(num)) {
    return fallback;
  }
  // Treat values <= 6 as hours (slider 0.5..6.0 step 0.5), else minutes (30..360)
  var minutes = (num > 0 && num <= 6) ? (num * 60) : num;
  if (minutes < MIN_PLOT_WINDOW_MIN || minutes > MAX_PLOT_WINDOW_MIN) {
    return fallback;
  }
  var snapped = Math.round(minutes / PLOT_WINDOW_STEP_MIN) * PLOT_WINDOW_STEP_MIN;
  if (snapped < MIN_PLOT_WINDOW_MIN) return MIN_PLOT_WINDOW_MIN;
  if (snapped > MAX_PLOT_WINDOW_MIN) return MAX_PLOT_WINDOW_MIN;
  return snapped;
}

function coerceStrictBool(val, fallback) {
  var raw = extractClayValue(val);
  if (typeof raw === 'boolean') {
    return raw;
  }
  if (raw === 1) {
    return true;
  }
  if (raw === 0) {
    return false;
  }
  if (typeof raw === 'string') {
    var lower = raw.replace(/^\s+|\s+$/g, '').toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return Boolean(fallback);
}

function loadStoredPlotDynamicMax(storage) {
  var raw = lsGet(storage, 'CGM_PLOT_DYNAMIC_MAX');
  if (raw === null || raw === undefined || raw === '') {
    return DEFAULT_PLOT_DYNAMIC_MAX;
  }
  return coerceStrictBool(raw, DEFAULT_PLOT_DYNAMIC_MAX);
}

function loadStoredPlotDynamicMin(storage) {
  var raw = lsGet(storage, 'CGM_PLOT_DYNAMIC_MIN');
  if (raw === null || raw === undefined || raw === '') {
    return DEFAULT_PLOT_DYNAMIC_MIN;
  }
  return coerceStrictBool(raw, DEFAULT_PLOT_DYNAMIC_MIN);
}

function loadStoredPlotWindowMin(storage) {
  var rawMin = lsGet(storage, 'CGM_PLOT_WINDOW_MIN');
  if (rawMin !== null && rawMin !== undefined && rawMin !== '') {
    return normalizePlotWindowMinutes(rawMin, DEFAULT_PLOT_WINDOW_MIN);
  }
  var rawHr = lsGet(storage, 'CGM_PLOT_WINDOW_HR');
  if (rawHr !== null && rawHr !== undefined && rawHr !== '') {
    return normalizePlotWindowMinutes(rawHr, DEFAULT_PLOT_WINDOW_MIN);
  }
  return DEFAULT_PLOT_WINDOW_MIN;
}

function validateAndNormalizeThemeConfig(raw, fallback) {
  var base = (fallback && typeof fallback === 'object') ? fallback : DEFAULT_THEME_CONFIG;
  var baseMode = (base.mode === THEME_MODE.DARK || base.mode === THEME_MODE.AUTO) ? base.mode : THEME_MODE.LIGHT;
  var baseStart = coerceStrictHour(base.dark_start);
  var baseEnd = coerceStrictHour(base.dark_end);
  if (baseStart === null) baseStart = DEFAULT_THEME_CONFIG.dark_start;
  if (baseEnd === null) baseEnd = DEFAULT_THEME_CONFIG.dark_end;

  if (!raw || typeof raw !== 'object') {
    return { mode: baseMode, dark_start: baseStart, dark_end: baseEnd };
  }

  var modeRaw = Object.prototype.hasOwnProperty.call(raw, 'THEME_MODE')
    ? extractClayValue(raw.THEME_MODE)
    : raw.mode;
  var startRaw = Object.prototype.hasOwnProperty.call(raw, 'THEME_DARK_START')
    ? extractClayValue(raw.THEME_DARK_START)
    : raw.dark_start;
  var endRaw = Object.prototype.hasOwnProperty.call(raw, 'THEME_DARK_END')
    ? extractClayValue(raw.THEME_DARK_END)
    : raw.dark_end;

  var modeParsed = coerceStrictInt(modeRaw);
  var mode = (modeParsed === THEME_MODE.LIGHT || modeParsed === THEME_MODE.DARK || modeParsed === THEME_MODE.AUTO)
    ? modeParsed
    : baseMode;
  var startParsed = coerceStrictHour(startRaw);
  var endParsed = coerceStrictHour(endRaw);

  return {
    mode: mode,
    dark_start: startParsed !== null ? startParsed : baseStart,
    dark_end: endParsed !== null ? endParsed : baseEnd
  };
}

function loadStoredThemeConfig(storage) {
  return validateAndNormalizeThemeConfig({
    THEME_MODE: lsGet(storage, 'THEME_MODE'),
    THEME_DARK_START: lsGet(storage, 'THEME_DARK_START'),
    THEME_DARK_END: lsGet(storage, 'THEME_DARK_END')
  });
}

function loadStoredThresholds(storage) {
  migrateLegacyPlotMax(storage);
  return validateAndNormalizeThresholds({
    CGM_PLOT_MIN: lsGet(storage, 'CGM_PLOT_MIN'),
    CGM_TARGET_MIN: lsGet(storage, 'CGM_TARGET_MIN'),
    CGM_TARGET_MAX: lsGet(storage, 'CGM_TARGET_MAX'),
    CGM_PLOT_MAX: lsGet(storage, 'CGM_PLOT_MAX')
  });
}

function thresholdsSignature(t) {
  return String(t.plot_min) + ',' + String(t.target_min) + ',' + String(t.target_max) + ',' + String(t.plot_max);
}

function thresholdsToAppMessage(thresholds) {
  return {
    CGM_PLOT_MIN: thresholds.plot_min,
    CGM_TARGET_MIN: thresholds.target_min,
    CGM_TARGET_MAX: thresholds.target_max,
    CGM_PLOT_MAX: thresholds.plot_max
  };
}

function settingsSignature(thresholds, windowMin, themeConfig, dynamicMax, glucoseUnit, dynamicMin) {
  var dyn = (dynamicMax !== undefined) ? Boolean(dynamicMax) : DEFAULT_PLOT_DYNAMIC_MAX;
  var dynMin = (dynamicMin !== undefined) ? Boolean(dynamicMin) : DEFAULT_PLOT_DYNAMIC_MIN;
  var gUnit = settingsLogic.normalizeGlucoseUnit(glucoseUnit);
  return thresholdsSignature(thresholds) + '|' + String(windowMin) + '|' +
    String(themeConfig.mode) + ',' + String(themeConfig.dark_start) + ',' + String(themeConfig.dark_end) +
    '|' + (dyn ? '1' : '0') + '|' + String(glucoseUnitToWire(gUnit)) + '|' + (dynMin ? '1' : '0');
}

function settingsToAppMessage(thresholds, windowMin, themeConfig, dynamicMax, glucoseUnit, dynamicMin) {
  var dyn = (dynamicMax !== undefined) ? Boolean(dynamicMax) : DEFAULT_PLOT_DYNAMIC_MAX;
  var dynMin = (dynamicMin !== undefined) ? Boolean(dynamicMin) : DEFAULT_PLOT_DYNAMIC_MIN;
  var gUnit = settingsLogic.normalizeGlucoseUnit(glucoseUnit);
  var msg = thresholdsToAppMessage(thresholds);
  msg.CGM_PLOT_WINDOW_MIN = windowMin;
  msg.CGM_PLOT_DYNAMIC_MAX = dyn ? 1 : 0;
  msg.CGM_PLOT_DYNAMIC_MIN = dynMin ? 1 : 0;
  msg.CGM_GLUCOSE_UNIT = glucoseUnitToWire(gUnit);
  msg.THEME_MODE = themeConfig.mode;
  msg.THEME_DARK_START = themeConfig.dark_start;
  msg.THEME_DARK_END = themeConfig.dark_end;
  return msg;
}

function classifyDeltaReadings(readings, watchLastTs, maxCountOptional) {
  if (!Array.isArray(readings) || readings.length === 0) {
    return 'upgrade_full';
  }
  if (!isFiniteNumber(watchLastTs) || watchLastTs <= 0) {
    return 'upgrade_full';
  }
  var newestTs = readings[0].ts;
  if (newestTs <= watchLastTs) {
    return 'unchanged';
  }
  var oneNew = (readings.length < 2 || readings[1].ts <= watchLastTs);
  var stepSec = newestTs - watchLastTs;
  if (oneNew && stepSec >= DEXCOM_DELTA_MIN_STEP_SEC && stepSec <= DEXCOM_DELTA_MAX_STEP_SEC) {
    return 'delta';
  }
  if (stepSec <= DEXCOM_DELTA_MAX_AGE_SEC) {
    var oldestTs = readings[readings.length - 1].ts;
    var coversGap = (oldestTs <= watchLastTs + HISTORY_TOLERANCE_SEC) ||
                    (isFiniteNumber(maxCountOptional) && readings.length < maxCountOptional);
    if (coversGap) {
      return 'multi_delta';
    }
  }
  return 'upgrade_full';
}

function isDeltaFetchEligible(force, watchLastTs, nowSec) {
  if (force) {
    return false;
  }
  if (!isFiniteNumber(watchLastTs) || watchLastTs <= 0) {
    return false;
  }
  var age = nowSec - watchLastTs;
  return age >= -60 && age <= DEXCOM_DELTA_MAX_AGE_SEC;
}

function isWeatherDue(storage, nowMsOptional, piggybackLeadMsOptional) {
  var nowMs = isFiniteNumber(nowMsOptional) ? nowMsOptional : Date.now();
  var leadMs = (isFiniteNumber(piggybackLeadMsOptional) && piggybackLeadMsOptional > 0)
    ? piggybackLeadMsOptional : 0;
  var hour = new Date(nowMs).getHours();
  var freshMs = (hour >= 0 && hour < 6)
    ? READY_WEATHER_OVERNIGHT_FRESH_MS
    : READY_WEATHER_FRESH_MS;
  var effectiveFreshMs = Math.max(0, freshMs - leadMs);

  var lastFetchMs = parseInt(lsGet(storage, 'LAST_WEATHER_FETCH_MS') || '0', 10);
  var lastFailMs = parseInt(lsGet(storage, 'LAST_WEATHER_FAIL_MS') || '0', 10);
  var storedBackoffMs = parseInt(lsGet(storage, 'LAST_WEATHER_FAIL_BACKOFF_MS') || '0', 10);
  var failCooldownMs = (isFinite(storedBackoffMs) && storedBackoffMs >= READY_FAIL_COOLDOWN_MS)
    ? Math.min(storedBackoffMs, WEATHER_MAX_FAIL_BACKOFF_MS)
    : READY_FAIL_COOLDOWN_MS;
  if (hour >= 0 && hour < 6 && failCooldownMs >= WEATHER_MAX_FAIL_BACKOFF_MS) {
    failCooldownMs = READY_WEATHER_OVERNIGHT_FRESH_MS;
  }

  if (isFinite(lastFailMs) && lastFailMs > 0 &&
      (nowMs - lastFailMs) >= 0 && (nowMs - lastFailMs) < failCooldownMs) {
    return false;
  }
  if (isFinite(lastFetchMs) && lastFetchMs > 0 &&
      (nowMs - lastFetchMs) >= 0 && (nowMs - lastFetchMs) < effectiveFreshMs) {
    return false;
  }
  return true;
}

function mergeDicts(target, src) {
  if (!src || typeof src !== 'object') {
    return target;
  }
  var keys = Object.keys(src);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
      continue;
    }
    target[k] = src[k];
  }
  return target;
}

function hasAnyKey(obj, keys) {
  if (!obj || typeof obj !== 'object') {
    return false;
  }
  for (var i = 0; i < keys.length; i++) {
    if (Object.prototype.hasOwnProperty.call(obj, keys[i])) {
      return true;
    }
  }
  return false;
}

function stripKeys(obj, keys) {
  for (var i = 0; i < keys.length; i++) {
    if (Object.prototype.hasOwnProperty.call(obj, keys[i])) {
      delete obj[keys[i]];
    }
  }
}

function isDeltaHistoryArray(arr) {
  return Array.isArray(arr) && arr.length >= 4 &&
    ((arr[0] | (arr[1] << 8)) === DELTA_HISTORY_MAGIC);
}

function canCoalesceAppMessage(tailDict, incomingDict) {
  if (!tailDict || !incomingDict) {
    return false;
  }
  // Never merge an incremental delta (no DEXCOM_HISTORY, or 0xFFFE delta packet) onto any queued Dexcom reading:
  // the watch must apply the earlier reading/history first and then the delta sequentially.
  var tailHasDexcomReading = Object.prototype.hasOwnProperty.call(tailDict, 'DEXCOM_VALUE') ||
                             Object.prototype.hasOwnProperty.call(tailDict, 'DEXCOM_HISTORY');
  var incomingHasVal = Object.prototype.hasOwnProperty.call(incomingDict, 'DEXCOM_VALUE');
  var incomingHasHistory = Object.prototype.hasOwnProperty.call(incomingDict, 'DEXCOM_HISTORY');
  var incomingIsDelta = (incomingHasVal && !incomingHasHistory) ||
                        (incomingHasHistory && isDeltaHistoryArray(incomingDict.DEXCOM_HISTORY));
  if (tailHasDexcomReading && incomingIsDelta) {
    return false;
  }
  return true;
}

function dictDomainsOwned(d) {
  var dex = hasAnyKey(d, DEXCOM_DATA_KEYS);
  var wx = hasAnyKey(d, WEATHER_DATA_KEYS);
  var set = hasAnyKey(d, SETTINGS_DATA_KEYS);
  var other = false;
  var keys = Object.keys(d);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (DEXCOM_DATA_KEYS.indexOf(k) === -1 &&
        WEATHER_DATA_KEYS.indexOf(k) === -1 &&
        SETTINGS_DATA_KEYS.indexOf(k) === -1) {
      other = true;
      break;
    }
  }
  return { dex: dex, wx: wx, set: set, other: other };
}

function mergeCallbackMeta(baseMeta, extraMeta) {
  if (!extraMeta || typeof extraMeta !== 'object') {
    return baseMeta;
  }
  return {
    dexcomStripped: Boolean((baseMeta && baseMeta.dexcomStripped) || extraMeta.dexcomStripped),
    weatherStripped: Boolean((baseMeta && baseMeta.weatherStripped) || extraMeta.weatherStripped),
    settingsStripped: Boolean((baseMeta && baseMeta.settingsStripped) || extraMeta.settingsStripped)
  };
}

// Domain-aware dictionary merge: prevents stale DEXCOM_HISTORY or WEATHER_* fields
// from surviving as "Franken-packets" when superseded by a newer status or reading.
function mergeAppMessageDicts(target, src) {
  if (!src || typeof src !== 'object') {
    return target;
  }
  if (hasAnyKey(src, DEXCOM_DATA_KEYS)) {
    stripKeys(target, DEXCOM_DATA_KEYS);
  }
  if (hasAnyKey(src, WEATHER_DATA_KEYS)) {
    stripKeys(target, WEATHER_DATA_KEYS);
  }
  return mergeDicts(target, src);
}

function createAppMessageQueue(sendFn, options) {
  var opts = options || {};
  var maxRetries = isFiniteNumber(opts.maxRetries) ? Math.max(0, Math.floor(opts.maxRetries)) : 1;
  var retryDelayMs = isFiniteNumber(opts.retryDelayMs) ? Math.max(0, Math.floor(opts.retryDelayMs)) : 0;
  var queue = [];
  var inFlight = false;

  function pump() {
    if (inFlight || queue.length === 0) {
      return;
    }
    var item = queue[0];
    inFlight = true;
    var settled = false;

    function complete(ok, err) {
      if (settled) {
        return;
      }
      settled = true;
      inFlight = false;
      queue.shift();
      try {
        if (ok && typeof item.onSuccess === 'function') {
          item.onSuccess();
        } else if (!ok && typeof item.onFailure === 'function') {
          item.onFailure(err);
        }
      } finally {
        pump();
      }
    }

    try {
      sendFn(
        item.dict,
        function () {
          complete(true);
        },
        function (err) {
          if (settled) {
            return;
          }
          settled = true;
          if (item.retries < maxRetries) {
            item.retries += 1;
            if (retryDelayMs > 0) {
              setTimeout(function () {
                inFlight = false;
                pump();
              }, retryDelayMs);
            } else {
              inFlight = false;
              pump();
            }
          } else {
            inFlight = false;
            queue.shift();
            try {
              if (typeof item.onFailure === 'function') {
                item.onFailure(err);
              }
            } finally {
              pump();
            }
          }
        }
      );
    } catch (err) {
      complete(false, err);
    }
  }

  function enqueue(dict, onSuccess, onFailure) {
    if (!dict || typeof dict !== 'object' || Object.keys(dict).length === 0) {
      return;
    }
    if (inFlight && queue.length >= 2) {
      var tail = queue[queue.length - 1];
      if (canCoalesceAppMessage(tail.dict, dict)) {
        var tailOwned = dictDomainsOwned(tail.dict);
        var incDex = hasAnyKey(dict, DEXCOM_DATA_KEYS);
        var incWx = hasAnyKey(dict, WEATHER_DATA_KEYS);
        var incSet = hasAnyKey(dict, SETTINGS_DATA_KEYS);
        var tailSurvives =
          (tailOwned.dex && !incDex) ||
          (tailOwned.wx && !incWx) ||
          (tailOwned.set && !incSet) ||
          tailOwned.other;
        var strippedMeta = {
          dexcomStripped: Boolean(tailOwned.dex && incDex),
          weatherStripped: Boolean(tailOwned.wx && incWx),
          settingsStripped: Boolean(tailOwned.set && incSet)
        };

        mergeAppMessageDicts(tail.dict, dict);
        var prevOk = tail.onSuccess;
        var prevFail = tail.onFailure;

        if (!tailSurvives) {
          tail.onSuccess = onSuccess || null;
          tail.onFailure = onFailure || null;
        } else {
          var wrappedPrevOk = prevOk
            ? function (laterMeta) { prevOk(mergeCallbackMeta(strippedMeta, laterMeta)); }
            : null;
          var wrappedPrevFail = prevFail
            ? function (e) {
                var mergedErr = e;
                if (strippedMeta.dexcomStripped || strippedMeta.weatherStripped || strippedMeta.settingsStripped) {
                  mergedErr = (e && typeof e === 'object') ? mergeDicts({}, e) : { err: e };
                  if (strippedMeta.dexcomStripped) mergedErr.dexcomStripped = true;
                  if (strippedMeta.weatherStripped) mergedErr.weatherStripped = true;
                  if (strippedMeta.settingsStripped) mergedErr.settingsStripped = true;
                }
                prevFail(mergedErr);
              }
            : null;

          if (onSuccess) {
            tail.onSuccess = wrappedPrevOk
              ? function (laterMeta) {
                  try { wrappedPrevOk(laterMeta); } finally { onSuccess(laterMeta); }
                }
              : onSuccess;
          } else {
            tail.onSuccess = wrappedPrevOk;
          }

          if (onFailure) {
            tail.onFailure = wrappedPrevFail
              ? function (e) {
                  try { wrappedPrevFail(e); } finally { onFailure(e); }
                }
              : onFailure;
          } else {
            tail.onFailure = wrappedPrevFail;
          }
        }
        return;
      }
    }
    queue.push({
      dict: mergeDicts({}, dict),
      retries: 0,
      onSuccess: onSuccess,
      onFailure: onFailure
    });
    pump();
  }

  return {
    enqueue: enqueue,
    size: function () {
      return queue.length;
    },
    isBusy: function () {
      return inFlight;
    }
  };
}

function processClaySettings(rawSettings, storage) {
  var dict = (rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings)) ? rawSettings : {};
  var prevUnit = loadStoredWeatherUnit(storage);

  var unit = prevUnit;
  if (Object.prototype.hasOwnProperty.call(dict, 'WEATHER_UNIT')) {
    var unitVal = extractClayValue(dict.WEATHER_UNIT);
    if (unitVal === 'auto' || unitVal === 'f' || unitVal === 'c') {
      unit = unitVal;
      lsSet(storage, 'WEATHER_UNIT', unit);
    }
  }
  var weatherUnitChanged = (unit !== prevUnit);
  if (weatherUnitChanged) {
    lsRemove(storage, 'LAST_WEATHER_FETCH_MS');
    lsRemove(storage, 'LAST_WEATHER_FAIL_MS');
    lsRemove(storage, 'LAST_WEATHER_FAIL_BACKOFF_MS');
    lsRemove(storage, 'WEATHER_PERMISSION_DENIED_UNTIL_MS');
  }

  var prevGlucoseUnit = loadStoredGlucoseUnit(storage);
  var nextGlucoseUnit = prevGlucoseUnit;
  var hasGlucoseUnitKey = Object.prototype.hasOwnProperty.call(dict, 'CGM_GLUCOSE_UNIT');
  var hasValidGlucoseUnit = false;
  if (hasGlucoseUnitKey) {
    var gUnitVal = extractClayValue(dict.CGM_GLUCOSE_UNIT);
    if (gUnitVal === settingsLogic.GLUCOSE_UNIT_MGDL || gUnitVal === settingsLogic.GLUCOSE_UNIT_MMOL) {
      nextGlucoseUnit = gUnitVal;
      hasValidGlucoseUnit = true;
    }
  }
  var glucoseUnitChanged = (hasValidGlucoseUnit && nextGlucoseUnit !== prevGlucoseUnit);

  var prevThresholdsCustomized = isThresholdsCustomized(storage);
  var previousThresholds = loadStoredThresholds(storage);
  var targetPair = extractRangePair(dict, 'CGM_TARGET_MIN', 'CGM_TARGET_MAX', 'target_min', 'target_max');
  var plotPair = extractRangePair(dict, 'CGM_PLOT_MIN', 'CGM_PLOT_MAX', 'plot_min', 'plot_max');
  var validatedThresholds = {
    plot_min: previousThresholds.plot_min,
    target_min: previousThresholds.target_min,
    target_max: previousThresholds.target_max,
    plot_max: previousThresholds.plot_max
  };
  var hadThresholdEdit = false;
  if (targetPair.present && targetPair.valid) {
    validatedThresholds.target_min = targetPair.min;
    validatedThresholds.target_max = targetPair.max;
    hadThresholdEdit = true;
  }
  if (plotPair.present && plotPair.valid) {
    validatedThresholds.plot_min = plotPair.min;
    validatedThresholds.plot_max = plotPair.max;
    hadThresholdEdit = true;
  }
  var nextThresholdsCustomized = prevThresholdsCustomized;
  if (hadThresholdEdit) {
    nextThresholdsCustomized = true;
  } else if (glucoseUnitChanged && !prevThresholdsCustomized) {
    var presetThresholds = (nextGlucoseUnit === settingsLogic.GLUCOSE_UNIT_MMOL)
      ? DEFAULT_MMOL_THRESHOLDS
      : DEFAULT_THRESHOLDS;
    validatedThresholds = {
      plot_min: presetThresholds.plot_min,
      target_min: presetThresholds.target_min,
      target_max: presetThresholds.target_max,
      plot_max: presetThresholds.plot_max
    };
    nextThresholdsCustomized = false;
  }
  var thresholdsValid = (targetPair.present || plotPair.present) &&
    (!targetPair.present || targetPair.valid) &&
    (!plotPair.present || plotPair.valid);

  var prevWindowMin = loadStoredPlotWindowMin(storage);
  var nextWindowMin = prevWindowMin;
  if (Object.prototype.hasOwnProperty.call(dict, 'CGM_PLOT_WINDOW_HR')) {
    nextWindowMin = normalizePlotWindowMinutes(dict.CGM_PLOT_WINDOW_HR, prevWindowMin);
  } else if (Object.prototype.hasOwnProperty.call(dict, 'CGM_PLOT_WINDOW_MIN')) {
    nextWindowMin = normalizePlotWindowMinutes(dict.CGM_PLOT_WINDOW_MIN, prevWindowMin);
  }
  var windowChanged = (nextWindowMin !== prevWindowMin);

  var prevDynamicMax = loadStoredPlotDynamicMax(storage);
  var nextDynamicMax = prevDynamicMax;
  if (Object.prototype.hasOwnProperty.call(dict, 'CGM_PLOT_DYNAMIC_MAX')) {
    nextDynamicMax = coerceStrictBool(dict.CGM_PLOT_DYNAMIC_MAX, prevDynamicMax);
  }

  var prevDynamicMin = loadStoredPlotDynamicMin(storage);
  var nextDynamicMin = prevDynamicMin;
  if (Object.prototype.hasOwnProperty.call(dict, 'CGM_PLOT_DYNAMIC_MIN')) {
    nextDynamicMin = coerceStrictBool(dict.CGM_PLOT_DYNAMIC_MIN, prevDynamicMin);
  }

  var prevThemeConfig = loadStoredThemeConfig(storage);
  var nextThemeConfig = validateAndNormalizeThemeConfig(dict, prevThemeConfig);

  lsSet(storage, 'WEATHER_UNIT', unit);
  if (!hasGlucoseUnitKey || hasValidGlucoseUnit) {
    lsSet(storage, 'CGM_GLUCOSE_UNIT', nextGlucoseUnit);
  }
  if (hadThresholdEdit) {
    lsSet(storage, THRESHOLDS_CUSTOMIZED_KEY, 'true');
  } else if (glucoseUnitChanged && !prevThresholdsCustomized) {
    lsSet(storage, THRESHOLDS_CUSTOMIZED_KEY, 'false');
  }
  lsSet(storage, 'CGM_PLOT_MIN', String(validatedThresholds.plot_min));
  lsSet(storage, 'CGM_TARGET_MIN', String(validatedThresholds.target_min));
  lsSet(storage, 'CGM_TARGET_MAX', String(validatedThresholds.target_max));
  lsSet(storage, 'CGM_PLOT_MAX', String(validatedThresholds.plot_max));
  lsSet(storage, 'CGM_PLOT_WINDOW_MIN', String(nextWindowMin));
  lsSet(storage, 'CGM_PLOT_WINDOW_HR', String(nextWindowMin / 60));
  lsSet(storage, 'CGM_PLOT_DYNAMIC_MAX', nextDynamicMax ? '1' : '0');
  lsSet(storage, 'CGM_PLOT_DYNAMIC_MIN', nextDynamicMin ? '1' : '0');
  lsSet(storage, 'THEME_MODE', String(nextThemeConfig.mode));
  lsSet(storage, 'THEME_DARK_START', String(nextThemeConfig.dark_start));
  lsSet(storage, 'THEME_DARK_END', String(nextThemeConfig.dark_end));
  lsSet(storage, PLOT_MAX_MIGRATED_KEY, '1');

  return {
    weatherUnit: unit,
    weatherUnitChanged: weatherUnitChanged,
    glucoseUnit: nextGlucoseUnit,
    glucoseUnitChanged: glucoseUnitChanged,
    thresholds: validatedThresholds,
    thresholdsValid: thresholdsValid,
    thresholdsCustomized: nextThresholdsCustomized,
    plotWindowMin: nextWindowMin,
    plotWindowChanged: windowChanged,
    plotDynamicMax: nextDynamicMax,
    plotDynamicMin: nextDynamicMin,
    themeConfig: nextThemeConfig,
    appMessage: settingsToAppMessage(validatedThresholds, nextWindowMin, nextThemeConfig, nextDynamicMax, nextGlucoseUnit, nextDynamicMin)
  };
}

function dispatchDataRequest(mask, handlers) {
  var numericMask = Number(mask);
  if (!isFinite(numericMask) || numericMask <= 0) {
    return;
  }
  var doDexcom = (numericMask & 1) !== 0;
  var doWeather = (numericMask & 2) !== 0;
  if (handlers && typeof handlers.fetchCombined === 'function') {
    handlers.fetchCombined(doDexcom, doWeather);
    return;
  }
  if (doDexcom && handlers && typeof handlers.fetchDexcom === 'function') {
    handlers.fetchDexcom();
  }
  if (doWeather && handlers && typeof handlers.fetchWeather === 'function') {
    handlers.fetchWeather();
  }
}

function dexcomStatusToName(code) {
  if (code === DEXCOM_STATUS.OK) return 'ok';
  if (code === DEXCOM_STATUS.AUTH_ERR) return 'auth_err';
  if (code === DEXCOM_STATUS.NONE) return 'none';
  if (code === DEXCOM_STATUS.SETUP) return 'setup';
  if (code === DEXCOM_STATUS.NO_PLUGIN) return 'plugin_unavailable';
  if (code === DEXCOM_STATUS.SYNC) return 'sync';
  return 'net_err';
}

function loadStoredDexcomStatus(storage) {
  var raw = lsGet(storage, 'LAST_DEXCOM_STATUS');
  if (raw === null || raw === undefined || raw === '') {
    return null;
  }
  var parsed = coerceStrictInt(raw);
  if (parsed !== null && parsed >= DEXCOM_STATUS.OK && parsed <= DEXCOM_STATUS.NO_PLUGIN) {
    return parsed;
  }
  return null;
}

if (typeof Pebble !== 'undefined') {
  var messageQueue = createAppMessageQueue(
    function (dict, onSuccess, onFailure) {
      Pebble.sendAppMessage(dict, onSuccess, onFailure);
    },
    { maxRetries: 1, retryDelayMs: 100 }
  );

  var discoveryService = new PluginDiscoveryService({ pebble: Pebble });
  var weatherAdapter = new WeatherPluginAdapter({
    pebble: Pebble,
    storage: localStorage
  });

  var weatherInFlight = false;
  var weatherInFlightCb = null;
  var weatherReqGen = 0;
  var readyTimer = null;
  var failCooldownTimer = null;
  var failCooldownEnumGen = 0;
  var activeBatches = [];
  var glucoseRecoveryState = null;
  var weatherRecoveryState = null;
  var preemptedGlucoseWaiters = [];
  var preemptedWeatherWaiters = [];

  var clearFailCooldownTimer = function () {
    failCooldownEnumGen += 1;
    if (failCooldownTimer !== null) {
      clearTimeout(failCooldownTimer);
      failCooldownTimer = null;
    }
  };

  var hasFullDexcomHistory = function (payload) {
    return Boolean(
      payload &&
      Array.isArray(payload.DEXCOM_HISTORY) &&
      payload.DEXCOM_HISTORY.length >= 4 &&
      !isDeltaHistoryArray(payload.DEXCOM_HISTORY)
    );
  };

  var notifyPreemptedGlucoseWaiters = function () {
    if (preemptedGlucoseWaiters.length === 0) {
      return;
    }
    var waiters = preemptedGlucoseWaiters.slice();
    preemptedGlucoseWaiters.length = 0;
    var postSum = glucoseAdapter.getStatusSummary();
    var postStatus = postSum.statusReason || dexcomStatusToName(postSum.statusCode);
    var postTs = postSum.lastTs || 0;
    for (var i = 0; i < waiters.length; i++) {
      waiters[i].resolve(postStatus, postTs);
    }
  };

  var notifyPreemptedWeatherWaiters = function () {
    if (preemptedWeatherWaiters.length === 0) {
      return;
    }
    var waiters = preemptedWeatherWaiters.slice();
    preemptedWeatherWaiters.length = 0;
    var postWSum = weatherAdapter.getStatusSummary();
    var postWStatus = (postWSum && postWSum.status && postWSum.status !== 'sync')
      ? postWSum.status
      : null;
    for (var i = 0; i < waiters.length; i++) {
      waiters[i].resolve(postWStatus);
    }
  };

  var recordGlucoseOutcome = function (payload, committedToWatch) {
    if (!payload || typeof payload !== 'object') {
      return;
    }
    if (isFiniteNumber(payload.DEXCOM_STATUS)) {
      var gSum = (typeof glucoseAdapter !== 'undefined' && glucoseAdapter && typeof glucoseAdapter.getStatusSummary === 'function')
        ? glucoseAdapter.getStatusSummary()
        : null;
      var reason = (gSum && typeof gSum.statusReason === 'string' && gSum.statusReason !== 'sync')
        ? gSum.statusReason
        : dexcomStatusToName(payload.DEXCOM_STATUS);
      if (Object.prototype.hasOwnProperty.call(ALLOWED_GLUCOSE_REASONS, reason)) {
        lsSet(localStorage, 'LAST_DEXCOM_STATUS_REASON', reason);
      }
      if (committedToWatch) {
        lsSet(localStorage, 'LAST_DEXCOM_STATUS', String(payload.DEXCOM_STATUS));
      }
    }
    if (!committedToWatch) {
      if (payload.DEXCOM_STATUS === DEXCOM_STATUS.NET_ERR) {
        lsSet(localStorage, 'LAST_DEXCOM_FAIL_MS', String(Date.now()));
      } else if (payload.DEXCOM_STATUS === DEXCOM_STATUS.SETUP ||
                 payload.DEXCOM_STATUS === DEXCOM_STATUS.AUTH_ERR ||
                 payload.DEXCOM_STATUS === DEXCOM_STATUS.NONE ||
                 payload.DEXCOM_STATUS === DEXCOM_STATUS.NO_PLUGIN) {
        lsRemove(localStorage, 'LAST_DEXCOM_FAIL_MS');
      }
      return;
    }
    if (payload.DEXCOM_STATUS === DEXCOM_STATUS.OK && isFiniteNumber(payload.DEXCOM_TIMESTAMP) &&
        payload.DEXCOM_TIMESTAMP > 0) {
      lsSet(localStorage, 'LAST_DEXCOM_TS', String(payload.DEXCOM_TIMESTAMP));
      lsRemove(localStorage, 'LAST_DEXCOM_FAIL_MS');
    } else if (payload.DEXCOM_STATUS === DEXCOM_STATUS.NET_ERR) {
      lsSet(localStorage, 'LAST_DEXCOM_FAIL_MS', String(Date.now()));
    } else if (payload.DEXCOM_STATUS === DEXCOM_STATUS.SETUP ||
               payload.DEXCOM_STATUS === DEXCOM_STATUS.AUTH_ERR ||
               payload.DEXCOM_STATUS === DEXCOM_STATUS.NONE ||
               payload.DEXCOM_STATUS === DEXCOM_STATUS.NO_PLUGIN) {
      lsRemove(localStorage, 'LAST_DEXCOM_TS');
      lsRemove(localStorage, 'LAST_DEXCOM_FAIL_MS');
    }
  };

  var cancelAllPendingBatches = function () {
    while (activeBatches.length > 0) {
      var entry = activeBatches.pop();
      entry.cancel();
    }
  };

  var stripSettingsFromPendingBatches = function () {
    for (var i = 0; i < activeBatches.length; i++) {
      activeBatches[i].stripSettings();
    }
  };

  var stripDexcomFromPendingBatches = function () {
    for (var i = 0; i < activeBatches.length; i++) {
      activeBatches[i].stripDexcom();
    }
  };

  var cancelOverlappingBatches = function (cancelDexcom, cancelWeather) {
    var remaining = [];
    for (var i = 0; i < activeBatches.length; i++) {
      var entry = activeBatches[i];
      var overlaps = (cancelDexcom && entry.doDexcom) || (cancelWeather && entry.doWeather);
      var hasProtectedDomain = (!cancelDexcom && entry.hasUnsentDexcom()) ||
                               (!cancelWeather && entry.doWeather);
      if (overlaps && !hasProtectedDomain) {
        entry.cancel();
      } else {
        entry.stripSettings();
        if (cancelDexcom) {
          entry.stripDexcom();
        }
        remaining.push(entry);
      }
    }
    activeBatches = remaining;
  };

  var buildPendingSettingsSync = function (includeCustomOnFullSync) {
    var thresholds = loadStoredThresholds(localStorage);
    var windowMin = loadStoredPlotWindowMin(localStorage);
    var themeConfig = loadStoredThemeConfig(localStorage);
    var dynamicMax = loadStoredPlotDynamicMax(localStorage);
    var dynamicMin = loadStoredPlotDynamicMin(localStorage);
    var glucoseUnit = loadStoredGlucoseUnit(localStorage);
    var sig = settingsSignature(thresholds, windowMin, themeConfig, dynamicMax, glucoseUnit, dynamicMin);
    var defaultSig = settingsSignature(DEFAULT_THRESHOLDS, DEFAULT_PLOT_WINDOW_MIN, DEFAULT_THEME_CONFIG, DEFAULT_PLOT_DYNAMIC_MAX, DEFAULT_GLUCOSE_UNIT, DEFAULT_PLOT_DYNAMIC_MIN);
    var syncedSig = lsGet(localStorage, SETTINGS_SYNC_KEY);
    var syncedParts = (typeof syncedSig === 'string' && syncedSig.length > 0) ? syncedSig.split('|') : null;
    var syncedWindowStr = (syncedParts && syncedParts.length >= 2 && syncedParts[1]) ? syncedParts[1] : null;
    var windowUnsynced = syncedWindowStr !== null
      ? (syncedWindowStr !== String(windowMin))
      : (windowMin !== DEFAULT_PLOT_WINDOW_MIN);
    var unsynced = syncedSig !== sig;
    var needsResync = unsynced || (includeCustomOnFullSync && sig !== defaultSig);
    if (!needsResync) {
      return {
        extra: null,
        onAck: null,
        onAckKeepWindow: null,
        windowUnsynced: false,
        windowMin: windowMin
      };
    }
    var heldWindowMin = syncedWindowStr !== null
      ? normalizePlotWindowMinutes(syncedWindowStr, DEFAULT_PLOT_WINDOW_MIN)
      : DEFAULT_PLOT_WINDOW_MIN;
    var heldSig = settingsSignature(thresholds, heldWindowMin, themeConfig, dynamicMax, glucoseUnit, dynamicMin);
    return {
      extra: settingsToAppMessage(thresholds, windowMin, themeConfig, dynamicMax, glucoseUnit, dynamicMin),
      onAck: function (meta) {
        if (meta && meta.settingsStripped) {
          return;
        }
        if (windowUnsynced && meta && meta.dexcomHistorySynced === false) {
          lsSet(localStorage, SETTINGS_SYNC_KEY, heldSig);
          return;
        }
        lsSet(localStorage, SETTINGS_SYNC_KEY, sig);
      },
      onAckKeepWindow: function (meta) {
        if (meta && meta.settingsStripped) {
          return;
        }
        lsSet(localStorage, SETTINGS_SYNC_KEY, heldSig);
      },
      windowUnsynced: windowUnsynced,
      windowMin: windowMin
    };
  };

  var recordWeatherOutcome = function (payload, committedToWatch) {
    if (!payload || typeof payload !== 'object') {
      return;
    }
    var wSum = weatherAdapter.getStatusSummary();
    if (wSum && typeof wSum.status === 'string' &&
        Object.prototype.hasOwnProperty.call(ALLOWED_WEATHER_STATUSES, wSum.status)) {
      lsSet(localStorage, 'LAST_WEATHER_STATUS', wSum.status);
    }
    if (committedToWatch && isFiniteNumber(payload.WEATHER_STATUS)) {
      lsSet(localStorage, 'LAST_WATCH_WEATHER_STATUS', String(payload.WEATHER_STATUS));
    }
    if (!committedToWatch && payload.WEATHER_STATUS === WEATHER_STATUS.NET_ERR) {
      var prevBackoff = parseInt(lsGet(localStorage, 'LAST_WEATHER_FAIL_BACKOFF_MS') || '0', 10);
      var nextBackoff = (isFinite(prevBackoff) && prevBackoff >= READY_FAIL_COOLDOWN_MS)
        ? Math.min(prevBackoff * 2, WEATHER_MAX_FAIL_BACKOFF_MS)
        : READY_FAIL_COOLDOWN_MS;
      lsSet(localStorage, 'LAST_WEATHER_FAIL_BACKOFF_MS', String(nextBackoff));
      lsSet(localStorage, 'LAST_WEATHER_FAIL_MS', String(Date.now()));
    } else if (committedToWatch && payload.WEATHER_STATUS === WEATHER_STATUS.OK) {
      lsSet(localStorage, 'LAST_WEATHER_FETCH_MS', String(Date.now()));
      lsRemove(localStorage, 'LAST_WEATHER_FAIL_MS');
      lsRemove(localStorage, 'LAST_WEATHER_FAIL_BACKOFF_MS');
    }
  };

  var fetchWeather = function (force, onResult) {
    if (weatherInFlight && !force) {
      if (typeof onResult === 'function') onResult(null);
      return;
    }
    var prevCb = weatherInFlightCb;
    weatherInFlightCb = null;
    if (typeof prevCb === 'function') {
      prevCb(null);
    }
    weatherReqGen += 1;
    var gen = weatherReqGen;
    weatherInFlight = true;
    weatherInFlightCb = (typeof onResult === 'function') ? onResult : null;

    var unitPref = loadStoredWeatherUnit(localStorage);
    weatherAdapter.fetchWeatherOneShot(unitPref, function (payload) {
      if (gen !== weatherReqGen) {
        return;
      }
      weatherInFlight = false;
      var cb = weatherInFlightCb;
      weatherInFlightCb = null;
      if (payload) {
        recordWeatherOutcome(payload, false);
      }
      if (typeof cb === 'function') {
        cb(payload);
      } else if (payload) {
        messageQueue.enqueue(payload, function (meta) {
          if (!(meta && meta.weatherStripped)) {
            recordWeatherOutcome(payload, true);
          }
        });
      }
      if (payload) {
        notifyPreemptedWeatherWaiters();
      }
    });
  };

  var glucoseAdapter = new GlucosePluginAdapter({
    pebble: Pebble,
    storage: localStorage,
    getPlotWindowMin: function () {
      return loadStoredPlotWindowMin(localStorage);
    },
    onUnsolicitedPayload: function (dexPayload, meta) {
      if (!dexPayload) {
        return;
      }
      var nowMs = Date.now();
      var nowSec = Math.floor(nowMs / 1000);
      var metaPrevTs = (meta && isFiniteNumber(meta.prevAckedTs) && meta.prevAckedTs > 0) ? meta.prevAckedTs : 0;
      var prevTs = metaPrevTs > 0 ? metaPrevTs : loadValidatedDexcomTs(localStorage, nowMs);
      var prevStatus = (meta && isFiniteNumber(meta.prevSentStatus)) ? meta.prevSentStatus : loadStoredDexcomStatus(localStorage);
      if (prevStatus === null && prevTs > 0) {
        prevStatus = DEXCOM_STATUS.OK;
      }
      var isCatchUp = (dexPayload.DEXCOM_STATUS === DEXCOM_STATUS.OK) &&
                      (prevTs === 0 || (nowSec - prevTs) >= READY_DEXCOM_FRESH_SEC ||
                       (prevStatus !== null && prevStatus !== DEXCOM_STATUS.OK));

      recordGlucoseOutcome(dexPayload, false);

      var settingsSync = buildPendingSettingsSync(false);
      var effectiveDexPayload = dexPayload;
      var includeSettings = Boolean(settingsSync.extra);

      if (settingsSync.windowUnsynced &&
          dexPayload.DEXCOM_STATUS === DEXCOM_STATUS.OK &&
          !hasFullDexcomHistory(dexPayload)) {
        var winPayload = glucoseAdapter.buildPayloadForWindow(settingsSync.windowMin);
        if (winPayload) {
          effectiveDexPayload = winPayload;
        } else {
          includeSettings = false;
        }
      }

      var extraDict = includeSettings ? mergeDicts({}, settingsSync.extra) : {};
      mergeAppMessageDicts(extraDict, effectiveDexPayload);

      var onPushAck = function (meta) {
        if (!(meta && meta.dexcomStripped)) {
          recordGlucoseOutcome(effectiveDexPayload, true);
        }
        if (includeSettings) {
          if (settingsSync.windowUnsynced &&
              effectiveDexPayload.DEXCOM_STATUS === DEXCOM_STATUS.NET_ERR &&
              typeof settingsSync.onAckKeepWindow === 'function') {
            settingsSync.onAckKeepWindow(meta);
          } else if (typeof settingsSync.onAck === 'function') {
            settingsSync.onAck(meta);
          }
        }
      };
      var onPushFail = function (err) {
        if (!(err && err.dexcomStripped)) {
          glucoseAdapter.onDeliveryFailed();
        }
      };

      // Piggyback one-shot weather onto outgoing phone glucose push ONLY when weather is due
      // (within 150s piggyback lead of 1800s day / 7200s overnight) and not blocked by permission-denied cooldown.
      var needWeather = !weatherInFlight &&
                        !weatherAdapter.isPermissionDenied(nowMs) &&
                        isWeatherDue(localStorage, nowMs, WEATHER_PIGGYBACK_LEAD_MS);

      if (needWeather) {
        if (isCatchUp) {
          messageQueue.enqueue(extraDict, onPushAck, onPushFail);
          fetchWeather(false);
        } else {
          runCoalescedFetch(false, true, false, 0, extraDict, onPushAck, onPushFail);
        }
      } else {
        messageQueue.enqueue(extraDict, onPushAck, onPushFail);
      }
      notifyPreemptedGlucoseWaiters();
    }
  });

  var fetchGlucose = function (force, watchLastTs, onResult) {
    glucoseAdapter.requestSnapshot(watchLastTs, function (payload) {
      if (payload) {
        recordGlucoseOutcome(payload, false);
      }
      if (typeof onResult === 'function') {
        onResult(payload);
      } else if (payload) {
        messageQueue.enqueue(
          payload,
          function (meta) {
            if (!(meta && meta.dexcomStripped)) {
              recordGlucoseOutcome(payload, true);
            }
          },
          function (err) {
            if (!(err && err.dexcomStripped)) {
              glucoseAdapter.onDeliveryFailed();
            }
          }
        );
      }
      if (payload) {
        notifyPreemptedGlucoseWaiters();
      }
    }, Boolean(force));
  };

  // Run Glucose + Weather in parallel and coalesce into ONE BLE AppMessage whenever both finish
  // within COALESCE_DEADLINE_MS (so slow weather never delays urgent CGM glucose).
  var runCoalescedFetch = function (doDexcom, doWeather, force, watchLastTs, extraDict, onAck, onFailure, cancelMode, forceFullDexcom) {
    if (force) {
      if (cancelMode === 'domain') {
        cancelOverlappingBatches(doDexcom, doWeather);
      } else {
        cancelAllPendingBatches();
      }
    }

    var effectiveForceDexcom = Boolean(force || forceFullDexcom);

    var pending = (doDexcom ? 1 : 0) + (doWeather ? 1 : 0);
    if (pending === 0) {
      if (extraDict && Object.keys(extraDict).length > 0) {
        messageQueue.enqueue(extraDict, onAck, onFailure);
      } else if (typeof onFailure === 'function') {
        onFailure();
      }
      return;
    }

    if (pending === 1 && (!extraDict || Object.keys(extraDict).length === 0) && !onAck && !onFailure) {
      if (doDexcom) {
        fetchGlucose(effectiveForceDexcom, watchLastTs);
      } else {
        fetchWeather(force);
      }
      return;
    }

    var merged = extraDict ? mergeDicts({}, extraDict) : {};
    var flushed = false;
    var cancelled = false;
    var settingsStripped = false;
    var dexcomStripped = false;
    var deadlineTimer = null;

    var batchEntry = {
      doDexcom: Boolean(doDexcom),
      doWeather: Boolean(doWeather),
      hasUnsentDexcom: function () {
        return !flushed && !cancelled && hasAnyKey(merged, DEXCOM_DATA_KEYS);
      },
      stripSettings: function () {
        if (!flushed && !cancelled) {
          stripKeys(merged, SETTINGS_DATA_KEYS);
          settingsStripped = true;
        }
      },
      stripDexcom: function () {
        if (!flushed && !cancelled && hasAnyKey(merged, DEXCOM_DATA_KEYS)) {
          stripKeys(merged, DEXCOM_DATA_KEYS);
          dexcomStripped = true;
          glucoseAdapter.onDeliveryFailed();
        }
      },
      cancel: function () {
        var wasFlushed = flushed;
        cancelled = true;
        flushed = true;
        if (deadlineTimer !== null) {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
        }
        if (!wasFlushed && hasAnyKey(merged, DEXCOM_DATA_KEYS)) {
          glucoseAdapter.onDeliveryFailed();
        }
        if (!wasFlushed && typeof onFailure === 'function') {
          onFailure({ cancelled: true });
        }
      }
    };
    activeBatches.push(batchEntry);

    var detachBatch = function () {
      var idx = activeBatches.indexOf(batchEntry);
      if (idx !== -1) {
        activeBatches.splice(idx, 1);
      }
    };

    var flushMerged = function () {
      if (flushed || cancelled) {
        return;
      }
      flushed = true;
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      detachBatch();
      if (Object.keys(merged).length > 0) {
        var hasDexcom = hasAnyKey(merged, DEXCOM_DATA_KEYS);
        var hasWeather = hasAnyKey(merged, WEATHER_DATA_KEYS);
        var snapDict = mergeDicts({}, merged);
        messageQueue.enqueue(
          merged,
          function (meta) {
            var dStripped = Boolean(dexcomStripped || (meta && meta.dexcomStripped));
            var wStripped = Boolean(meta && meta.weatherStripped);
            var sStripped = Boolean(settingsStripped || (meta && meta.settingsStripped));
            if (hasDexcom && !dStripped) {
              recordGlucoseOutcome(snapDict, true);
            }
            if (hasWeather && !wStripped) {
              recordWeatherOutcome(snapDict, true);
            }
            if (typeof onAck === 'function') {
              var dexHasFull = hasFullDexcomHistory(snapDict);
              var dexCleared = hasDexcom && (
                snapDict.DEXCOM_STATUS === DEXCOM_STATUS.SETUP ||
                snapDict.DEXCOM_STATUS === DEXCOM_STATUS.AUTH_ERR ||
                snapDict.DEXCOM_STATUS === DEXCOM_STATUS.NONE ||
                snapDict.DEXCOM_STATUS === DEXCOM_STATUS.NO_PLUGIN
              );
              var dexcomHistorySynced = Boolean(!dStripped && (dexHasFull || dexCleared));
              onAck({
                settingsStripped: sStripped,
                dexcomStripped: dStripped,
                weatherStripped: wStripped,
                dexcomHistorySynced: dexcomHistorySynced
              });
            }
          },
          function (err) {
            var dStripped = Boolean(dexcomStripped || (err && err.dexcomStripped));
            if (hasDexcom && !dStripped) {
              glucoseAdapter.onDeliveryFailed();
            }
            if (typeof onFailure === 'function') {
              if (dStripped) {
                var failErr = (err && typeof err === 'object') ? mergeDicts({}, err) : { err: err };
                failErr.dexcomStripped = true;
                onFailure(failErr);
              } else {
                onFailure(err);
              }
            }
          }
        );
      } else if (typeof onFailure === 'function') {
        onFailure(dexcomStripped ? { dexcomStripped: true } : undefined);
      }
    };

    var onBranchDone = function (payload) {
      if (cancelled) {
        if (payload && hasAnyKey(payload, DEXCOM_DATA_KEYS)) {
          glucoseAdapter.onDeliveryFailed();
        }
        return;
      }
      pending -= 1;
      if (flushed) {
        if (payload && Object.keys(payload).length > 0) {
          var isDex = hasAnyKey(payload, DEXCOM_DATA_KEYS);
          var isWx = hasAnyKey(payload, WEATHER_DATA_KEYS);
          var lateDexSynced = isDex && (
            hasFullDexcomHistory(payload) ||
            payload.DEXCOM_STATUS === DEXCOM_STATUS.SETUP ||
            payload.DEXCOM_STATUS === DEXCOM_STATUS.AUTH_ERR ||
            payload.DEXCOM_STATUS === DEXCOM_STATUS.NONE ||
            payload.DEXCOM_STATUS === DEXCOM_STATUS.NO_PLUGIN
          );
          messageQueue.enqueue(
            payload,
            function (meta) {
              var lateDStripped = Boolean(meta && meta.dexcomStripped);
              if (isDex && !lateDStripped) recordGlucoseOutcome(payload, true);
              if (isWx && !(meta && meta.weatherStripped)) recordWeatherOutcome(payload, true);
              if (lateDexSynced && !lateDStripped && !settingsStripped && typeof onAck === 'function') {
                onAck({
                  settingsStripped: false,
                  dexcomStripped: false,
                  weatherStripped: true,
                  dexcomHistorySynced: true
                });
              }
            },
            isDex ? function (err) {
              if (!(err && err.dexcomStripped)) {
                glucoseAdapter.onDeliveryFailed();
              }
            } : null
          );
        }
        return;
      }
      if (payload) {
        mergeAppMessageDicts(merged, payload);
      }
      if (pending <= 0) {
        flushMerged();
      } else if (deadlineTimer === null) {
        deadlineTimer = setTimeout(flushMerged, COALESCE_DEADLINE_MS);
        if (deadlineTimer && typeof deadlineTimer.unref === 'function') {
          deadlineTimer.unref();
        }
      }
    };

    if (extraDict && Object.keys(extraDict).length > 0 && pending > 0 && deadlineTimer === null) {
      deadlineTimer = setTimeout(flushMerged, COALESCE_DEADLINE_MS);
      if (deadlineTimer && typeof deadlineTimer.unref === 'function') {
        deadlineTimer.unref();
      }
    }

    var onDexcomBranchDone = function (payload) {
      if (!flushed && !cancelled && payload === null) {
        batchEntry.stripSettings();
      }
      onBranchDone(payload);
    };

    if (doWeather) {
      fetchWeather(force, onBranchDone);
    }
    if (doDexcom) {
      fetchGlucose(effectiveForceDexcom, watchLastTs, onDexcomBranchDone);
    }
  };

  var buildSettingsObject = function () {
    migrateLegacyPlotMax(localStorage);
    var weatherUnit = loadStoredWeatherUnit(localStorage);
    var glucoseUnit = loadStoredGlucoseUnit(localStorage);
    var thresholdsCustomized = isThresholdsCustomized(localStorage);
    var thresholds = loadStoredThresholds(localStorage);
    var windowMin = loadStoredPlotWindowMin(localStorage);
    var themeConfig = loadStoredThemeConfig(localStorage);
    var dynamicMax = loadStoredPlotDynamicMax(localStorage);
    var dynamicMin = loadStoredPlotDynamicMin(localStorage);

    return {
      weatherUnit: weatherUnit,
      glucoseUnit: glucoseUnit,
      thresholdsCustomized: thresholdsCustomized,
      plotMin: thresholds.plot_min,
      targetMin: thresholds.target_min,
      targetMax: thresholds.target_max,
      plotMax: thresholds.plot_max,
      plotWindowHr: windowMin / 60,
      plotDynamicMax: dynamicMax,
      plotDynamicMin: dynamicMin,
      themeMode: themeConfig.mode,
      themeDarkStart: themeConfig.dark_start,
      themeDarkEnd: themeConfig.dark_end
    };
  };

  Pebble.addEventListener('configmessage', function (e) {
    if (!e || typeof e.respond !== 'function') {
      return;
    }
    var settled = false;
    var respondOnce = function (payload) {
      if (settled) {
        return;
      }
      settled = true;
      e.respond(payload);
    };

    try {
    var msg = (e.data && typeof e.data === 'object') ? e.data : null;
    if (!msg || typeof msg.type !== 'string') {
      respondOnce({ ok: false, error: 'Invalid settings message.' });
      return;
    }

    if (msg.type === 'getState') {
      var settingsObj = buildSettingsObject();
      var summary = glucoseAdapter.getStatusSummary();
      var weatherSummary = weatherAdapter.getStatusSummary();
      var storedTs = loadValidatedDexcomTs(localStorage, Date.now());
      var glucoseLastTs = summary.lastTs || storedTs;
      var glucoseStatus = summary.statusReason || dexcomStatusToName(summary.statusCode);
      if (glucoseStatus === 'sync') {
        var storedReason = lsGet(localStorage, 'LAST_DEXCOM_STATUS_REASON');
        var storedCode = loadStoredDexcomStatus(localStorage);
        if (storedReason && storedReason !== 'sync' &&
            Object.prototype.hasOwnProperty.call(ALLOWED_GLUCOSE_REASONS, storedReason)) {
          glucoseStatus = storedReason;
        } else if (storedCode !== null) {
          glucoseStatus = dexcomStatusToName(storedCode);
        }
      }

      var weatherStatus = weatherSummary.status || 'sync';
      if (weatherStatus === 'sync') {
        var storedWeatherStatus = lsGet(localStorage, 'LAST_WEATHER_STATUS');
        if (storedWeatherStatus && storedWeatherStatus !== 'sync' &&
            Object.prototype.hasOwnProperty.call(ALLOWED_WEATHER_STATUSES, storedWeatherStatus)) {
          weatherStatus = storedWeatherStatus;
        } else {
          var lastWeatherOkRaw = parseInt(lsGet(localStorage, 'LAST_WEATHER_FETCH_MS') || '0', 10);
          var lastWeatherFailRaw = parseInt(lsGet(localStorage, 'LAST_WEATHER_FAIL_MS') || '0', 10);
          if (isFinite(lastWeatherOkRaw) && lastWeatherOkRaw > 0 && (!isFinite(lastWeatherFailRaw) || lastWeatherFailRaw <= 0)) {
            weatherStatus = 'ok';
          }
        }
      }

      var cachedWeatherProvider = lsGet(localStorage, 'LAST_WEATHER_PROVIDER_NAME') || '';

      discoveryService.discover(function (discovered) {
        var glucoseProviderName = discovered.dexcomPluginName || DEXCOM_PLUGIN_NAME;

        // Compute and persist weatherProviderName BEFORE any recovery early return
        var weatherProviderName = discovered.activeWeatherProvider || '';
        if (weatherProviderName) {
          lsSet(localStorage, 'LAST_WEATHER_PROVIDER_NAME', weatherProviderName);
        } else if (discovered.weatherProviders.length === 0) {
          lsRemove(localStorage, 'LAST_WEATHER_PROVIDER_NAME');
        } else {
          weatherProviderName = providerListContains(discovered.weatherProviders, cachedWeatherProvider)
            ? cachedWeatherProvider
            : '';
        }

        var buildDataSourcesObj = function (resolvedGStatus, resolvedGTs, resolvedWStatus, resolvedWProvider) {
          return {
            pluginsSupported: discovered.pluginsSupported,
            dexcomPluginInstalled: Boolean(discovered.dexcomPluginInstalled),
            glucoseProviders: discovered.glucoseProviders,
            weatherProviders: discovered.weatherProviders,
            glucoseProviderName: glucoseProviderName,
            weatherProviderName: resolvedWProvider !== undefined ? resolvedWProvider : weatherProviderName,
            glucoseStatus: resolvedGStatus,
            glucoseLastTs: resolvedGTs,
            weatherStatus: resolvedWStatus !== undefined ? resolvedWStatus : weatherStatus
          };
        };

        var pushLateDataSources = function (resolvedGStatus, resolvedGTs, resolvedWStatus, resolvedWProvider) {
          if (typeof Pebble.sendConfigMessage === 'function') {
            try {
              Pebble.sendConfigMessage({
                type: 'dataSourcesUpdated',
                dataSources: buildDataSourcesObj(resolvedGStatus, resolvedGTs, resolvedWStatus, resolvedWProvider)
              });
            } catch (err) {
              // Ignore config push errors
            }
          }
        };

        var needGlucoseRecovery = false;
        if (discovered.pluginsSupported && !discovered.dexcomPluginInstalled) {
          glucoseStatus = 'plugin_unavailable';
          lsRemove(localStorage, 'LAST_GLUCOSE_PROVIDER_NAME');
          if (summary.statusCode !== DEXCOM_STATUS.NO_PLUGIN || summary.statusReason !== 'plugin_unavailable') {
            glucoseAdapter.attachSilent(0);
          }
        } else if (discovered.pluginsSupported && discovered.dexcomPluginInstalled) {
          lsSet(localStorage, 'LAST_GLUCOSE_PROVIDER_NAME', glucoseProviderName);
          if (glucoseRecoveryState !== null ||
              glucoseStatus === 'plugin_unavailable' ||
              summary.statusReason === 'plugin_unavailable' ||
              summary.statusCode === DEXCOM_STATUS.NO_PLUGIN) {
            needGlucoseRecovery = true;
          }
        }

        var needWeatherRecovery = Boolean(
          discovered.pluginsSupported &&
          discovered.weatherProviders.length > 0 &&
          (weatherRecoveryState !== null ||
           weatherStatus === 'permission_denied' ||
           weatherStatus === 'plugin_unavailable')
        );

        // Refresh cached Pebble app preferred temperature unit on Settings open (non-blocking)
        if (!needWeatherRecovery) {
          weatherAdapter.refreshPreferredTempUnit(true);
        }

        if (!needGlucoseRecovery && !needWeatherRecovery) {
          respondOnce({
            ok: true,
            settings: settingsObj,
            dataSources: buildDataSourcesObj(glucoseStatus, glucoseLastTs, weatherStatus, weatherProviderName)
          });
          return;
        }

        var pendingBranches = (needGlucoseRecovery ? 1 : 0) + (needWeatherRecovery ? 1 : 0);
        var resolvedGStatus = needGlucoseRecovery ? 'sync' : glucoseStatus;
        var resolvedGTs = glucoseLastTs;
        var resolvedWStatus = weatherStatus;
        var resolvedWProvider = weatherProviderName;
        var gTimedOut = false;
        var wTimedOut = false;

        var checkAllDone = function () {
          if (pendingBranches <= 0) {
            if (gTimedOut) {
              var freshGSum = glucoseAdapter.getStatusSummary();
              var freshGStatus = freshGSum.statusReason || dexcomStatusToName(freshGSum.statusCode);
              if (freshGStatus && freshGStatus !== 'sync') {
                resolvedGStatus = freshGStatus;
              }
              if (freshGSum.lastTs) {
                resolvedGTs = freshGSum.lastTs;
              }
            }
            if (wTimedOut) {
              var freshWSum = weatherAdapter.getStatusSummary();
              if (freshWSum && freshWSum.status && freshWSum.status !== 'sync') {
                resolvedWStatus = freshWSum.status;
              }
            }
            respondOnce({
              ok: true,
              settings: settingsObj,
              dataSources: buildDataSourcesObj(resolvedGStatus, resolvedGTs, resolvedWStatus, resolvedWProvider)
            });
          }
        };

        if (needGlucoseRecovery) {
          if (readyTimer !== null) {
            clearTimeout(readyTimer);
            readyTimer = null;
          }
          clearFailCooldownTimer();

          var gBranchDone = false;
          var gTimer = null;
          var finishGlucoseBranch = function (gResult) {
            if (gBranchDone) {
              return;
            }
            gBranchDone = true;
            if (gTimer !== null) {
              clearTimeout(gTimer);
              gTimer = null;
            }
            if (gResult) {
              resolvedGStatus = gResult.status;
              resolvedGTs = gResult.ts;
            } else {
              var curGSum = glucoseAdapter.getStatusSummary();
              resolvedGStatus = curGSum.statusReason || dexcomStatusToName(curGSum.statusCode);
              resolvedGTs = curGSum.lastTs || glucoseLastTs;
            }
            pendingBranches -= 1;
            checkAllDone();
          };

          var activeGState = glucoseRecoveryState;
          if (activeGState === null) {
            glucoseAdapter.resetToSync();
            var gState = {
              callbacks: [finishGlucoseBranch],
              needsLatePush: false,
              resolve: function (postStatus, postTs) {
                var effectiveTs = postTs || glucoseLastTs;
                var waiting = gState.callbacks.slice();
                gState.callbacks.length = 0;
                for (var wi = 0; wi < waiting.length; wi++) {
                  waiting[wi]({ status: postStatus, ts: effectiveTs });
                }
                if (gState.needsLatePush || waiting.length === 0) {
                  gState.needsLatePush = false;
                  var latestWSum = weatherAdapter.getStatusSummary();
                  var latestWStatus = (latestWSum && latestWSum.status && latestWSum.status !== 'sync')
                    ? latestWSum.status
                    : resolvedWStatus;
                  pushLateDataSources(postStatus, effectiveTs, latestWStatus, resolvedWProvider);
                }
              }
            };
            activeGState = gState;
            glucoseRecoveryState = gState;

            glucoseAdapter.requestSnapshot(0, function (payload) {
              if (glucoseRecoveryState === gState) {
                glucoseRecoveryState = null;
              }
              if (!payload) {
                preemptedGlucoseWaiters.push(gState);
                return;
              }
              recordGlucoseOutcome(payload, false);
              messageQueue.enqueue(
                payload,
                function (meta) {
                  if (!(meta && meta.dexcomStripped)) {
                    recordGlucoseOutcome(payload, true);
                  }
                },
                function (err) {
                  if (!(err && err.dexcomStripped)) {
                    glucoseAdapter.onDeliveryFailed();
                  }
                }
              );
              var postSum = glucoseAdapter.getStatusSummary();
              var postStatus = postSum.statusReason || dexcomStatusToName(postSum.statusCode);
              var postTs = postSum.lastTs || glucoseLastTs;
              gState.resolve(postStatus, postTs);
              notifyPreemptedGlucoseWaiters();
            }, true);
          } else {
            activeGState.callbacks.push(finishGlucoseBranch);
          }

          if (!gBranchDone) {
            gTimer = setTimeout(function () {
              gTimer = null;
              gTimedOut = true;
              if (activeGState) {
                var cbIdx = activeGState.callbacks.indexOf(finishGlucoseBranch);
                if (cbIdx !== -1) {
                  activeGState.callbacks.splice(cbIdx, 1);
                  var curSum = glucoseAdapter.getStatusSummary();
                  var curReason = curSum.statusReason || dexcomStatusToName(curSum.statusCode);
                  if (curReason === 'sync') {
                    activeGState.needsLatePush = true;
                  } else if (activeGState.callbacks.length === 0 && !activeGState.needsLatePush) {
                    var pIdx = preemptedGlucoseWaiters.indexOf(activeGState);
                    if (pIdx !== -1) {
                      preemptedGlucoseWaiters.splice(pIdx, 1);
                    }
                  }
                }
              }
              finishGlucoseBranch(null);
            }, 3000);
            if (gTimer && typeof gTimer.unref === 'function') {
              gTimer.unref();
            }
          }
        }

        if (needWeatherRecovery) {
          var wBranchDone = false;
          var wTimer = null;
          var finishWeatherBranch = function (wResult) {
            if (wBranchDone) {
              return;
            }
            wBranchDone = true;
            if (wTimer !== null) {
              clearTimeout(wTimer);
              wTimer = null;
            }
            if (wResult) {
              resolvedWStatus = wResult.status;
              if (wResult.providerName) {
                resolvedWProvider = wResult.providerName;
              }
            } else {
              var curWSum = weatherAdapter.getStatusSummary();
              if (curWSum && curWSum.status && curWSum.status !== 'sync') {
                resolvedWStatus = curWSum.status;
              }
            }
            pendingBranches -= 1;
            checkAllDone();
          };

          var activeWState = weatherRecoveryState;
          if (activeWState === null) {
            var wState = {
              callbacks: [finishWeatherBranch],
              needsLatePush: false,
              resolve: function (postWStatus) {
                var effectiveWStatus = postWStatus || weatherStatus;
                var waitingW = wState.callbacks.slice();
                wState.callbacks.length = 0;
                for (var wj = 0; wj < waitingW.length; wj++) {
                  waitingW[wj]({ status: effectiveWStatus, providerName: weatherProviderName });
                }
                if (wState.needsLatePush || waitingW.length === 0) {
                  wState.needsLatePush = false;
                  var latestGSum = glucoseAdapter.getStatusSummary();
                  var latestGStatus = (latestGSum.statusReason && latestGSum.statusReason !== 'sync')
                    ? latestGSum.statusReason
                    : resolvedGStatus;
                  pushLateDataSources(latestGStatus, latestGSum.lastTs || resolvedGTs, effectiveWStatus, weatherProviderName);
                }
              }
            };
            activeWState = wState;
            weatherRecoveryState = wState;
            weatherAdapter.clearPermissionDenied();

            fetchWeather(true, function (wPayload) {
              if (weatherRecoveryState === wState) {
                weatherRecoveryState = null;
              }
              if (!wPayload) {
                preemptedWeatherWaiters.push(wState);
                return;
              }
              if (wPayload.WEATHER_STATUS !== WEATHER_STATUS.DISABLED) {
                messageQueue.enqueue(wPayload, function (meta) {
                  if (!(meta && meta.weatherStripped)) {
                    recordWeatherOutcome(wPayload, true);
                  }
                });
              }
              var postWSum = weatherAdapter.getStatusSummary();
              var postWStatus = (postWSum && postWSum.status && postWSum.status !== 'sync')
                ? postWSum.status
                : weatherStatus;
              wState.resolve(postWStatus);
              notifyPreemptedWeatherWaiters();
            });
          } else {
            activeWState.callbacks.push(finishWeatherBranch);
          }

          if (!wBranchDone) {
            wTimer = setTimeout(function () {
              wTimer = null;
              wTimedOut = true;
              if (activeWState) {
                var cbIdx = activeWState.callbacks.indexOf(finishWeatherBranch);
                if (cbIdx !== -1) {
                  activeWState.callbacks.splice(cbIdx, 1);
                  activeWState.needsLatePush = true;
                }
              }
              finishWeatherBranch(null);
            }, weatherModule.WEATHER_TIMEOUT_MS);
            if (wTimer && typeof wTimer.unref === 'function') {
              wTimer.unref();
            }
          }
        }
      }, {
        glucoseUuid: summary.pluginUuid,
        weatherUuid: weatherSummary.pluginUuid,
        weatherProviderName: cachedWeatherProvider
      });
      return;
    }

    if (msg.type === 'updateSettings') {
      var incoming = (msg.settings && typeof msg.settings === 'object' && !Array.isArray(msg.settings))
        ? msg.settings : {};
      var cleanDict = {};
      var inKeys = Object.keys(incoming);
      for (var ki = 0; ki < inKeys.length; ki++) {
        var key = inKeys[ki];
        if (!Object.prototype.hasOwnProperty.call(ALLOWED_SETTINGS_INPUT_KEYS, key)) {
          continue;
        }
        var val = incoming[key];
        var tv = typeof val;
        if (tv === 'number' || tv === 'string' || tv === 'boolean') {
          cleanDict[key] = val;
        }
      }

      var tPair = extractRangePair(cleanDict, 'CGM_TARGET_MIN', 'CGM_TARGET_MAX', 'target_min', 'target_max');
      if (tPair.present && !tPair.valid) {
        respondOnce({
          ok: false,
          error: 'Invalid target range.',
          glucoseUnit: loadStoredGlucoseUnit(localStorage),
          thresholdsCustomized: isThresholdsCustomized(localStorage),
          thresholds: loadStoredThresholds(localStorage)
        });
        return;
      }
      var pPair = extractRangePair(cleanDict, 'CGM_PLOT_MIN', 'CGM_PLOT_MAX', 'plot_min', 'plot_max');
      if (pPair.present && !pPair.valid) {
        respondOnce({
          ok: false,
          error: 'Invalid graph scale.',
          glucoseUnit: loadStoredGlucoseUnit(localStorage),
          thresholdsCustomized: isThresholdsCustomized(localStorage),
          thresholds: loadStoredThresholds(localStorage)
        });
        return;
      }

      if (readyTimer !== null) {
        clearTimeout(readyTimer);
        readyTimer = null;
      }
      clearFailCooldownTimer();

      var result = processClaySettings(cleanDict, localStorage);
      if (result.weatherUnitChanged) {
        weatherAdapter.clearPermissionDenied();
      }
      var pendingSync = buildPendingSettingsSync(false);
      var savedSig = settingsSignature(result.thresholds, result.plotWindowMin, result.themeConfig, result.plotDynamicMax, result.glucoseUnit, result.plotDynamicMin);

      var extraDict = mergeDicts({}, result.appMessage);
      var doDexcom = false;
      var cachedWinPayload = null;

      if (result.plotWindowChanged || pendingSync.windowUnsynced) {
        // Serve widened/narrowed winBins instantly from lastEnvelopeCache with 0 extra plugin requests
        cachedWinPayload = glucoseAdapter.buildPayloadForWindow(result.plotWindowMin);
        if (cachedWinPayload) {
          mergeAppMessageDicts(extraDict, cachedWinPayload);
        } else if (result.plotWindowChanged) {
          doDexcom = true;
        }
      }

      var doWeather = result.weatherUnitChanged;

      var onUpdateAck = function (meta) {
        if (!(meta && meta.settingsStripped)) {
          if (pendingSync.windowUnsynced && !cachedWinPayload &&
              (!doDexcom || (meta && meta.dexcomHistorySynced === false)) &&
              typeof pendingSync.onAckKeepWindow === 'function') {
            pendingSync.onAckKeepWindow(meta);
          } else {
            lsSet(localStorage, SETTINGS_SYNC_KEY, savedSig);
          }
        }
        if (cachedWinPayload && !(meta && meta.dexcomStripped)) {
          recordGlucoseOutcome(cachedWinPayload, true);
          if (cachedWinPayload.DEXCOM_STATUS === DEXCOM_STATUS.OK) {
            glucoseAdapter.markWatchAcked(cachedWinPayload.DEXCOM_TIMESTAMP, DEXCOM_STATUS.OK);
          } else {
            glucoseAdapter.markWatchAcked(0, cachedWinPayload.DEXCOM_STATUS);
          }
        }
        respondOnce({
          ok: true,
          synced: true,
          glucoseUnit: result.glucoseUnit,
          thresholdsCustomized: result.thresholdsCustomized,
          thresholds: result.thresholds
        });
      };
      var onUpdateFail = function (err) {
        if (cachedWinPayload && !(err && err.dexcomStripped)) {
          glucoseAdapter.onDeliveryFailed();
        }
        if (err && err.cancelled) {
          respondOnce({
            ok: true,
            synced: false,
            superseded: true,
            glucoseUnit: result.glucoseUnit,
            thresholdsCustomized: result.thresholdsCustomized,
            thresholds: result.thresholds
          });
          return;
        }
        respondOnce({
          ok: true,
          synced: false,
          pendingReconnect: true,
          glucoseUnit: result.glucoseUnit,
          thresholdsCustomized: result.thresholdsCustomized,
          thresholds: result.thresholds
        });
      };

      if (!doDexcom && !glucoseAdapter.isAttached()) {
        glucoseAdapter.attachSilent(loadValidatedDexcomTs(localStorage, Date.now()), loadStoredDexcomStatus(localStorage));
      }

      if (!doDexcom && !doWeather) {
        stripSettingsFromPendingBatches();
        if (cachedWinPayload) {
          stripDexcomFromPendingBatches();
        }
        messageQueue.enqueue(extraDict, onUpdateAck, onUpdateFail);
        return;
      }

      if (!doDexcom && cachedWinPayload) {
        stripDexcomFromPendingBatches();
      }

      runCoalescedFetch(
        doDexcom,
        doWeather,
        true,
        0,
        extraDict,
        onUpdateAck,
        onUpdateFail,
        'domain'
      );
      return;
    }

    respondOnce({ ok: false, error: 'Unknown settings message.' });
    } catch (err) {
      respondOnce({ ok: false, error: 'Invalid settings message.' });
    }
  });

  var runReadyFetch = function () {
    readyTimer = null;
    clearFailCooldownTimer();

    var nowMs = Date.now();
    var nowSec = Math.floor(nowMs / 1000);
    var lastDexcomTs = loadValidatedDexcomTs(localStorage, nowMs);
    var lastDexcomStatus = loadStoredDexcomStatus(localStorage);
    var normalizedStatus = (lastDexcomStatus === null && lastDexcomTs > 0) ? DEXCOM_STATUS.OK : lastDexcomStatus;
    var isStaleOrMissing = (lastDexcomTs <= 0) || ((nowSec - lastDexcomTs) >= READY_REPLY_STALE_SEC);
    var watchNeedsReply = (normalizedStatus === DEXCOM_STATUS.NONE) ||
                          ((normalizedStatus === null || normalizedStatus === DEXCOM_STATUS.OK || normalizedStatus === DEXCOM_STATUS.NET_ERR) &&
                           isStaleOrMissing);

    var lastDexcomFailMs = parseInt(lsGet(localStorage, 'LAST_DEXCOM_FAIL_MS') || '0', 10);
    var bypassFailCooldown = (
      lastDexcomStatus === DEXCOM_STATUS.SETUP ||
      lastDexcomStatus === DEXCOM_STATUS.AUTH_ERR ||
      lastDexcomStatus === DEXCOM_STATUS.NO_PLUGIN
    );
    var inDexcomFailCooldown = !bypassFailCooldown &&
                               isFinite(lastDexcomFailMs) && lastDexcomFailMs > 0 &&
                               (nowMs - lastDexcomFailMs) >= 0 && (nowMs - lastDexcomFailMs) < READY_FAIL_COOLDOWN_MS;

    var scheduleFailCooldownAttach = function (statusForAttach) {
      var remainingMs = Math.max(100, READY_FAIL_COOLDOWN_MS - (Date.now() - lastDexcomFailMs));
      if (failCooldownTimer !== null) {
        clearTimeout(failCooldownTimer);
        failCooldownTimer = null;
      }
      failCooldownTimer = setTimeout(function () {
        failCooldownTimer = null;
        if (!glucoseAdapter.isAttached()) {
          glucoseAdapter.attachSilent(lastDexcomTs, statusForAttach);
        }
      }, remainingMs);
      if (failCooldownTimer && typeof failCooldownTimer.unref === 'function') {
        failCooldownTimer.unref();
      }
    };

    var sendCooldownWatchReply = function () {
      var coolSync = buildPendingSettingsSync(false);
      var coolDict = coolSync.extra ? mergeDicts({}, coolSync.extra) : {};
      coolDict.DEXCOM_STATUS = DEXCOM_STATUS.NET_ERR;
      var coolOnAck = coolSync.windowUnsynced ? coolSync.onAckKeepWindow : coolSync.onAck;
      // Direct enqueue: NEVER pass synthetic cooldown reply through recordGlucoseOutcome
      messageQueue.enqueue(coolDict, coolOnAck, null);

      scheduleFailCooldownAttach(DEXCOM_STATUS.NET_ERR);

      var postWxNowMs = Date.now();
      var postWxDue = !weatherInFlight &&
                      !weatherAdapter.isPermissionDenied(postWxNowMs) &&
                      isWeatherDue(localStorage, postWxNowMs);
      if (postWxDue) {
        fetchWeather(false);
      }
    };

    var continueReadyFetch = function (stillInCooldown) {
      var curSettingsSync = buildPendingSettingsSync(false);
      var curNowMs = Date.now();
      var curNeedWeather = !weatherInFlight &&
                           !weatherAdapter.isPermissionDenied(curNowMs) &&
                           isWeatherDue(localStorage, curNowMs);

      if (stillInCooldown && watchNeedsReply) {
        sendCooldownWatchReply();
        return;
      }

      if (lastDexcomTs === 0 && lastDexcomStatus === null) {
        // Fresh boot (no cached reading or status): coalesce initial glucose + weather + settings into ONE BLE AppMessage
        runCoalescedFetch(true, curNeedWeather, false, 0, curSettingsSync.extra, curSettingsSync.onAck);
        return;
      }

      if (!stillInCooldown && (watchNeedsReply ||
          (curSettingsSync.windowUnsynced && !glucoseAdapter.buildPayloadForWindow(curSettingsSync.windowMin)))) {
        var effectiveWatchTs = (normalizedStatus === DEXCOM_STATUS.OK || normalizedStatus === DEXCOM_STATUS.NET_ERR)
          ? lastDexcomTs
          : 0;
        runCoalescedFetch(true, false, false, effectiveWatchTs, curSettingsSync.extra, curSettingsSync.onAck, null, null, true);
        if (curNeedWeather) {
          fetchWeather(false);
        }
        return;
      }

      // Silent 'ready' seeding: attach health/glucose without sending an initial BLE packet if unchanged
      if (!stillInCooldown) {
        glucoseAdapter.attachSilent(lastDexcomTs, lastDexcomStatus);
      } else {
        scheduleFailCooldownAttach(lastDexcomStatus);
      }

      // Re-evaluate after attachSilent in case a synchronous onData already piggybacked weather/settings
      var postNowMs = Date.now();
      var postSettingsSync = buildPendingSettingsSync(false);
      var postNeedWeather = !weatherInFlight &&
                            !weatherAdapter.isPermissionDenied(postNowMs) &&
                            isWeatherDue(localStorage, postNowMs);
      var postExtra = postSettingsSync.extra ? mergeDicts({}, postSettingsSync.extra) : null;
      var postCachedWin = (postSettingsSync.windowUnsynced && postExtra)
        ? glucoseAdapter.buildPayloadForWindow(postSettingsSync.windowMin)
        : null;

      if (postSettingsSync.windowUnsynced && postExtra && !postCachedWin && !stillInCooldown) {
        runCoalescedFetch(true, postNeedWeather, false, 0, postExtra, postSettingsSync.onAck);
        return;
      }

      if (postCachedWin && postExtra) {
        mergeAppMessageDicts(postExtra, postCachedWin);
      }

      var postOnAck = (postSettingsSync.windowUnsynced && !postCachedWin)
        ? postSettingsSync.onAckKeepWindow
        : (postCachedWin
            ? function (meta) {
                if (typeof postSettingsSync.onAck === 'function') {
                  postSettingsSync.onAck(meta);
                }
                if (!(meta && meta.dexcomStripped)) {
                  recordGlucoseOutcome(postCachedWin, true);
                  if (postCachedWin.DEXCOM_STATUS === DEXCOM_STATUS.OK) {
                    glucoseAdapter.markWatchAcked(postCachedWin.DEXCOM_TIMESTAMP, DEXCOM_STATUS.OK);
                  } else {
                    glucoseAdapter.markWatchAcked(0, postCachedWin.DEXCOM_STATUS);
                  }
                }
              }
            : postSettingsSync.onAck);
      var postOnFail = postCachedWin
        ? function (err) {
            if (!(err && err.dexcomStripped)) {
              glucoseAdapter.onDeliveryFailed();
            }
          }
        : null;

      if (postNeedWeather) {
        runCoalescedFetch(false, true, false, 0, postExtra, postOnAck, postOnFail);
      } else if (postExtra) {
        messageQueue.enqueue(postExtra, postOnAck, postOnFail);
      }
    };

    // Local plugin-presence check (0 HTTP) must NEVER be skipped by network fail cooldown:
    // if Pebble Dexcom Plugin was removed inside READY_FAIL_COOLDOWN_MS, push NO_PLUGIN immediately.
    var hasTargetPluginLocal = glucoseModule.hasTargetDexcomPlugin;
    if (inDexcomFailCooldown && typeof Pebble.enumeratePlugins === 'function' &&
        typeof hasTargetPluginLocal === 'function') {
      var rawEnum = null;
      try {
        rawEnum = Pebble.enumeratePlugins();
      } catch (err) {
        rawEnum = null;
      }
      if (Array.isArray(rawEnum)) {
        if (!hasTargetPluginLocal(rawEnum)) {
          lsRemove(localStorage, 'LAST_DEXCOM_FAIL_MS');
          inDexcomFailCooldown = false;
        }
      } else if (rawEnum && typeof rawEnum.then === 'function') {
        if (watchNeedsReply) {
          var enumGen = failCooldownEnumGen;
          var enumSettled = false;
          var enumTimer = setTimeout(function () {
            if (enumSettled || enumGen !== failCooldownEnumGen) {
              return;
            }
            enumSettled = true;
            failCooldownTimer = null;
            continueReadyFetch(true);
          }, ERROR_ENUM_TIMEOUT_MS);
          if (enumTimer && typeof enumTimer.unref === 'function') {
            enumTimer.unref();
          }
          failCooldownTimer = enumTimer;
          rawEnum.then(function (list) {
            if (enumSettled || enumGen !== failCooldownEnumGen) {
              return;
            }
            enumSettled = true;
            clearFailCooldownTimer();
            if (Array.isArray(list) && !hasTargetPluginLocal(list)) {
              lsRemove(localStorage, 'LAST_DEXCOM_FAIL_MS');
              continueReadyFetch(false);
            } else {
              continueReadyFetch(true);
            }
          }, function () {
            if (enumSettled || enumGen !== failCooldownEnumGen) {
              return;
            }
            enumSettled = true;
            clearFailCooldownTimer();
            continueReadyFetch(true);
          });
          return;
        }
        var silentEnumGen = failCooldownEnumGen;
        rawEnum.then(function (list) {
          if (silentEnumGen !== failCooldownEnumGen) {
            return;
          }
          if (Array.isArray(list) && !hasTargetPluginLocal(list)) {
            clearFailCooldownTimer();
            lsRemove(localStorage, 'LAST_DEXCOM_FAIL_MS');
            if (!glucoseAdapter.isAttached()) {
              glucoseAdapter.attachSilent(lastDexcomTs, lastDexcomStatus);
            }
          }
        }, function () { /* ignore */ });
      }
    }

    continueReadyFetch(inDexcomFailCooldown);
  };

  Pebble.addEventListener('ready', function () {
    console.log('PebbleKit JS ready!');
    // Defer auto-fetch briefly so an immediately queued watch 'appmessage' (e.g., on mobile OS
    // background JS respawn for a 5m delta poll) cancels 'ready' and uses its watchLastTs path.
    if (readyTimer !== null) {
      clearTimeout(readyTimer);
    }
    clearFailCooldownTimer();
    readyTimer = setTimeout(runReadyFetch, READY_DEFER_MS);
    if (readyTimer && typeof readyTimer.unref === 'function') {
      readyTimer.unref();
    }
  });

  Pebble.addEventListener('appmessage', function (e) {
    if (e && e.payload && e.payload.REQUEST_DATA !== undefined) {
      console.log('PKJS REQUEST_DATA: ' + e.payload.REQUEST_DATA);
      debugLog('AppMessage received: ' + JSON.stringify(e.payload));
      if (readyTimer !== null) {
        clearTimeout(readyTimer);
        readyTimer = null;
      }
      clearFailCooldownTimer();
      var watchLastTs = Number(e.payload.DEXCOM_TIMESTAMP);
      if (!isFinite(watchLastTs) || watchLastTs <= 0) {
        watchLastTs = 0;
      }
      dispatchDataRequest(e.payload.REQUEST_DATA, {
        fetchCombined: function (doDexcom, doWeather) {
          var nowMs = Date.now();
          var effectiveDoDexcom = doDexcom;
          var effectiveDoWeather = doWeather;
          if (doDexcom && !doWeather && !weatherInFlight) {
            var lastWxStatus = lsGet(localStorage, 'LAST_WEATHER_STATUS');
            var lastWatchWxStatus = lsGet(localStorage, 'LAST_WATCH_WEATHER_STATUS');
            if ((lastWxStatus === 'permission_denied' ||
                 lastWxStatus === 'plugin_unavailable' ||
                 lastWatchWxStatus === String(WEATHER_STATUS.DISABLED)) &&
                !weatherAdapter.isPermissionDenied(nowMs) &&
                isWeatherDue(localStorage, nowMs)) {
              effectiveDoWeather = true;
            }
          }

          var settingsSync = buildPendingSettingsSync(doDexcom && watchLastTs === 0);
          var extraDict = settingsSync.extra ? mergeDicts({}, settingsSync.extra) : null;
          var effectiveWatchLastTs = watchLastTs;
          var cachedWinPayload = null;

          if (settingsSync.windowUnsynced || (settingsSync.extra && glucoseAdapter.watchAckedTs === 0)) {
            if (effectiveDoDexcom) {
              effectiveWatchLastTs = 0;
            } else {
              cachedWinPayload = glucoseAdapter.buildPayloadForWindow(settingsSync.windowMin);
              if (cachedWinPayload) {
                mergeAppMessageDicts(extraDict, cachedWinPayload);
              } else if (settingsSync.windowUnsynced) {
                effectiveDoDexcom = true;
                effectiveWatchLastTs = 0;
              }
            }
          }

          var onCombinedAck = function (meta) {
            if (typeof settingsSync.onAck === 'function') {
              settingsSync.onAck(meta);
            }
            if (cachedWinPayload && !(meta && meta.dexcomStripped)) {
              recordGlucoseOutcome(cachedWinPayload, true);
              if (cachedWinPayload.DEXCOM_STATUS === DEXCOM_STATUS.OK) {
                glucoseAdapter.markWatchAcked(cachedWinPayload.DEXCOM_TIMESTAMP, DEXCOM_STATUS.OK);
              } else {
                glucoseAdapter.markWatchAcked(0, cachedWinPayload.DEXCOM_STATUS);
              }
            }
          };
          var onCombinedFail = cachedWinPayload
            ? function (err) {
                if (!(err && err.dexcomStripped)) {
                  glucoseAdapter.onDeliveryFailed();
                }
              }
            : null;

          if (!effectiveDoDexcom && !glucoseAdapter.isAttached()) {
            var storedTs = loadValidatedDexcomTs(localStorage, nowMs);
            var storedStatus = loadStoredDexcomStatus(localStorage);
            glucoseAdapter.attachSilent(storedTs, storedStatus);
          }
          stripSettingsFromPendingBatches();
          if (effectiveDoDexcom) {
            stripDexcomFromPendingBatches();
          }
          runCoalescedFetch(
            effectiveDoDexcom,
            effectiveDoWeather,
            false,
            effectiveWatchLastTs,
            extraDict,
            (settingsSync.onAck || cachedWinPayload) ? onCombinedAck : null,
            onCombinedFail
          );
        }
      });
    }
  });

  Pebble.addEventListener('unload', function () {
    if (readyTimer !== null) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
    clearFailCooldownTimer();
    glucoseRecoveryState = null;
    weatherRecoveryState = null;
    cancelAllPendingBatches();
    weatherReqGen += 1;
    weatherInFlight = false;
    var prevWeatherCb = weatherInFlightCb;
    weatherInFlightCb = null;
    if (typeof prevWeatherCb === 'function') {
      prevWeatherCb(null);
    }
    glucoseAdapter.dispose();
    weatherAdapter.dispose();
    preemptedGlucoseWaiters = [];
    preemptedWeatherWaiters = [];
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    USE_MOCK_DATA: false,
    DEFAULT_THRESHOLDS: DEFAULT_THRESHOLDS,
    DEFAULT_GLUCOSE_UNIT: DEFAULT_GLUCOSE_UNIT,
    DEFAULT_MMOL_THRESHOLDS: DEFAULT_MMOL_THRESHOLDS,
    THRESHOLDS_CUSTOMIZED_KEY: THRESHOLDS_CUSTOMIZED_KEY,
    DEFAULT_PLOT_WINDOW_MIN: DEFAULT_PLOT_WINDOW_MIN,
    DEFAULT_PLOT_DYNAMIC_MAX: DEFAULT_PLOT_DYNAMIC_MAX,
    DEFAULT_PLOT_DYNAMIC_MIN: DEFAULT_PLOT_DYNAMIC_MIN,
    DEFAULT_THEME_CONFIG: DEFAULT_THEME_CONFIG,
    DEFAULT_WEATHER_UNIT: DEFAULT_WEATHER_UNIT,
    CGM_FRESH_HOLD_SEC: CGM_FRESH_HOLD_SEC,
    DEXCOM_STATUS: DEXCOM_STATUS,
    WEATHER_STATUS: WEATHER_STATUS,
    THEME_MODE: THEME_MODE,
    READY_DEFER_MS: READY_DEFER_MS,
    READY_REPLY_STALE_SEC: READY_REPLY_STALE_SEC,
    READY_WEATHER_FRESH_MS: READY_WEATHER_FRESH_MS,
    READY_WEATHER_OVERNIGHT_FRESH_MS: READY_WEATHER_OVERNIGHT_FRESH_MS,
    DELTA_HISTORY_MAGIC: DELTA_HISTORY_MAGIC,
    GlucosePluginAdapter: GlucosePluginAdapter,
    WeatherPluginAdapter: WeatherPluginAdapter,
    PluginDiscoveryService: PluginDiscoveryService,
    coerceStrictInt: coerceStrictInt,
    coerceStrictBool: coerceStrictBool,
    migrateLegacyPlotMax: migrateLegacyPlotMax,
    normalizeWeatherUnitPref: normalizeWeatherUnitPref,
    loadStoredWeatherUnit: loadStoredWeatherUnit,
    loadStoredGlucoseUnit: loadStoredGlucoseUnit,
    glucoseUnitToWire: glucoseUnitToWire,
    isThresholdsCustomized: isThresholdsCustomized,
    normalizePlotWindowMinutes: normalizePlotWindowMinutes,
    loadStoredPlotWindowMin: loadStoredPlotWindowMin,
    loadStoredPlotDynamicMax: loadStoredPlotDynamicMax,
    loadStoredPlotDynamicMin: loadStoredPlotDynamicMin,
    validateAndNormalizeThemeConfig: validateAndNormalizeThemeConfig,
    loadStoredThemeConfig: loadStoredThemeConfig,
    isValidThresholds: isValidThresholds,
    validateAndNormalizeThresholds: validateAndNormalizeThresholds,
    loadStoredThresholds: loadStoredThresholds,
    thresholdsToAppMessage: thresholdsToAppMessage,
    settingsSignature: settingsSignature,
    settingsToAppMessage: settingsToAppMessage,
    parseDexcomTrend: glucoseModule.parseDexcomTrend,
    parsePluginTrend: glucoseModule.parsePluginTrend,
    parseGlucoseUnit: glucoseModule.parseGlucoseUnit,
    convertGlucoseToMgDl: glucoseModule.convertGlucoseToMgDl,
    resampleGlucoseSeries: glucoseModule.resampleGlucoseSeries,
    parseGlucosePluginEnvelope: glucoseModule.parseGlucosePluginEnvelope,
    enforceInt32Payload: glucoseModule.enforceInt32Payload,
    computeDexcomDisplayShift: glucoseModule.computeDexcomDisplayShift,
    resolveHistoryBinCount: glucoseModule.resolveHistoryBinCount,
    classifyDeltaReadings: classifyDeltaReadings,
    buildDexcomHistoryBytes: glucoseModule.buildDexcomHistoryBytes,
    buildDexcomHistoryBytesFromSorted: glucoseModule.buildDexcomHistoryBytesFromSorted,
    buildDexcomDeltaHistoryBytes: glucoseModule.buildDexcomDeltaHistoryBytes,
    isDeltaFetchEligible: isDeltaFetchEligible,
    isWeatherDue: isWeatherDue,
    mapWeatherConditionToWmo: weatherModule.mapWeatherConditionToWmo,
    parseWeatherPluginEnvelope: weatherModule.parseWeatherPluginEnvelope,
    parseTempUnitPreference: weatherModule.parseTempUnitPreference,
    classifyPlugins: discoveryModule.classifyPlugins,
    canCoalesceAppMessage: canCoalesceAppMessage,
    mergeAppMessageDicts: mergeAppMessageDicts,
    createAppMessageQueue: createAppMessageQueue,
    processClaySettings: processClaySettings,
    dispatchDataRequest: dispatchDataRequest,
    dexcomStatusToName: dexcomStatusToName,
    loadStoredDexcomStatus: loadStoredDexcomStatus
  };
}
