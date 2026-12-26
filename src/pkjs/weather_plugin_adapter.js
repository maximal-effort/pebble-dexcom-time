'use strict';

// Generic one-shot Weather Plugin Adapter.
// ZERO persistent subscriptions to weather/location or preferences/units.
// Every read subscribes, unsubscribes immediately on first onData/onError/1500ms timeout,
// and settles exactly once.

var WEATHER_STATUS = {
  OK: 0,
  SYNC: 1,
  NET_ERR: 2,
  DISABLED: 3
};

var WEATHER_TIMEOUT_MS = 1500;
var PREF_UNITS_TIMEOUT_MS = 1500;
var PERMISSION_DENIED_DAY_MS = 30 * 60 * 1000;
var PERMISSION_DENIED_NIGHT_MS = 2 * 60 * 60 * 1000;
var PERMISSION_DENIED_STORAGE_KEY = 'WEATHER_PERMISSION_DENIED_UNTIL_MS';
var PREF_TEMP_UNIT_CACHE_KEY = 'PREF_TEMP_UNIT_CACHE';
var PREF_TEMP_UNIT_ATTEMPT_KEY = 'PREF_TEMP_UNIT_LAST_ATTEMPT_MS';
var PREF_TEMP_UNIT_TTL_MS = 24 * 60 * 60 * 1000;
var WEATHER_PROPERTIES = [
  'temperature',
  'high',
  'low',
  'condition',
  'condition_code',
  'is_day',
  'sunrise',
  'sunset'
];
var INT32_MIN = -2147483648;
var INT32_MAX = 2147483647;

function isFiniteNumber(val) {
  return typeof val === 'number' && isFinite(val);
}

function normalizeZero(n) {
  return n === 0 ? 0 : n;
}

function isValidInt32(val) {
  return isFiniteNumber(val) && Math.floor(val) === val && val >= INT32_MIN && val <= INT32_MAX;
}

function normalizeTempUnit(rawUnit) {
  if (typeof rawUnit !== 'string') {
    return null;
  }
  var u = rawUnit.replace(/^\s+|\s+$/g, '').toLowerCase();
  if (u === 'c' || u === '°c' || u === 'degc' || u === 'celsius' || u === 'metric') {
    return 'c';
  }
  if (u === 'f' || u === '°f' || u === 'degf' || u === 'fahrenheit' || u === 'imperial') {
    return 'f';
  }
  return null;
}

function normalizeSourceTempUnit(rawUnit) {
  var pref = normalizeTempUnit(rawUnit);
  if (pref) {
    return pref;
  }
  if (typeof rawUnit !== 'string') {
    return null;
  }
  var u = rawUnit.replace(/^\s+|\s+$/g, '').toLowerCase();
  if (u === 'k' || u === '°k' || u === 'degk' || u === 'kelvin') {
    return 'k';
  }
  return null;
}

function extractProp(props, names) {
  if (!props || typeof props !== 'object') {
    return undefined;
  }
  for (var i = 0; i < names.length; i++) {
    if (Object.prototype.hasOwnProperty.call(props, names[i]) &&
        props[names[i]] !== undefined &&
        props[names[i]] !== null) {
      return props[names[i]];
    }
  }
  return undefined;
}

function extractNumericProp(prop) {
  if (isFiniteNumber(prop)) {
    return { val: prop, unit: null };
  }
  if (!prop || typeof prop !== 'object') {
    return null;
  }
  if (prop.numericValue && typeof prop.numericValue === 'object') {
    if (isFiniteNumber(prop.numericValue.value)) {
      return {
        val: prop.numericValue.value,
        unit: typeof prop.numericValue.unit === 'string' ? prop.numericValue.unit : null
      };
    }
    return null;
  }
  if (isFiniteNumber(prop.value)) {
    return {
      val: prop.value,
      unit: typeof prop.unit === 'string' ? prop.unit : null
    };
  }
  return null;
}

function extractTextProp(prop) {
  if (typeof prop === 'string') {
    return prop;
  }
  if (isFiniteNumber(prop)) {
    return String(prop);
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
  if (isFiniteNumber(prop.value)) {
    return String(prop.value);
  }
  if (prop.numericValue && typeof prop.numericValue === 'object' && isFiniteNumber(prop.numericValue.value)) {
    return String(prop.numericValue.value);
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
  if (raw === null || raw <= 0) {
    return null;
  }
  if (raw > 1e12) {
    return Math.floor(raw / 1000);
  }
  return Math.floor(raw);
}

function extractBoolishProp(prop) {
  var raw = prop;
  if (prop && typeof prop === 'object') {
    if (prop.shortText && typeof prop.shortText === 'object' && prop.shortText.text !== undefined) {
      raw = prop.shortText.text;
    } else if (prop.numericValue && typeof prop.numericValue === 'object' && prop.numericValue.value !== undefined) {
      raw = prop.numericValue.value;
    } else if (prop.value !== undefined) {
      raw = prop.value;
    } else if (prop.text !== undefined) {
      raw = prop.text;
    }
  }
  if (raw === true || raw === 1 || raw === '1' || raw === 'true') {
    return 1;
  }
  if (raw === false || raw === 0 || raw === '0' || raw === 'false') {
    return 0;
  }
  if (typeof raw === 'string') {
    var lower = raw.replace(/^\s+|\s+$/g, '').toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'day') return 1;
    if (lower === 'false' || lower === '0' || lower === 'night') return 0;
  }
  return null;
}

function matchConditionStringToWmo(rawStr) {
  if (typeof rawStr !== 'string') {
    return null;
  }
  var trimmed = rawStr.replace(/^\s+|\s+$/g, '');
  if (!trimmed) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    var code = parseInt(trimmed, 10);
    if (isFinite(code) && code >= 0 && code <= 99) {
      return normalizeZero(code);
    }
  }
  var c = trimmed.toLowerCase().replace(/[_\-+/]+/g, ' ').replace(/\s+/g, ' ');

  // 1. Hail / thunderstorm + hail (96)
  if (c.indexOf('hail') !== -1) {
    return 96;
  }
  // 2. Sleet / freezing rain / wintry mix / rain and snow (66) - before generic rain & snow
  if (c.indexOf('sleet') !== -1 || c.indexOf('freezing') !== -1 ||
      c.indexOf('ice pellet') !== -1 || c.indexOf('wintry mix') !== -1 ||
      c.indexOf('rain and snow') !== -1 || c.indexOf('snow and rain') !== -1 ||
      c.indexOf('rain snow') !== -1 || c.indexOf('snow rain') !== -1) {
    return 66;
  }
  // 3. Snow / flurries / blizzard (71) - before generic storm (e.g. snowstorm)
  if (c.indexOf('snow') !== -1 || c.indexOf('flurr') !== -1 || c.indexOf('blizzard') !== -1) {
    return 71;
  }
  // 4. Thunderstorm / storm (95)
  if (c.indexOf('thunder') !== -1 || c.indexOf('lightning') !== -1 ||
      c.indexOf('tstorm') !== -1 || c.indexOf('storm') !== -1) {
    return 95;
  }
  // 5. Drizzle / light rain / shower (53) - before generic rain
  if (c.indexOf('drizzle') !== -1 || c.indexOf('light rain') !== -1 ||
      c.indexOf('shower') !== -1 || c.indexOf('sprinkle') !== -1) {
    return 53;
  }
  // 6. Rain / heavy rain / downpour (61)
  if (c.indexOf('rain') !== -1 || c.indexOf('pour') !== -1) {
    return 61;
  }
  // 7. Fog / mist / haze (45)
  if (c.indexOf('fog') !== -1 || c.indexOf('mist') !== -1 ||
      c.indexOf('haze') !== -1 || c.indexOf('smoke') !== -1) {
    return 45;
  }
  // 8. Partly cloudy / mostly cloudy (2) - before generic cloud and clear/sun
  if (c.indexOf('partly') !== -1 || c.indexOf('mostly cloudy') !== -1 ||
      c.indexOf('mostly clear') !== -1 || c.indexOf('mostly sunny') !== -1 ||
      c.indexOf('few cloud') !== -1 || c.indexOf('scattered cloud') !== -1 ||
      c.indexOf('broken cloud') !== -1 || c.indexOf('fair') !== -1) {
    return 2;
  }
  // 9. Cloudy / overcast (3)
  if (c.indexOf('overcast') !== -1 || c.indexOf('cloud') !== -1) {
    return 3;
  }
  // 10. Clear / sun (0)
  if (c.indexOf('clear') !== -1 || c.indexOf('sun') !== -1) {
    return 0;
  }
  return null;
}

function hasNonEmptyCondition(val) {
  if (isFiniteNumber(val)) {
    return true;
  }
  if (typeof val === 'string') {
    return val.replace(/^\s+|\s+$/g, '').length > 0;
  }
  return false;
}

// Map both condition_code.shortText.text AND condition.shortText.text to all 9
// vector icon families in src/c/display/weather_icons.c.
function mapWeatherConditionToWmo(conditionCode, conditionText) {
  var codeWmo = isFiniteNumber(conditionCode)
    ? normalizeZero(Math.round(conditionCode))
    : matchConditionStringToWmo(conditionCode);
  var textWmo = isFiniteNumber(conditionText)
    ? normalizeZero(Math.round(conditionText))
    : matchConditionStringToWmo(conditionText);

  if (codeWmo !== null && textWmo !== null) {
    // Prefer more specific severity when conditionText clarifies hail, drizzle/light rain, or sleet
    if (codeWmo === 95 && textWmo === 96) {
      return 96;
    }
    if (codeWmo === 61 && (textWmo === 53 || textWmo === 66)) {
      return textWmo;
    }
    return codeWmo;
  }
  if (codeWmo !== null) {
    return codeWmo;
  }
  if (textWmo !== null) {
    return textWmo;
  }
  if (hasNonEmptyCondition(conditionCode) || hasNonEmptyCondition(conditionText)) {
    return 2;
  }
  return 0;
}

function isClearNightCondition(rawStr) {
  if (typeof rawStr !== 'string') {
    return false;
  }
  var c = rawStr.replace(/^\s+|\s+$/g, '').toLowerCase().replace(/[_\-+]+/g, ' ').replace(/\s+/g, ' ');
  return c.indexOf('clear night') !== -1;
}

function resolveIsDay(props, nowMs) {
  var nowSec = Math.floor(nowMs / 1000);
  var sunriseSec = extractTimestampSec(extractProp(props, ['sunrise']));
  var sunsetSec = extractTimestampSec(extractProp(props, ['sunset']));

  if (sunriseSec !== null && sunsetSec !== null && sunriseSec < sunsetSec) {
    return (nowSec >= sunriseSec && nowSec < sunsetSec) ? 1 : 0;
  }

  var explicitIsDay = extractBoolishProp(extractProp(props, ['is_day', 'isDay']));
  if (explicitIsDay !== null) {
    return explicitIsDay;
  }

  var condCode = extractTextProp(extractProp(props, ['condition_code', 'weatherCode']));
  var condText = extractTextProp(extractProp(props, ['condition']));
  if (isClearNightCondition(condCode) || isClearNightCondition(condText)) {
    return 0;
  }

  var hour = new Date(nowMs).getHours();
  return (hour >= 6 && hour < 20) ? 1 : 0;
}

function convertTemp(val, srcUnit, targetUnit) {
  if (srcUnit === 'k') {
    var celsius = val - 273.15;
    return targetUnit === 'f' ? (celsius * 9 / 5 + 32) : celsius;
  }
  if (srcUnit === 'c' && targetUnit === 'f') {
    return val * 9 / 5 + 32;
  }
  if (srcUnit === 'f' && targetUnit === 'c') {
    return (val - 32) * 5 / 9;
  }
  return val;
}

function unpackEnvelopeProps(envelope) {
  if (!envelope || typeof envelope !== 'object') {
    return null;
  }
  if (Array.isArray(envelope.instances)) {
    if (envelope.instances.length === 0) {
      return null;
    }
    var inst = envelope.instances[0];
    if (inst && typeof inst === 'object' && inst.properties && typeof inst.properties === 'object') {
      return inst.properties;
    }
    return null;
  }
  if (envelope.properties && typeof envelope.properties === 'object') {
    return envelope.properties;
  }
  return envelope;
}

function isPhysicalTempValid(val, unit) {
  if (!isFiniteNumber(val)) {
    return false;
  }
  if (unit === 'c') {
    return val >= -130 && val <= 180;
  }
  return val >= -200 && val <= 350;
}

function parseWeatherPluginEnvelope(envelope, targetUnit, nowMsOptional) {
  var props = unpackEnvelopeProps(envelope);
  if (!props) {
    return { ok: false, payload: { WEATHER_STATUS: WEATHER_STATUS.NET_ERR } };
  }

  var tempObj = extractNumericProp(extractProp(props, ['temperature']));
  if (!tempObj || !isFiniteNumber(tempObj.val)) {
    return { ok: false, payload: { WEATHER_STATUS: WEATHER_STATUS.NET_ERR } };
  }

  var resolvedTarget = (targetUnit === 'c') ? 'c' : 'f';
  var rawTempUnit = tempObj.unit || props.unit || (envelope && envelope.unit);
  var hasExplicitTempUnit = typeof rawTempUnit === 'string' && rawTempUnit.replace(/^\s+|\s+$/g, '').length > 0;
  var tempUnit = normalizeSourceTempUnit(rawTempUnit);
  if (hasExplicitTempUnit && !tempUnit) {
    return { ok: false, payload: { WEATHER_STATUS: WEATHER_STATUS.NET_ERR } };
  }
  if (!tempUnit) {
    tempUnit = resolvedTarget;
  }

  var highObj = extractNumericProp(extractProp(props, ['high', 'daily_high', 'maxTemperature']));
  var lowObj = extractNumericProp(extractProp(props, ['low', 'daily_low', 'minTemperature']));

  var tempConv = convertTemp(tempObj.val, tempUnit, resolvedTarget);
  if (!isPhysicalTempValid(tempConv, resolvedTarget)) {
    return { ok: false, payload: { WEATHER_STATUS: WEATHER_STATUS.NET_ERR } };
  }
  var tempVal = normalizeZero(Math.round(tempConv));
  var highVal = -999;
  var lowVal = -999;
  if (highObj && isFiniteNumber(highObj.val)) {
    var hasExplicitHighUnit = typeof highObj.unit === 'string' && highObj.unit.replace(/^\s+|\s+$/g, '').length > 0;
    var highUnit = normalizeSourceTempUnit(highObj.unit);
    if (!hasExplicitHighUnit || highUnit) {
      var highConv = convertTemp(highObj.val, highUnit || tempUnit, resolvedTarget);
      if (isPhysicalTempValid(highConv, resolvedTarget)) {
        highVal = normalizeZero(Math.round(highConv));
      }
    }
  }
  if (lowObj && isFiniteNumber(lowObj.val)) {
    var hasExplicitLowUnit = typeof lowObj.unit === 'string' && lowObj.unit.replace(/^\s+|\s+$/g, '').length > 0;
    var lowUnit = normalizeSourceTempUnit(lowObj.unit);
    if (!hasExplicitLowUnit || lowUnit) {
      var lowConv = convertTemp(lowObj.val, lowUnit || tempUnit, resolvedTarget);
      if (isPhysicalTempValid(lowConv, resolvedTarget)) {
        lowVal = normalizeZero(Math.round(lowConv));
      }
    }
  }

  var condCode = extractTextProp(extractProp(props, ['condition_code', 'weatherCode']));
  var condText = extractTextProp(extractProp(props, ['condition']));
  var iconCode = mapWeatherConditionToWmo(condCode, condText);

  var nowMs = isFiniteNumber(nowMsOptional) ? nowMsOptional : Date.now();
  var isDayVal = resolveIsDay(props, nowMs);

  if (!isValidInt32(tempVal) || !isValidInt32(iconCode) || !isValidInt32(isDayVal) ||
      !isValidInt32(highVal) || !isValidInt32(lowVal)) {
    return { ok: false, payload: { WEATHER_STATUS: WEATHER_STATUS.NET_ERR } };
  }

  return {
    ok: true,
    payload: {
      WEATHER_TEMP: tempVal,
      WEATHER_ICON: iconCode,
      WEATHER_IS_DAY: isDayVal,
      WEATHER_MAX_TEMP: highVal,
      WEATHER_MIN_TEMP: lowVal,
      WEATHER_STATUS: WEATHER_STATUS.OK
    }
  };
}

function parseTempUnitPreference(envelope) {
  var props = unpackEnvelopeProps(envelope);
  if (!props) {
    return null;
  }
  var prop = extractProp(props, ['temperature', 'temperature_unit', 'temp', 'unit', 'units', 'system']);
  var text = extractTextProp(prop);
  return normalizeTempUnit(text);
}

function WeatherPluginAdapter(options) {
  var opts = options || {};
  this._pebble = opts.pebble || (typeof Pebble !== 'undefined' ? Pebble : null);
  this._storage = opts.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  this._nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : function () { return Date.now(); };
  this._timeoutMs = isFiniteNumber(opts.timeoutMs) ? opts.timeoutMs : WEATHER_TIMEOUT_MS;
  this.permissionDeniedUntilMs = this._readStoredMs(PERMISSION_DENIED_STORAGE_KEY);
  this._lastPrefAttemptMs = this._readStoredMs(PREF_TEMP_UNIT_ATTEMPT_KEY);
  this._prefInFlightCallbacks = null;
  this._activeOneShots = [];
  this._lastStatus = 'sync';
  this._lastPluginUuid = null;
}

WeatherPluginAdapter.prototype._readStoredMs = function (key) {
  if (!this._storage || typeof this._storage.getItem !== 'function') {
    return 0;
  }
  try {
    var raw = this._storage.getItem(key);
    var parsed = raw ? parseInt(raw, 10) : 0;
    return (isFiniteNumber(parsed) && parsed > 0) ? parsed : 0;
  } catch (err) {
    return 0;
  }
};

WeatherPluginAdapter.prototype._writeStoredMs = function (key, val) {
  if (!this._storage || typeof this._storage.setItem !== 'function') {
    return;
  }
  try {
    this._storage.setItem(key, String(Math.floor(val)));
  } catch (err) {
    // Ignore storage quota errors
  }
};

WeatherPluginAdapter.prototype.getStatusSummary = function () {
  return {
    status: this._lastStatus,
    pluginUuid: this._lastPluginUuid
  };
};

WeatherPluginAdapter.prototype._nowMs = function () {
  return this._nowFn();
};

WeatherPluginAdapter.prototype.isPermissionDenied = function (nowMsOptional) {
  var nowMs = isFiniteNumber(nowMsOptional) ? nowMsOptional : this._nowMs();
  var rem = this.permissionDeniedUntilMs - nowMs;
  if (rem > 0 && rem <= PERMISSION_DENIED_NIGHT_MS) {
    return true;
  }
  if (this.permissionDeniedUntilMs > 0) {
    this.permissionDeniedUntilMs = 0;
    this._writeStoredMs(PERMISSION_DENIED_STORAGE_KEY, 0);
  }
  return false;
};

WeatherPluginAdapter.prototype._recordPermissionDenied = function (nowMs) {
  var hour = new Date(nowMs).getHours();
  var cooldownMs = (hour >= 0 && hour < 6) ? PERMISSION_DENIED_NIGHT_MS : PERMISSION_DENIED_DAY_MS;
  this.permissionDeniedUntilMs = nowMs + cooldownMs;
  this._writeStoredMs(PERMISSION_DENIED_STORAGE_KEY, this.permissionDeniedUntilMs);
};

WeatherPluginAdapter.prototype.clearPermissionDenied = function () {
  this.permissionDeniedUntilMs = 0;
  if (this._storage && typeof this._storage.removeItem === 'function') {
    try {
      this._storage.removeItem(PERMISSION_DENIED_STORAGE_KEY);
    } catch (err) {
      // Ignore storage errors
    }
  } else {
    this._writeStoredMs(PERMISSION_DENIED_STORAGE_KEY, 0);
  }
};

WeatherPluginAdapter.prototype._readCachedTempUnit = function () {
  if (!this._storage || typeof this._storage.getItem !== 'function') {
    return null;
  }
  var raw = null;
  try {
    raw = this._storage.getItem(PREF_TEMP_UNIT_CACHE_KEY);
  } catch (err) {
    return null;
  }
  if (!raw) {
    return null;
  }
  if (raw === 'f' || raw === 'c') {
    return { unit: raw, ts: 0 };
  }
  try {
    var parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && (parsed.unit === 'f' || parsed.unit === 'c')) {
      return {
        unit: parsed.unit,
        ts: isFiniteNumber(parsed.ts) ? parsed.ts : 0
      };
    }
  } catch (err) {
    return null;
  }
  return null;
};

WeatherPluginAdapter.prototype._writeCachedTempUnit = function (unit, nowMs) {
  if (!this._storage || typeof this._storage.setItem !== 'function') {
    return;
  }
  if (unit !== 'f' && unit !== 'c') {
    return;
  }
  try {
    this._storage.setItem(PREF_TEMP_UNIT_CACHE_KEY, JSON.stringify({ unit: unit, ts: nowMs }));
  } catch (err) {
    // Ignore storage quota errors
  }
};

WeatherPluginAdapter.prototype._runOneShotSub = function (requestSpec, timeoutMs, onRawData, onRawFail) {
  var self = this;
  var settled = false;
  var sub = null;
  var pendingUnsub = false;
  var timer = null;

  var entry = {
    cancel: function () {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
    }
  };
  this._activeOneShots.push(entry);

  function detachEntry() {
    var idx = self._activeOneShots.indexOf(entry);
    if (idx !== -1) {
      self._activeOneShots.splice(idx, 1);
    }
  }

  function cleanup() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    detachEntry();
    if (sub && typeof sub.unsubscribe === 'function') {
      var handle = sub;
      sub = null;
      try {
        handle.unsubscribe();
      } catch (err) {
        // Ignore unsubscribe error
      }
    } else {
      pendingUnsub = true;
    }
  }

  function finishData(data) {
    if (settled) {
      return;
    }
    settled = true;
    cleanup();
    onRawData(data);
  }

  function finishFail(err) {
    if (settled) {
      return;
    }
    settled = true;
    cleanup();
    onRawFail(err);
  }

  if (!this._pebble || typeof this._pebble.subscribeToSource !== 'function') {
    finishFail({ code: 'PLUGIN_UNAVAILABLE' });
    return;
  }

  timer = setTimeout(function () {
    finishFail({ code: 'TIMEOUT' });
  }, timeoutMs);
  if (timer && typeof timer.unref === 'function') {
    timer.unref();
  }

  try {
    sub = this._pebble.subscribeToSource({
      category: requestSpec.category,
      item: requestSpec.item,
      properties: requestSpec.properties,
      onData: finishData,
      onError: finishFail
    });
    if (pendingUnsub && sub && typeof sub.unsubscribe === 'function') {
      var h = sub;
      sub = null;
      try {
        h.unsubscribe();
      } catch (err) {
        // Ignore unsubscribe error
      }
    }
  } catch (err) {
    finishFail(err);
  }
};

// One-shot 1500ms-bounded read of preferences/units, cached in localStorage for 24h.
WeatherPluginAdapter.prototype.refreshPreferredTempUnit = function (force, onDone) {
  var self = this;
  var nowMs = this._nowMs();
  var cached = this._readCachedTempUnit();
  var fallbackUnit = (cached && (cached.unit === 'f' || cached.unit === 'c')) ? cached.unit : 'f';

  var done = function (unit) {
    if (typeof onDone === 'function') {
      onDone(unit);
    }
  };

  if (this._prefInFlightCallbacks !== null) {
    this._prefInFlightCallbacks.push(done);
    return;
  }

  if (!force) {
    if (cached && cached.ts > 0 && (nowMs - cached.ts) >= 0 && (nowMs - cached.ts) < PREF_TEMP_UNIT_TTL_MS) {
      done(cached.unit);
      return;
    }
    if (this._lastPrefAttemptMs > 0 && (nowMs - this._lastPrefAttemptMs) >= 0 &&
        (nowMs - this._lastPrefAttemptMs) < PREF_TEMP_UNIT_TTL_MS) {
      done(fallbackUnit);
      return;
    }
  }

  if (!this._pebble || typeof this._pebble.subscribeToSource !== 'function') {
    done(fallbackUnit);
    return;
  }

  this._lastPrefAttemptMs = nowMs;
  this._writeStoredMs(PREF_TEMP_UNIT_ATTEMPT_KEY, nowMs);
  this._prefInFlightCallbacks = [done];

  var flushPrefCallbacks = function (resolvedUnit) {
    var cbs = self._prefInFlightCallbacks || [];
    self._prefInFlightCallbacks = null;
    for (var i = 0; i < cbs.length; i++) {
      cbs[i](resolvedUnit);
    }
  };

  this._runOneShotSub(
    {
      category: 'preferences',
      item: 'units',
      properties: ['temperature']
    },
    PREF_UNITS_TIMEOUT_MS,
    function (envelope) {
      var unit = parseTempUnitPreference(envelope);
      var resolved = unit || fallbackUnit;
      self._writeCachedTempUnit(resolved, self._nowMs());
      flushPrefCallbacks(resolved);
    },
    function () {
      flushPrefCallbacks(fallbackUnit);
    }
  );
};

WeatherPluginAdapter.prototype.fetchWeatherOneShot = function (unitPref, onDone) {
  var self = this;
  var doneCalled = false;
  var settleOnce = function (payload) {
    if (doneCalled) {
      return;
    }
    doneCalled = true;
    if (typeof onDone === 'function') {
      onDone(payload);
    }
  };

  var nowMs = this._nowMs();
  if (this.isPermissionDenied(nowMs)) {
    this._lastStatus = 'permission_denied';
    settleOnce({ WEATHER_STATUS: WEATHER_STATUS.DISABLED });
    return;
  }

  if (!this._pebble || typeof this._pebble.subscribeToSource !== 'function') {
    this._lastStatus = 'plugin_unavailable';
    this._recordPermissionDenied(nowMs);
    settleOnce({ WEATHER_STATUS: WEATHER_STATUS.DISABLED });
    return;
  }

  var runWeatherFetch = function (resolvedUnit) {
    self._runOneShotSub(
      {
        category: 'weather',
        item: 'location',
        properties: WEATHER_PROPERTIES.slice()
      },
      self._timeoutMs,
      function (envelope) {
        if (envelope && typeof envelope === 'object' && typeof envelope.pluginUuid === 'string' && envelope.pluginUuid) {
          self._lastPluginUuid = envelope.pluginUuid;
        }
        var parsed = parseWeatherPluginEnvelope(envelope, resolvedUnit, self._nowMs());
        self._lastStatus = parsed.ok ? 'ok' : 'net_err';
        settleOnce(parsed.payload);
      },
      function (err) {
        var errCode = (err && typeof err.code === 'string') ? err.code.toUpperCase() : '';
        if (errCode === 'PERMISSION_DENIED') {
          self._lastStatus = 'permission_denied';
          self._recordPermissionDenied(self._nowMs());
          settleOnce({ WEATHER_STATUS: WEATHER_STATUS.DISABLED });
          return;
        }
        if (errCode === 'PLUGIN_UNAVAILABLE') {
          self._lastStatus = 'plugin_unavailable';
          self._recordPermissionDenied(self._nowMs());
          settleOnce({ WEATHER_STATUS: WEATHER_STATUS.DISABLED });
          return;
        }
        self._lastStatus = 'net_err';
        settleOnce({ WEATHER_STATUS: WEATHER_STATUS.NET_ERR });
      }
    );
  };

  if (unitPref === 'f' || unitPref === 'c') {
    runWeatherFetch(unitPref);
    return;
  }

  // 'auto' (or omitted): resolve via 24h localStorage cache, refreshing via one-shot preferences/units if stale
  this.refreshPreferredTempUnit(false, runWeatherFetch);
};

WeatherPluginAdapter.prototype.dispose = function () {
  this._prefInFlightCallbacks = null;
  while (this._activeOneShots.length > 0) {
    var entry = this._activeOneShots.pop();
    entry.cancel();
  }
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    WeatherPluginAdapter: WeatherPluginAdapter,
    WEATHER_STATUS: WEATHER_STATUS,
    WEATHER_TIMEOUT_MS: WEATHER_TIMEOUT_MS,
    PREF_UNITS_TIMEOUT_MS: PREF_UNITS_TIMEOUT_MS,
    PERMISSION_DENIED_DAY_MS: PERMISSION_DENIED_DAY_MS,
    PERMISSION_DENIED_NIGHT_MS: PERMISSION_DENIED_NIGHT_MS,
    PREF_TEMP_UNIT_CACHE_KEY: PREF_TEMP_UNIT_CACHE_KEY,
    PREF_TEMP_UNIT_TTL_MS: PREF_TEMP_UNIT_TTL_MS,
    WEATHER_PROPERTIES: WEATHER_PROPERTIES,
    normalizeTempUnit: normalizeTempUnit,
    mapWeatherConditionToWmo: mapWeatherConditionToWmo,
    resolveIsDay: resolveIsDay,
    parseWeatherPluginEnvelope: parseWeatherPluginEnvelope,
    parseTempUnitPreference: parseTempUnitPreference
  };
}
