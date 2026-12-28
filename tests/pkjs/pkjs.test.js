'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const INDEX_PATH = path.resolve(__dirname, '../../src/pkjs/index.js');
const GLUCOSE_PATH = path.resolve(__dirname, '../../src/pkjs/glucose_plugin_adapter.js');
const WEATHER_PATH = path.resolve(__dirname, '../../src/pkjs/weather_plugin_adapter.js');
const DISCOVERY_PATH = path.resolve(__dirname, '../../src/pkjs/plugin_discovery_service.js');
const SETTINGS_LOGIC_PATH = path.resolve(__dirname, '../../src/pkjs/settings_logic.js');
const SETTINGS_HTML_PATH = path.resolve(__dirname, '../../src/pkjs/settings_html.js');
const CONFIG_HTML_PATH = path.resolve(__dirname, '../../src/pkjs/config.html');
const PKG_PATH = path.resolve(__dirname, '../../package.json');

const glucoseMod = require(GLUCOSE_PATH);
const weatherMod = require(WEATHER_PATH);
const discoveryMod = require(DISCOVERY_PATH);
const settingsLogicMod = require(SETTINGS_LOGIC_PATH);

const {
  GlucosePluginAdapter,
  DEXCOM_PLUGIN_UUID,
  DEXCOM_PLUGIN_NAME,
  DEXCOM_STATUS,
  LOW_SENTINEL,
  HIGH_SENTINEL,
  MIN_VALID_TS,
  MAX_FUTURE_SKEW_SEC,
  SNAPSHOT_TIMEOUT_MS,
  ERROR_RETRY_BASE_MS,
  ERROR_RETRY_MAX_ATTEMPTS,
  MISSING_BIN_SENTINEL,
  DELTA_HISTORY_MAGIC,
  PHASE_ANCHOR_OFFSET_SEC,
  LAG_FALLBACK_OFFSET_SEC,
  LAG_ABSORB_MAX_AGE_SEC,
  LAG_ABSORB_DELAY_MS,
  parseGlucoseUnit,
  convertGlucoseToMgDl,
  parseDexcomTrend,
  resampleGlucoseSeries,
  parseGlucosePluginEnvelope,
  enforceInt32Payload,
  buildDexcomHistoryBytes,
  buildDexcomDeltaHistoryBytes,
  mapPluginErrorToStatus
} = glucoseMod;

const {
  WeatherPluginAdapter,
  WEATHER_STATUS,
  WEATHER_TIMEOUT_MS,
  PERMISSION_DENIED_DAY_MS,
  PERMISSION_DENIED_NIGHT_MS,
  PREF_TEMP_UNIT_CACHE_KEY,
  PREF_TEMP_UNIT_TTL_MS,
  WEATHER_PROPERTIES,
  mapWeatherConditionToWmo,
  resolveIsDay,
  parseWeatherPluginEnvelope,
  parseTempUnitPreference
} = weatherMod;

const { PluginDiscoveryService, classifyPlugins } = discoveryMod;

const BASE_NOW_MS = new Date(2026, 5, 15, 14, 0, 0).getTime(); // 2026-06-15 14:00 local (daytime)
const BASE_NOW_SEC = Math.floor(BASE_NOW_MS / 1000);
const NIGHT_NOW_MS = new Date(2026, 5, 15, 2, 0, 0).getTime(); // 2026-06-15 02:00 local (overnight)

function createStorage(initial = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [String(k), String(v)]));
  return {
    getItem(k) { return store.has(String(k)) ? store.get(String(k)) : null; },
    setItem(k, v) { store.set(String(k), String(v)); },
    removeItem(k) { store.delete(String(k)); },
    clear() { store.clear(); },
    _dump() { return Object.fromEntries(store.entries()); }
  };
}

function createVirtualClock(startMs = BASE_NOW_MS) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map();

  const origDateNow = Date.now;
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;

  function install() {
    Date.now = () => nowMs;
    global.setTimeout = (fn, delay = 0, ...args) => {
      const id = nextId++;
      const ms = Math.max(0, Number(delay) || 0);
      timers.set(id, { id, fn, args, due: nowMs + ms });
      return {
        id,
        unref() { return this; },
        ref() { return this; }
      };
    };
    global.clearTimeout = (handle) => {
      if (handle && typeof handle === 'object' && handle.id !== undefined) {
        timers.delete(handle.id);
      } else {
        timers.delete(handle);
      }
    };
  }

  function advanceBy(ms) {
    const target = nowMs + ms;
    let guard = 0;
    while (true) {
      let earliest = null;
      for (const entry of timers.values()) {
        if (entry.due <= target && (!earliest || entry.due < earliest.due || (entry.due === earliest.due && entry.id < earliest.id))) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      if (++guard > 5000) throw new Error('Virtual clock runaway timer loop');
      timers.delete(earliest.id);
      nowMs = earliest.due;
      earliest.fn(...earliest.args);
    }
    nowMs = target;
  }

  function restore() {
    timers.clear();
    Date.now = origDateNow;
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
  }

  return {
    nowMs: () => nowMs,
    nowSec: () => Math.floor(nowMs / 1000),
    setNowMs: (ms) => { nowMs = ms; },
    pendingCount: () => timers.size,
    install,
    advanceBy,
    restore
  };
}

function createForbiddenApiGuards() {
  const counts = {
    xhr: 0,
    fetch: 0,
    geo: 0,
    invokeAction: 0
  };
  const origXHR = global.XMLHttpRequest;
  const origFetch = global.fetch;
  const origNavigatorDesc = Object.getOwnPropertyDescriptor(global, 'navigator');

  global.XMLHttpRequest = class ForbiddenXHR {
    constructor() {
      counts.xhr += 1;
      throw new Error('XMLHttpRequest is forbidden');
    }
  };
  global.fetch = () => {
    counts.fetch += 1;
    throw new Error('fetch is forbidden');
  };
  Object.defineProperty(global, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      language: 'en-US',
      geolocation: {
        getCurrentPosition() {
          counts.geo += 1;
          throw new Error('navigator.geolocation is forbidden');
        },
        watchPosition() {
          counts.geo += 1;
          throw new Error('navigator.geolocation is forbidden');
        }
      }
    }
  });

  function assertZero() {
    assert.equal(counts.xhr, 0, 'Expected zero XMLHttpRequest calls');
    assert.equal(counts.fetch, 0, 'Expected zero fetch calls');
    assert.equal(counts.geo, 0, 'Expected zero navigator.geolocation calls');
    assert.equal(counts.invokeAction, 0, 'Expected zero Pebble.invokeAction calls');
  }

  function restore() {
    if (origXHR === undefined) delete global.XMLHttpRequest;
    else global.XMLHttpRequest = origXHR;
    if (origFetch === undefined) delete global.fetch;
    else global.fetch = origFetch;
    if (origNavigatorDesc) Object.defineProperty(global, 'navigator', origNavigatorDesc);
    else delete global.navigator;
  }

  return { counts, assertZero, restore };
}

function createMockPebble(opts = {}) {
  const listeners = new Map();
  const subscriptions = [];
  const sentMessages = [];
  const forbidden = opts.forbidden || null;
  const deferAppMessage = Boolean(opts.deferAppMessage);
  const pendingAppMessages = [];

  const pebble = {
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    subscribeToSource(spec) {
      if (spec.category === 'health' && spec.item === 'glucose') {
        assert.equal(spec.plugin, DEXCOM_PLUGIN_UUID, 'health/glucose MUST bind explicitly to DEXCOM_PLUGIN_UUID');
      } else {
        assert.equal('plugin' in spec, false, `${spec.category}/${spec.item} MUST NOT include a plugin UUID field`);
        assert.equal(spec.plugin, undefined, `${spec.category}/${spec.item}.plugin MUST be undefined`);
      }
      const rec = {
        category: spec.category,
        item: spec.item,
        plugin: spec.plugin,
        properties: spec.properties,
        onData: spec.onData,
        onError: spec.onError,
        unsubscribed: false,
        unsubscribeCalls: 0
      };
      const handle = {
        unsubscribe() {
          rec.unsubscribed = true;
          rec.unsubscribeCalls += 1;
        }
      };
      rec.handle = handle;
      subscriptions.push(rec);
      if (typeof opts.onSubscribe === 'function') {
        opts.onSubscribe(rec, subscriptions.length);
      }
      return handle;
    },
    enumeratePlugins: opts.enumeratePlugins !== undefined
      ? opts.enumeratePlugins
      : () => [
          {
            name: DEXCOM_PLUGIN_NAME,
            uuid: DEXCOM_PLUGIN_UUID,
            sources: [{ category: 'health', items: ['glucose'] }]
          },
          {
            name: 'Weather',
            uuid: 'bbbb1111-2222-3333-4444-555566667777',
            sources: [{ category: 'weather', items: ['location'] }]
          }
        ],
    sendAppMessage(dict, ack, nack) {
      sentMessages.push(dict);
      if (deferAppMessage) {
        pendingAppMessages.push({ dict, ack, nack });
        return;
      }
      if (typeof opts.sendBehavior === 'function') {
        opts.sendBehavior(dict, ack, nack);
      } else if (typeof ack === 'function') {
        ack({});
      }
    },
    invokeAction() {
      if (forbidden) forbidden.counts.invokeAction += 1;
      throw new Error('Pebble.invokeAction is forbidden');
    }
  };

  function emit(ev, payload) {
    const fns = listeners.get(ev) || [];
    for (const fn of fns) {
      fn(payload);
    }
  }

  function sendConfigMessage(data) {
    return new Promise((resolve) => {
      emit('configmessage', {
        data,
        respond: resolve
      });
    });
  }

  return { pebble, listeners, subscriptions, sentMessages, pendingAppMessages, emit, sendConfigMessage };
}

function makeGlucoseEnvelope({
  status = 'ok',
  value = 120,
  unit = 'mg/dl',
  trend = 'Flat',
  readingTs = BASE_NOW_SEC - 20,
  values = null,
  startSec = null,
  stepSec = 300,
  historyUnit = 'mg/dl',
  includeScalar = true,
  includeHistory = true,
  rawValueProp = undefined,
  rawTrendProp = undefined,
  rawTimeProp = undefined,
  pluginUuid = DEXCOM_PLUGIN_UUID
} = {}) {
  const props = {
    name: { shortText: { text: 'CGM' } },
    provider: { shortText: { text: 'Dexcom' } },
    status: { shortText: { text: status } },
    api_version: { numericValue: { value: 1 } }
  };

  if (includeScalar) {
    if (rawValueProp !== undefined) {
      props.value = rawValueProp;
    } else if (value !== undefined && value !== null) {
      props.value = { numericValue: { value, unit } };
    }
    if (rawTrendProp !== undefined) {
      props.trend = rawTrendProp;
    } else if (trend !== undefined && trend !== null) {
      props.trend = { shortText: { text: trend } };
    }
    if (rawTimeProp !== undefined) {
      props.time = rawTimeProp;
    } else if (readingTs !== undefined && readingTs !== null) {
      props.time = { timestamp: { value: readingTs } };
    }
  } else if (rawTimeProp !== undefined) {
    props.time = rawTimeProp;
  }

  if (includeHistory) {
    const arr = values !== null
      ? values
      : Array.from({ length: 72 }, (_, i) => 100 + (i % 20));
    const st = startSec !== null
      ? startSec
      : (readingTs - (arr.length - 1) * stepSec);
    props.history = {
      series: {
        start: st,
        stepSec,
        numericValue: {
          unit: historyUnit,
          values: arr
        }
      }
    };
  }

  return { pluginUuid, instances: [{ properties: props }] };
}

function decodeUint16LE(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i += 2) {
    out.push(bytes[i] | (bytes[i + 1] << 8));
  }
  return out;
}

function createIndexHarness(opts = {}) {
  const clock = createVirtualClock(opts.startMs !== undefined ? opts.startMs : BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  const storage = createStorage(opts.initialStorage || {});
  const mock = createMockPebble({
    forbidden,
    deferAppMessage: opts.deferAppMessage,
    enumeratePlugins: opts.enumeratePlugins,
    onSubscribe: opts.onSubscribe,
    sendBehavior: opts.sendBehavior
  });

  const origLocalStorage = global.localStorage;
  const origPebble = global.Pebble;

  clock.install();
  global.localStorage = storage;
  global.Pebble = mock.pebble;

  delete require.cache[INDEX_PATH];
  const exportsObj = require(INDEX_PATH);

  function cleanup() {
    forbidden.assertZero();
    clock.restore();
    forbidden.restore();
    if (origLocalStorage === undefined) delete global.localStorage;
    else global.localStorage = origLocalStorage;
    if (origPebble === undefined) delete global.Pebble;
    else global.Pebble = origPebble;
  }

  return { exports: exportsObj, clock, forbidden, storage, mock, cleanup };
}

// ============================================================================
// 1. GlucosePluginAdapter Tests
// ============================================================================

test('GlucosePluginAdapter: explicit health/glucose subscription bound to DEXCOM_PLUGIN_UUID', (t) => {
  const clock = createVirtualClock();
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  const mock = createMockPebble({ forbidden });
  const adapter = new GlucosePluginAdapter({ pebble: mock.pebble, nowFn: clock.nowMs });
  t.after(() => adapter.dispose());

  adapter.attachSilent(0);
  assert.equal(mock.subscriptions.length, 1);
  assert.equal(mock.subscriptions[0].category, 'health');
  assert.equal(mock.subscriptions[0].item, 'glucose');
  assert.ok(mock.subscriptions[0].properties.includes('value'));
  assert.ok(mock.subscriptions[0].properties.includes('history'));
  assert.equal(mock.subscriptions[0].plugin, DEXCOM_PLUGIN_UUID);
});

test('GlucosePluginAdapter: self-phase-locking loop (0..45s fallback, 45..314s anchor, >=315s overdue suppress + single +20s lag-absorb)', (t) => {
  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  const pushed = [];
  const mock = createMockPebble({ forbidden });
  const adapter = new GlucosePluginAdapter({
    pebble: mock.pebble,
    nowFn: clock.nowMs,
    onUnsolicitedPayload: (p) => pushed.push(p)
  });
  t.after(() => adapter.dispose());

  // 1) In-phase reading (age = 20s <= 45s): passive T+332s lag-fallback timer ONLY
  const t1 = clock.nowSec() - 20;
  adapter.attachSilent(0);
  assert.equal(mock.subscriptions.length, 1);
  mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: t1, value: 120 }));
  assert.equal(pushed.length, 1);
  assert.equal(adapter.phaseTimer, null);
  assert.notEqual(adapter.lagFallbackTimer, null);

  // Advance to 1s before T+332s -> no resubscribe yet
  clock.advanceBy((LAG_FALLBACK_OFFSET_SEC - 20 - 1) * 1000);
  assert.equal(mock.subscriptions.length, 1);
  // Advance final 1s -> triggers passive lag-fallback resubscribe
  clock.advanceBy(1000);
  assert.equal(mock.subscriptions.length, 2);
  assert.equal(mock.subscriptions[0].unsubscribed, true);

  // 2) Overdue unchanged (age = 332s >= 315s and readingTs === watchAckedTs):
  //    BLE suppressed (0 extra packets) + single +20s lag-absorb re-subscribe
  mock.subscriptions[1].onData(makeGlucoseEnvelope({ readingTs: t1, value: 120 }));
  assert.equal(pushed.length, 1, 'overdue unchanged MUST emit 0 BLE packets');
  assert.equal(adapter.lagAbsorbAttempted, true);
  assert.notEqual(adapter.lagFallbackTimer, null);

  clock.advanceBy(LAG_ABSORB_DELAY_MS - 1);
  assert.equal(mock.subscriptions.length, 2);
  clock.advanceBy(1);
  assert.equal(mock.subscriptions.length, 3);

  // Second overdue unchanged must NOT arm another lag-absorb timer
  mock.subscriptions[2].onData(makeGlucoseEnvelope({ readingTs: t1, value: 120 }));
  assert.equal(pushed.length, 1);
  assert.equal(adapter.lagFallbackTimer, null);
  assert.equal(adapter.phaseTimer, null);

  // 3) Out-of-phase fresh reading (age = 120s in 45..314s): resets lagAbsorbAttempted & arms phaseTimer at readingTs + 315s
  const t2 = clock.nowSec() - 120;
  mock.subscriptions[2].onData(makeGlucoseEnvelope({ readingTs: t2, value: 135 }));
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1].DEXCOM_VALUE, 135);
  assert.equal(adapter.lagAbsorbAttempted, false);
  assert.notEqual(adapter.phaseTimer, null);
  assert.equal(adapter.lagFallbackTimer, null);

  const anchorWaitMs = ((t2 + PHASE_ANCHOR_OFFSET_SEC) - clock.nowSec()) * 1000;
  clock.advanceBy(anchorWaitMs - 1);
  assert.equal(mock.subscriptions.length, 3);
  clock.advanceBy(1);
  assert.equal(mock.subscriptions.length, 4);
});

test('GlucosePluginAdapter: strict unsolicited BLE dedup gate', (t) => {
  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  const pushed = [];
  const mock = createMockPebble({ forbidden });
  const adapter = new GlucosePluginAdapter({
    pebble: mock.pebble,
    nowFn: clock.nowMs,
    onUnsolicitedPayload: (p) => pushed.push(p)
  });
  t.after(() => adapter.dispose());

  const t1 = clock.nowSec() - 15;
  adapter.attachSilent(0);
  mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: t1, value: 118 }));
  mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: t1, value: 118 }));
  mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: t1 - 300, value: 115 }));
  assert.equal(pushed.length, 1, 'duplicate and older readings must be suppressed');

  // Status transition OK -> NET_ERR emits once and tears down dead sub;
  // bounded retry opens next sub where duplicate NET_ERR stays suppressed, then NET_ERR -> OK emits
  mock.subscriptions[0].onError({ code: 'TIMEOUT' });
  assert.equal(mock.subscriptions[0].unsubscribed, true);
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1].DEXCOM_STATUS, DEXCOM_STATUS.NET_ERR);

  clock.advanceBy(ERROR_RETRY_BASE_MS);
  assert.equal(mock.subscriptions.length, 2);
  mock.subscriptions[1].onError({ code: 'TIMEOUT' });
  assert.equal(pushed.length, 2, 'duplicate NET_ERR on retry must stay suppressed');

  clock.advanceBy(ERROR_RETRY_BASE_MS * 2);
  assert.equal(mock.subscriptions.length, 3);
  mock.subscriptions[2].onData(makeGlucoseEnvelope({ readingTs: t1 + 300, value: 125 }));
  assert.equal(pushed.length, 3);
  assert.equal(pushed[2].DEXCOM_STATUS, DEXCOM_STATUS.OK);
  assert.equal(pushed[2].DEXCOM_VALUE, 125);
});

test('GlucosePluginAdapter: mg/dL direct, mmol/L conversion, and missing/unknown unit rejection', () => {
  assert.equal(parseGlucoseUnit('mg/dL'), 'mg/dl');
  assert.equal(parseGlucoseUnit('  mmol/L '), 'mmol/l');
  assert.equal(parseGlucoseUnit('g/L'), null);
  assert.equal(convertGlucoseToMgDl(120.4, 'mg/dl'), 120);
  assert.equal(convertGlucoseToMgDl(5.5, 'mmol/l'), Math.round(5.5 * 18.0182));
  assert.equal(convertGlucoseToMgDl(5.5, 'unknown'), null);

  const mmolParsed = parseGlucosePluginEnvelope(
    makeGlucoseEnvelope({ value: 10.0, unit: 'mmol/L', historyUnit: 'mmol/L', values: [9.5, 10.0] }),
    BASE_NOW_SEC
  );
  assert.equal(mmolParsed.status, DEXCOM_STATUS.OK);
  assert.equal(mmolParsed.value, Math.round(10.0 * 18.0182));

  const badUnit = parseGlucosePluginEnvelope(
    makeGlucoseEnvelope({ value: 120, unit: 'g/dL', includeHistory: false }),
    BASE_NOW_SEC
  );
  assert.equal(badUnit.status, DEXCOM_STATUS.NET_ERR);

  const missingUnit = parseGlucosePluginEnvelope(
    makeGlucoseEnvelope({ rawValueProp: { numericValue: { value: 120 } }, includeHistory: false }),
    BASE_NOW_SEC
  );
  assert.equal(missingUnit.status, DEXCOM_STATUS.NET_ERR);

  const bareNumber = parseGlucosePluginEnvelope(
    makeGlucoseEnvelope({ rawValueProp: 120, includeHistory: false }),
    BASE_NOW_SEC
  );
  assert.equal(bareNumber.status, DEXCOM_STATUS.NET_ERR);
});

test('GlucosePluginAdapter: LOW (39) and HIGH (401) sentinel fallback still validates history unit', () => {
  const lowParsed = parseGlucosePluginEnvelope(
    makeGlucoseEnvelope({
      rawValueProp: { shortText: { text: 'LOW' } },
      values: [48, 42],
      historyUnit: 'mg/dl'
    }),
    BASE_NOW_SEC
  );
  assert.equal(lowParsed.status, DEXCOM_STATUS.OK);
  assert.equal(lowParsed.value, LOW_SENTINEL);
  assert.equal(LOW_SENTINEL, 39);

  const highParsed = parseGlucosePluginEnvelope(
    makeGlucoseEnvelope({
      rawValueProp: { shortText: { text: '  high ' } },
      values: [390, 400],
      historyUnit: 'mg/dl'
    }),
    BASE_NOW_SEC
  );
  assert.equal(highParsed.status, DEXCOM_STATUS.OK);
  assert.equal(highParsed.value, HIGH_SENTINEL);
  assert.equal(HIGH_SENTINEL, 401);

  const badHistOnLow = parseGlucosePluginEnvelope(
    makeGlucoseEnvelope({
      rawValueProp: { shortText: { text: 'LOW' } },
      values: [45, 42],
      historyUnit: 'furlongs'
    }),
    BASE_NOW_SEC
  );
  assert.equal(badHistOnLow.status, DEXCOM_STATUS.NET_ERR);
});

test('GlucosePluginAdapter: 10m..6h stale scalar omission recovery & nodata handling', () => {
  const tOld = BASE_NOW_SEC - 1800; // 30m old, inside 6h window
  const recovered = parseGlucosePluginEnvelope(
    makeGlucoseEnvelope({
      includeScalar: false,
      readingTs: tOld,
      values: [110, 120, 134],
      startSec: tOld - 600,
      stepSec: 300
    }),
    BASE_NOW_SEC
  );
  assert.equal(recovered.status, DEXCOM_STATUS.OK);
  assert.equal(recovered.value, 134);
  assert.equal(recovered.trend, 0);
  assert.equal(recovered.readingTs, tOld);
  assert.equal(recovered.recoveredFromHistory, true);

  // Fresh scalar aged >= 600s forces trend = 0
  const staleScalar = parseGlucosePluginEnvelope(
    makeGlucoseEnvelope({ readingTs: BASE_NOW_SEC - 650, value: 140, trend: 'DoubleUp' }),
    BASE_NOW_SEC
  );
  assert.equal(staleScalar.status, DEXCOM_STATUS.OK);
  assert.equal(staleScalar.trend, 0);

  // nodata with remaining <6h history recovers OK + curve
  const nodataWithHist = parseGlucosePluginEnvelope(
    makeGlucoseEnvelope({
      status: 'nodata',
      includeScalar: false,
      values: [115, 118],
      startSec: BASE_NOW_SEC - 3600,
      stepSec: 300
    }),
    BASE_NOW_SEC
  );
  assert.equal(nodataWithHist.status, DEXCOM_STATUS.OK);
  assert.equal(nodataWithHist.value, 118);
  assert.equal(nodataWithHist.trend, 0);
  assert.equal(nodataWithHist.recoveredFromHistory, true);

  // nodata with 0 valid bins (<6h) -> NONE
  const nodataOldOnly = parseGlucosePluginEnvelope(
    makeGlucoseEnvelope({
      status: 'nodata',
      includeScalar: false,
      values: [115, 118],
      startSec: BASE_NOW_SEC - 25000, // > 6h ago
      stepSec: 300
    }),
    BASE_NOW_SEC
  );
  assert.equal(nodataOldOnly.status, DEXCOM_STATUS.NONE);

  const nodataEmpty = parseGlucosePluginEnvelope(
    makeGlucoseEnvelope({ status: 'nodata', includeScalar: false, values: [] }),
    BASE_NOW_SEC
  );
  assert.equal(nodataEmpty.status, DEXCOM_STATUS.NONE);
});

test('GlucosePluginAdapter: timestamp validation bounds [1577836800, nowSec + 300]', () => {
  assert.equal(
    parseGlucosePluginEnvelope(makeGlucoseEnvelope({ readingTs: MIN_VALID_TS - 1, includeHistory: false }), BASE_NOW_SEC).status,
    DEXCOM_STATUS.NET_ERR
  );
  assert.equal(
    parseGlucosePluginEnvelope(makeGlucoseEnvelope({ readingTs: BASE_NOW_SEC + 301, includeHistory: false }), BASE_NOW_SEC).status,
    DEXCOM_STATUS.NET_ERR
  );
  assert.equal(
    parseGlucosePluginEnvelope(makeGlucoseEnvelope({ readingTs: BASE_NOW_SEC + 300, includeHistory: false }), BASE_NOW_SEC).status,
    DEXCOM_STATUS.OK
  );
  assert.equal(
    parseGlucosePluginEnvelope(makeGlucoseEnvelope({ readingTs: MIN_VALID_TS, includeHistory: false }), MIN_VALID_TS + 60).status,
    DEXCOM_STATUS.OK
  );
  assert.equal(
    parseGlucosePluginEnvelope(makeGlucoseEnvelope({ readingTs: MIN_VALID_TS, includeHistory: false }), BASE_NOW_SEC).status,
    DEXCOM_STATUS.NONE
  );
});

test('GlucosePluginAdapter: history.series resampling (60s/300s, invalid stepSec, tail cap 1440, clamp [1,1000], null->0xFFFF)', () => {
  // Reject stepSec < 30 and > 3600
  assert.equal(resampleGlucoseSeries({ series: { start: BASE_NOW_SEC - 600, stepSec: 29, numericValue: { unit: 'mg/dl', values: [100] } } }, BASE_NOW_SEC).ok, false);
  assert.equal(resampleGlucoseSeries({ series: { start: BASE_NOW_SEC - 600, stepSec: 3601, numericValue: { unit: 'mg/dl', values: [100] } } }, BASE_NOW_SEC).ok, false);

  // 60s series with null hole + out-of-range clamp values
  const s60 = resampleGlucoseSeries({
    series: {
      start: BASE_NOW_SEC - 600,
      stepSec: 60,
      numericValue: {
        unit: 'mg/dl',
        values: [0, 105, null, 110, 120, 1250, 130, 135, 140, 145, 150]
      }
    }
  }, BASE_NOW_SEC);
  assert.equal(s60.ok, true);
  assert.ok(s60.points.some((p) => p.value === 1), '0 should clamp to 1');
  assert.ok(s60.points.some((p) => p.value === 1000), '1250 should clamp to 1000');

  // Binning null gap yields 0xFFFF and never collides with 0xFFFE
  const anchor = BASE_NOW_SEC - 60;
  const bytes = buildDexcomHistoryBytes(
    [
      { ts: anchor, value: 140 },
      { ts: anchor - 600, value: 120 }
    ],
    anchor,
    6
  );
  const decoded = decodeUint16LE(bytes);
  assert.equal(decoded[5], 140);
  assert.equal(decoded[4], MISSING_BIN_SENTINEL);
  assert.equal(decoded[3], 120);
  assert.ok(!decoded.includes(DELTA_HISTORY_MAGIC));

  // Tail cap 1440
  const huge = Array.from({ length: 1600 }, (_, i) => 90 + (i % 10));
  const capped = resampleGlucoseSeries({
    series: {
      start: BASE_NOW_SEC - 1600 * 60,
      stepSec: 60,
      numericValue: { unit: 'mg/dl', values: huge }
    }
  }, BASE_NOW_SEC);
  assert.equal(capped.ok, true);
  assert.equal(capped.points.length, 1440);
});

test('GlucosePluginAdapter: enforceInt32Payload rejects out-of-range ints and malformed history bytes', () => {
  assert.deepEqual(enforceInt32Payload({ DEXCOM_VALUE: 120, DEXCOM_HISTORY: [100, 0, 110, 0] }), { DEXCOM_VALUE: 120, DEXCOM_HISTORY: [100, 0, 110, 0] });
  assert.deepEqual(enforceInt32Payload({ DEXCOM_HISTORY: [100, 0] }), { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
  assert.deepEqual(enforceInt32Payload({ DEXCOM_HISTORY: [100, 0, 110] }), { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
  assert.deepEqual(enforceInt32Payload({ DEXCOM_VALUE: 2147483648 }), { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
  assert.deepEqual(enforceInt32Payload({ DEXCOM_VALUE: -2147483649 }), { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
  assert.deepEqual(enforceInt32Payload({ DEXCOM_VALUE: 120.5 }), { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
  assert.deepEqual(enforceInt32Payload({ DEXCOM_HISTORY: [256, 0, 10, 0] }), { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
  assert.deepEqual(enforceInt32Payload({ DEXCOM_HISTORY: [] }), { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
  assert.deepEqual(enforceInt32Payload({ DEXCOM_HISTORY: new Array(146).fill(0) }), { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
});

test('GlucosePluginAdapter: permission errors and plugin status strings map cleanly', () => {
  assert.equal(mapPluginErrorToStatus({ code: 'PERMISSION_DENIED' }), DEXCOM_STATUS.SETUP);
  assert.equal(mapPluginErrorToStatus({ code: 'PLUGIN_UNAVAILABLE' }), DEXCOM_STATUS.NO_PLUGIN);
  assert.equal(mapPluginErrorToStatus({ code: 'TIMEOUT' }), DEXCOM_STATUS.NET_ERR);
  assert.equal(mapPluginErrorToStatus(null), DEXCOM_STATUS.NET_ERR);

  assert.equal(parseGlucosePluginEnvelope({ instances: [] }, BASE_NOW_SEC).status, DEXCOM_STATUS.SETUP);
  assert.equal(parseGlucosePluginEnvelope(makeGlucoseEnvelope({ status: 'setup', includeScalar: false, includeHistory: false }), BASE_NOW_SEC).status, DEXCOM_STATUS.SETUP);
  const deniedParsed = parseGlucosePluginEnvelope(makeGlucoseEnvelope({ status: 'denied', includeScalar: false, includeHistory: false }), BASE_NOW_SEC);
  assert.equal(deniedParsed.status, DEXCOM_STATUS.SETUP);
  assert.equal(deniedParsed.pluginStatus, 'denied');
  assert.equal(parseGlucosePluginEnvelope(makeGlucoseEnvelope({ status: 'auth', includeScalar: false, includeHistory: false }), BASE_NOW_SEC).status, DEXCOM_STATUS.AUTH_ERR);
  assert.equal(parseGlucosePluginEnvelope(makeGlucoseEnvelope({ status: 'net', includeScalar: false, includeHistory: false }), BASE_NOW_SEC).status, DEXCOM_STATUS.NET_ERR);
  assert.equal(parseGlucosePluginEnvelope(makeGlucoseEnvelope({ status: 'api_err', includeScalar: false, includeHistory: false }), BASE_NOW_SEC).status, DEXCOM_STATUS.NET_ERR);

  assert.equal(parseDexcomTrend('DoubleUp'), 1);
  assert.equal(parseDexcomTrend('→'), 4);
  assert.equal(parseDexcomTrend('↓↓'), 7);
  assert.equal(parseDexcomTrend('unknown'), 0);
});

test('GlucosePluginAdapter: window-sliced 48B default, 6h cache resize, 1-bin omit + trailing shift-null guard, 2-12 bin 0xFFFE delta', (t) => {
  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  const pushed = [];
  const mock = createMockPebble({ forbidden });
  const adapter = new GlucosePluginAdapter({
    pebble: mock.pebble,
    nowFn: clock.nowMs,
    getPlotWindowMin: () => 120,
    onUnsolicitedPayload: (p) => pushed.push(p)
  });
  t.after(() => adapter.dispose());

  // Initial full sync (2h default -> 24 bins = 48 bytes)
  const t1 = clock.nowSec() - 20;
  adapter.attachSilent(0);
  mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: t1, value: 120 }));
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].DEXCOM_HISTORY.length, 48);

  // Widened 6h slice served straight from cached envelope with 0 extra plugin subscriptions
  const subsBefore = mock.subscriptions.length;
  const widened = adapter.buildPayloadForWindow(360, clock.nowSec());
  assert.equal(mock.subscriptions.length, subsBefore);
  assert.equal(widened.DEXCOM_HISTORY.length, 144);

  // 1-bin steady-state advance (300s later, fresh): omits DEXCOM_HISTORY
  clock.advanceBy(300 * 1000);
  const t2 = t1 + 300;
  mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: t2, value: 126 }));
  assert.equal(pushed.length, 2);
  assert.equal('DEXCOM_HISTORY' in pushed[1], false);

  // Fresh -> delayed (age >= 360s): forces full DEXCOM_HISTORY with trailing 0xFFFF
  // Advance clock (lag-fallback timer resubscribes cleanly, so emit on the active subscription)
  clock.advanceBy(660 * 1000);
  const t3 = t2 + 300; // now 380s old (>= 360s -> shift = 1)
  mock.subscriptions[mock.subscriptions.length - 1].onData(makeGlucoseEnvelope({ readingTs: t3, value: 130 }));
  assert.equal(pushed.length, 3);
  assert.equal(pushed[2].DEXCOM_HISTORY.length, 48);
  const delayedBins = decodeUint16LE(pushed[2].DEXCOM_HISTORY);
  assert.equal(delayedBins[delayedBins.length - 1], MISSING_BIN_SENTINEL);

  // Delayed -> fresh: trailing shift-null guard forces full DEXCOM_HISTORY instead of omitting
  const t4 = clock.nowSec() - 20;
  mock.subscriptions[mock.subscriptions.length - 1].onData(makeGlucoseEnvelope({ readingTs: t4, value: 136 }));
  assert.equal(pushed.length, 4);
  assert.equal(pushed[3].DEXCOM_HISTORY.length, 48, 'delayed-to-fresh must send full history to heal trailing null');

  // 2-bin gap (600s later) -> compact 0xFFFE multi-delta
  clock.advanceBy(600 * 1000);
  const t5 = t4 + 600;
  const gapHist = Array.from({ length: 72 }, (_, i) => (i === 71 ? 142 : (i === 70 ? 139 : 100 + (i % 20))));
  mock.subscriptions[mock.subscriptions.length - 1].onData(makeGlucoseEnvelope({ readingTs: t5, value: 142, values: gapHist }));
  assert.equal(pushed.length, 5);
  const deltaDecoded = decodeUint16LE(pushed[4].DEXCOM_HISTORY);
  assert.equal(deltaDecoded[0], DELTA_HISTORY_MAGIC);
  assert.equal(deltaDecoded.length, 3); // magic + 2 bins
  assert.equal(deltaDecoded[1], 139);
  assert.equal(deltaDecoded[2], 142);

  // Helper check for buildDexcomDeltaHistoryBytes direct
  const directDelta = buildDexcomDeltaHistoryBytes(
    [{ ts: t5, value: 142 }, { ts: t5 - 300, value: 139 }],
    t4,
    t5
  );
  assert.equal(directDelta[0], 0xFE);
  assert.equal(directDelta[1], 0xFF);
});

// ============================================================================
// 2. WeatherPluginAdapter Tests
// ============================================================================

test('WeatherPluginAdapter: zero persistent subscriptions (unsubscribe on onData, onError, and 1500ms timeout)', (t) => {
  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  const storage = createStorage();
  const mock = createMockPebble({ forbidden });
  const adapter = new WeatherPluginAdapter({ pebble: mock.pebble, storage, nowFn: clock.nowMs });
  t.after(() => adapter.dispose());

  // onData
  let r1 = null;
  adapter.fetchWeatherOneShot('f', (p) => { r1 = p; });
  assert.equal(mock.subscriptions.length, 1);
  assert.equal(mock.subscriptions[0].category, 'weather');
  assert.equal(mock.subscriptions[0].item, 'location');
  mock.subscriptions[0].onData({
    instances: [{ properties: { temperature: { numericValue: { value: 20, unit: 'C' } }, condition: { shortText: { text: 'Clear' } } } }]
  });
  assert.equal(mock.subscriptions[0].unsubscribed, true);
  assert.equal(mock.subscriptions[0].unsubscribeCalls, 1);
  assert.equal(r1.WEATHER_STATUS, WEATHER_STATUS.OK);
  assert.equal(r1.WEATHER_TEMP, 68);
  assert.equal(r1.WEATHER_MAX_TEMP, -999);
  assert.equal(r1.WEATHER_MIN_TEMP, -999);

  // onError
  let r2 = null;
  adapter.fetchWeatherOneShot('c', (p) => { r2 = p; });
  assert.equal(mock.subscriptions.length, 2);
  mock.subscriptions[1].onError({ code: 'INTERNAL_ERROR' });
  assert.equal(mock.subscriptions[1].unsubscribed, true);
  assert.equal(mock.subscriptions[1].unsubscribeCalls, 1);
  assert.deepEqual(r2, { WEATHER_STATUS: WEATHER_STATUS.NET_ERR });

  // 1500ms timeout
  let r3 = null;
  adapter.fetchWeatherOneShot('f', (p) => { r3 = p; });
  assert.equal(mock.subscriptions.length, 3);
  clock.advanceBy(WEATHER_TIMEOUT_MS - 1);
  assert.equal(r3, null);
  assert.equal(mock.subscriptions[2].unsubscribed, false);
  clock.advanceBy(1);
  assert.equal(mock.subscriptions[2].unsubscribed, true);
  assert.deepEqual(r3, { WEATHER_STATUS: WEATHER_STATUS.NET_ERR });
  // Late data after timeout must be ignored
  mock.subscriptions[2].onData({ instances: [{ properties: { temperature: { numericValue: { value: 75, unit: 'F' } } } }] });
  assert.deepEqual(r3, { WEATHER_STATUS: WEATHER_STATUS.NET_ERR });
});

test('WeatherPluginAdapter: all 9 icon families + hail via condition.shortText.text and condition_code.shortText.text', () => {
  const cases = [
    ['Clear', 0],
    ['Partly Cloudy', 2],
    ['Overcast', 3],
    ['Fog', 45],
    ['Light Rain', 53],
    ['Rain', 61],
    ['Freezing Rain', 66],
    ['Snow', 71],
    ['Thunderstorm', 95],
    ['Hail', 96]
  ];
  for (const [text, expected] of cases) {
    assert.equal(mapWeatherConditionToWmo(null, text), expected, `condition text "${text}"`);
    assert.equal(mapWeatherConditionToWmo(String(expected), null), expected, `condition code "${expected}"`);
    const viaText = parseWeatherPluginEnvelope({
      instances: [{
        properties: {
          temperature: { numericValue: { value: 15, unit: 'C' } },
          condition: { shortText: { text } }
        }
      }]
    }, 'c', BASE_NOW_MS);
    assert.equal(viaText.payload.WEATHER_ICON, expected);
    const viaCode = parseWeatherPluginEnvelope({
      instances: [{
        properties: {
          temperature: { numericValue: { value: 15, unit: 'C' } },
          condition_code: { shortText: { text: String(expected) } }
        }
      }]
    }, 'c', BASE_NOW_MS);
    assert.equal(viaCode.payload.WEATHER_ICON, expected);
  }
  // Severity upgrade: code + more specific text
  assert.equal(mapWeatherConditionToWmo('95', 'Thunderstorm with hail'), 96);
  assert.equal(mapWeatherConditionToWmo('61', 'Light drizzle'), 53);
  assert.equal(mapWeatherConditionToWmo('61', 'Sleet'), 66);
});

test('WeatherPluginAdapter: WEATHER_IS_DAY priority (sunrise/sunset -> is_day/isDay -> local hour 6..19)', () => {
  const dayMs = new Date(2026, 5, 15, 12, 0, 0).getTime();
  const nightMs = new Date(2026, 5, 15, 22, 0, 0).getTime();
  const sunriseSec = Math.floor(new Date(2026, 5, 15, 6, 0, 0).getTime() / 1000);
  const sunsetSec = Math.floor(new Date(2026, 5, 15, 20, 0, 0).getTime() / 1000);

  // Sunrise/sunset overrides explicit is_day
  assert.equal(resolveIsDay({ sunrise: { timestamp: { value: sunriseSec } }, sunset: { timestamp: { value: sunsetSec } }, is_day: false }, dayMs), 1);
  assert.equal(resolveIsDay({ sunrise: { timestamp: { value: sunriseSec } }, sunset: { timestamp: { value: sunsetSec } }, is_day: true }, nightMs), 0);

  // Explicit is_day / isDay when sunrise/sunset omitted
  assert.equal(resolveIsDay({ is_day: false }, dayMs), 0);
  assert.equal(resolveIsDay({ isDay: 'day' }, nightMs), 1);

  // Local-hour fallback (6..19 = day, 20..5 = night)
  assert.equal(resolveIsDay({}, new Date(2026, 5, 15, 6, 0, 0).getTime()), 1);
  assert.equal(resolveIsDay({}, new Date(2026, 5, 15, 19, 59, 0).getTime()), 1);
  assert.equal(resolveIsDay({}, new Date(2026, 5, 15, 20, 0, 0).getTime()), 0);
  assert.equal(resolveIsDay({}, new Date(2026, 5, 15, 5, 59, 0).getTime()), 0);
});

test('WeatherPluginAdapter: auto unit preference cached 24h via one-shot preferences/units (default f)', (t) => {
  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  const storage = createStorage();
  const mock = createMockPebble({ forbidden });
  const adapter = new WeatherPluginAdapter({ pebble: mock.pebble, storage, nowFn: clock.nowMs });
  t.after(() => adapter.dispose());

  // First 'auto' call subscribes to preferences/units (one-shot), caches 'c', then weather/location
  let res = null;
  adapter.fetchWeatherOneShot('auto', (p) => { res = p; });
  assert.equal(mock.subscriptions.length, 1);
  assert.equal(mock.subscriptions[0].category, 'preferences');
  assert.equal(mock.subscriptions[0].item, 'units');
  mock.subscriptions[0].onData({ instances: [{ properties: { temperature: { shortText: { text: 'C' } } } }] });
  assert.equal(mock.subscriptions[0].unsubscribed, true);
  assert.equal(JSON.parse(storage.getItem(PREF_TEMP_UNIT_CACHE_KEY)).unit, 'c');

  assert.equal(mock.subscriptions.length, 2);
  assert.equal(mock.subscriptions[1].category, 'weather');
  mock.subscriptions[1].onData({ instances: [{ properties: { temperature: { numericValue: { value: 20, unit: 'C' } } } }] });
  assert.equal(mock.subscriptions[1].unsubscribed, true);
  assert.equal(res.WEATHER_TEMP, 20);

  // Within 24h: zero preferences/units subscriptions
  clock.advanceBy(PREF_TEMP_UNIT_TTL_MS - 60000);
  adapter.fetchWeatherOneShot('auto', (p) => { res = p; });
  assert.equal(mock.subscriptions.length, 3);
  assert.equal(mock.subscriptions[2].category, 'weather');
  mock.subscriptions[2].onData({ instances: [{ properties: { temperature: { numericValue: { value: 68, unit: 'F' } } } }] });
  assert.equal(res.WEATHER_TEMP, 20);

  // After 24h: refreshes preferences/units again
  clock.advanceBy(60000);
  adapter.fetchWeatherOneShot('auto', () => {});
  assert.equal(mock.subscriptions.length, 4);
  assert.equal(mock.subscriptions[3].category, 'preferences');
  mock.subscriptions[3].onError({ code: 'TIMEOUT' });
  assert.equal(mock.subscriptions[3].unsubscribed, true);
  assert.equal(mock.subscriptions.length, 5);
  assert.equal(mock.subscriptions[4].category, 'weather');
  mock.subscriptions[4].onError({ code: 'TIMEOUT' });

  // Fresh adapter with failing preferences/units defaults to 'f'
  assert.equal(parseTempUnitPreference({ instances: [{ properties: { temperature: { shortText: { text: 'metric' } } } }] }), 'c');
  const freshStorage = createStorage();
  const mock2 = createMockPebble({ forbidden });
  const freshAdapter = new WeatherPluginAdapter({ pebble: mock2.pebble, storage: freshStorage, nowFn: clock.nowMs });
  let defUnit = null;
  freshAdapter.refreshPreferredTempUnit(false, (u) => { defUnit = u; });
  mock2.subscriptions[0].onError({ code: 'PLUGIN_UNAVAILABLE' });
  assert.equal(defUnit, 'f');
  freshAdapter.dispose();
});

test('WeatherPluginAdapter: PERMISSION_DENIED cached 30m day / 2h overnight', (t) => {
  // Daytime
  const dayClock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  dayClock.install();
  t.after(() => { forbidden.assertZero(); dayClock.restore(); forbidden.restore(); });

  const mockDay = createMockPebble({ forbidden });
  const dayAdapter = new WeatherPluginAdapter({ pebble: mockDay.pebble, storage: createStorage(), nowFn: dayClock.nowMs });
  let out = null;
  dayAdapter.fetchWeatherOneShot('f', (p) => { out = p; });
  mockDay.subscriptions[0].onError({ code: 'PERMISSION_DENIED' });
  assert.deepEqual(out, { WEATHER_STATUS: WEATHER_STATUS.DISABLED });

  dayClock.advanceBy(PERMISSION_DENIED_DAY_MS - 1000);
  dayAdapter.fetchWeatherOneShot('f', (p) => { out = p; });
  assert.equal(mockDay.subscriptions.length, 1, 'still blocked inside 30m day cooldown');

  dayClock.advanceBy(1000);
  dayAdapter.fetchWeatherOneShot('f', (p) => { out = p; });
  assert.equal(mockDay.subscriptions.length, 2, 'retries after 30m day cooldown');
  mockDay.subscriptions[1].onError({ code: 'TIMEOUT' });
  dayAdapter.dispose();

  // Overnight (02:00 local)
  dayClock.setNowMs(NIGHT_NOW_MS);
  const mockNight = createMockPebble({ forbidden });
  const nightAdapter = new WeatherPluginAdapter({ pebble: mockNight.pebble, storage: createStorage(), nowFn: dayClock.nowMs });
  nightAdapter.fetchWeatherOneShot('f', (p) => { out = p; });
  mockNight.subscriptions[0].onError({ code: 'PERMISSION_DENIED' });

  dayClock.advanceBy(PERMISSION_DENIED_DAY_MS);
  nightAdapter.fetchWeatherOneShot('f', (p) => { out = p; });
  assert.equal(mockNight.subscriptions.length, 1, 'still blocked at 30m overnight');

  dayClock.advanceBy(PERMISSION_DENIED_NIGHT_MS - PERMISSION_DENIED_DAY_MS - 1000);
  nightAdapter.fetchWeatherOneShot('f', (p) => { out = p; });
  assert.equal(mockNight.subscriptions.length, 1, 'still blocked at 119m59s overnight');

  dayClock.advanceBy(1000);
  nightAdapter.fetchWeatherOneShot('f', (p) => { out = p; });
  assert.equal(mockNight.subscriptions.length, 2, 'retries after 2h overnight cooldown');
  mockNight.subscriptions[1].onError({ code: 'TIMEOUT' });
  nightAdapter.dispose();
});

// ============================================================================
// 3. PluginDiscoveryService Tests
// ============================================================================

test('PluginDiscoveryService: exact Dexcom UUID match, generic weather, sync/Promise/missing/throwing, and zero UUID leakage', async () => {
  const samplePlugins = [
    {
      name: 'Unrelated Glucose Plugin',
      uuid: '12345678-1234-4123-8123-123456789abc',
      id: 'secret-id',
      sources: [{ category: 'health', items: ['glucose'] }]
    },
    {
      name: DEXCOM_PLUGIN_NAME,
      uuid: DEXCOM_PLUGIN_UUID,
      sources: [{ category: 'health', items: ['glucose'] }]
    },
    {
      name: 'Built-in Weather',
      uuid: '87654321-4321-4321-8321-cba987654321',
      sources: [{ category: 'weather', items: ['location'] }]
    }
  ];

  // Sync array: ignores unrelated health/glucose plugin, matches ONLY DEXCOM_PLUGIN_UUID
  const syncRes = new PluginDiscoveryService({ pebble: { enumeratePlugins: () => samplePlugins } }).discover();
  assert.equal(syncRes.pluginsSupported, true);
  assert.equal(syncRes.dexcomPluginInstalled, true);
  assert.equal(syncRes.dexcomPluginName, DEXCOM_PLUGIN_NAME);
  assert.deepEqual(syncRes.glucoseProviders, [{ name: DEXCOM_PLUGIN_NAME, category: 'health/glucose' }]);
  assert.deepEqual(syncRes.weatherProviders, [{ name: 'Built-in Weather', category: 'weather/location' }]);
  assert.equal(JSON.stringify(syncRes).includes('12345678-1234'), false);
  assert.equal(JSON.stringify(syncRes).includes(DEXCOM_PLUGIN_UUID), false);
  assert.equal(JSON.stringify(syncRes).includes('87654321-4321'), false);

  // Only unrelated glucose plugin installed -> dexcomPluginInstalled === false
  const onlyOther = new PluginDiscoveryService({
    pebble: { enumeratePlugins: () => [samplePlugins[0], samplePlugins[2]] }
  }).discover();
  assert.equal(onlyOther.pluginsSupported, true);
  assert.equal(onlyOther.dexcomPluginInstalled, false);
  assert.deepEqual(onlyOther.glucoseProviders, []);
  assert.equal(onlyOther.activeGlucoseProvider, '');

  // Promise resolve
  const asyncRes = await new PluginDiscoveryService({ pebble: { enumeratePlugins: () => Promise.resolve(samplePlugins) } }).discover();
  assert.equal(asyncRes.pluginsSupported, true);
  assert.equal(asyncRes.dexcomPluginInstalled, true);
  assert.equal(asyncRes.glucoseProviders.length, 1);

  const expectedUnsupported = {
    pluginsSupported: false,
    dexcomPluginInstalled: false,
    dexcomPluginName: DEXCOM_PLUGIN_NAME,
    glucoseProviders: [],
    weatherProviders: [],
    activeGlucoseProvider: '',
    activeWeatherProvider: ''
  };

  // Promise reject
  const rejRes = await new PluginDiscoveryService({ pebble: { enumeratePlugins: () => Promise.reject(new Error('nope')) } }).discover();
  assert.deepEqual(rejRes, expectedUnsupported);

  // Missing
  const missRes = new PluginDiscoveryService({ pebble: {} }).discover();
  assert.deepEqual(missRes, expectedUnsupported);

  // Throwing
  const throwRes = new PluginDiscoveryService({ pebble: { enumeratePlugins: () => { throw new Error('boom'); } } }).discover();
  assert.deepEqual(throwRes, expectedUnsupported);

  // Non-array
  assert.deepEqual(classifyPlugins(null), {
    pluginsSupported: false,
    dexcomPluginInstalled: false,
    dexcomPluginName: DEXCOM_PLUGIN_NAME,
    glucoseProviders: [],
    weatherProviders: []
  });
});

// ============================================================================
// 4. index.js Integration Tests (READY_DEFER_MS, silent seeding, coalescing, configmessage)
// ============================================================================

test('index.js: READY_DEFER_MS=200 cancellation on immediate watch REQUEST_DATA', (t) => {
  const h = createIndexHarness({
    initialStorage: {
      LAST_DEXCOM_TS: String(BASE_NOW_SEC - 320),
      LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS)
    }
  });
  t.after(h.cleanup);

  h.mock.emit('ready', {});
  assert.equal(h.mock.subscriptions.length, 0, 'ready must defer subscription by 200ms');

  h.clock.advanceBy(100);
  h.mock.emit('appmessage', { payload: { REQUEST_DATA: 1, DEXCOM_TIMESTAMP: BASE_NOW_SEC - 320 } });
  assert.equal(h.mock.subscriptions.length, 1, 'watch REQUEST_DATA triggers immediate snapshot');

  h.clock.advanceBy(250);
  assert.equal(h.mock.subscriptions.length, 1, 'deferred ready timer must be cancelled');

  h.mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: BASE_NOW_SEC - 20, value: 128 }));
  assert.equal(h.mock.sentMessages.length, 1);
  assert.equal(h.mock.sentMessages[0].DEXCOM_VALUE, 128);
});

test('index.js: silent ready seeding sends 0 BLE packets when fresh cache matches', (t) => {
  const cachedTs = BASE_NOW_SEC - 20;
  const h = createIndexHarness({
    initialStorage: {
      LAST_DEXCOM_TS: String(cachedTs),
      LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
      LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
    }
  });
  t.after(h.cleanup);

  h.mock.emit('ready', {});
  h.clock.advanceBy(h.exports.READY_DEFER_MS);
  assert.equal(h.mock.subscriptions.length, 1);
  assert.equal(h.mock.subscriptions[0].category, 'health');

  // Same cached reading -> 0 BLE packets
  h.mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: cachedTs, value: 120 }));
  assert.equal(h.mock.sentMessages.length, 0);

  // Newer reading -> pushes over BLE
  h.mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: cachedTs + 300, value: 132 }));
  assert.equal(h.mock.sentMessages.length, 1);
  assert.equal(h.mock.sentMessages[0].DEXCOM_VALUE, 132);
});

test('index.js: coalesced glucose + failing/timed-out weather still delivers glucose cleanly', (t) => {
  const h = createIndexHarness({
    initialStorage: {
      LAST_WEATHER_FETCH_MS: '0',
      WEATHER_UNIT: 'f'
    }
  });
  t.after(h.cleanup);

  h.mock.emit('appmessage', { payload: { REQUEST_DATA: 3, DEXCOM_TIMESTAMP: 0 } });
  const weatherSub = h.mock.subscriptions.find((s) => s.category === 'weather');
  const glucoseSub = h.mock.subscriptions.find((s) => s.category === 'health');
  assert.ok(weatherSub && glucoseSub);

  glucoseSub.onData(makeGlucoseEnvelope({ readingTs: BASE_NOW_SEC - 20, value: 145 }));
  h.clock.advanceBy(WEATHER_TIMEOUT_MS);

  assert.equal(weatherSub.unsubscribed, true);
  assert.equal(h.mock.sentMessages.length, 1);
  assert.equal(h.mock.sentMessages[0].DEXCOM_VALUE, 145);
  assert.equal(h.mock.sentMessages[0].WEATHER_STATUS, WEATHER_STATUS.NET_ERR);
});

test('index.js: configmessage getState & updateSettings (validation, instant window resize from cache, weather unit refresh)', async (t) => {
  const h = createIndexHarness({
    initialStorage: {
      WEATHER_UNIT: 'f',
      LAST_DEXCOM_TS: String(BASE_NOW_SEC - 20),
      LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS)
    }
  });
  t.after(h.cleanup);

  // Seed glucose cache via watch pull
  h.mock.emit('appmessage', { payload: { REQUEST_DATA: 1, DEXCOM_TIMESTAMP: 0 } });
  const gSub = h.mock.subscriptions[0];
  gSub.onData(makeGlucoseEnvelope({ readingTs: BASE_NOW_SEC - 20, value: 122 }));
  assert.equal(h.mock.sentMessages.length, 1);
  assert.equal(h.mock.sentMessages[0].DEXCOM_HISTORY.length, 48);

  // getState: valid shape, no credentials
  const state = await h.mock.sendConfigMessage({ type: 'getState' });
  assert.equal(state.ok, true);
  assert.equal('username' in state.settings, false);
  assert.equal('password' in state.settings, false);
  assert.equal(state.dataSources.pluginsSupported, true);
  assert.equal(state.dataSources.glucoseProviders.length, 1);
  assert.equal(state.dataSources.weatherProviders.length, 1);
  assert.equal(state.dataSources.glucoseStatus, 'ok');
  // Complete any non-blocking preferences/units read kicked off by getState
  const prefSub = h.mock.subscriptions.find((s) => s.category === 'preferences');
  if (prefSub && !prefSub.unsubscribed) {
    prefSub.onData({ instances: [{ properties: { temperature: { shortText: { text: 'F' } } } }] });
  }

  // Invalid range rejected
  const bad = await h.mock.sendConfigMessage({
    type: 'updateSettings',
    settings: { CGM_TARGET_MIN: '190', CGM_TARGET_MAX: '120' }
  });
  assert.equal(bad.ok, false);
  assert.equal(h.storage.getItem('CGM_TARGET_MIN'), null);

  // Instant plotWindowChanged resize (2h -> 6h) served from cache with 0 extra health/glucose subscriptions
  const healthSubsBefore = h.mock.subscriptions.filter((s) => s.category === 'health').length;
  const msgCountBefore = h.mock.sentMessages.length;
  const winRes = await h.mock.sendConfigMessage({
    type: 'updateSettings',
    settings: { CGM_PLOT_WINDOW_HR: 6 }
  });
  assert.equal(winRes.ok, true);
  assert.equal(winRes.synced, true);
  assert.equal(h.mock.subscriptions.filter((s) => s.category === 'health').length, healthSubsBefore);
  assert.equal(h.mock.sentMessages.length, msgCountBefore + 1);
  assert.equal(h.mock.sentMessages[h.mock.sentMessages.length - 1].CGM_PLOT_WINDOW_MIN, 360);
  assert.equal(h.mock.sentMessages[h.mock.sentMessages.length - 1].DEXCOM_HISTORY.length, 144);

  // weatherUnitChanged triggers one-shot weather/location refresh
  const weatherBefore = h.mock.subscriptions.filter((s) => s.category === 'weather').length;
  const unitPromise = h.mock.sendConfigMessage({
    type: 'updateSettings',
    settings: { WEATHER_UNIT: 'c' }
  });
  const wSub = h.mock.subscriptions.filter((s) => s.category === 'weather')[weatherBefore];
  assert.ok(wSub, 'expected one-shot weather refresh on weatherUnitChanged');
  wSub.onData({
    instances: [{ properties: { temperature: { numericValue: { value: 68, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
  });
  const unitRes = await unitPromise;
  assert.equal(unitRes.ok, true);
  assert.equal(wSub.unsubscribed, true);
  assert.equal(h.mock.sentMessages[h.mock.sentMessages.length - 1].WEATHER_TEMP, 20);
});

// ============================================================================
// 5. config.html, settings_logic.js, and package.json Assertions
// ============================================================================

test('config.html: strict CSP, pinch-to-zoom viewport, zero forbidden patterns, and valid JS syntax', () => {
  const html = fs.readFileSync(CONFIG_HTML_PATH, 'utf8');

  // Strict CSP meta tag
  const cspMatch = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  assert.ok(cspMatch, 'config.html must define a CSP meta tag');
  assert.ok(cspMatch[1].includes("default-src 'none'"));
  assert.ok(cspMatch[1].includes("form-action 'none'"));
  assert.ok(cspMatch[1].includes("base-uri 'none'"));

  // Pinch-to-zoom allowed
  const vpMatch = html.match(/<meta\s+name="viewport"\s+content="([^"]+)"/i);
  assert.ok(vpMatch, 'config.html must define viewport meta tag');
  assert.equal(/user-scalable\s*=\s*no/i.test(vpMatch[1]), false);
  assert.equal(/maximum-scale/i.test(vpMatch[1]), false);

  // Forbidden DOM/auth/leak patterns
  for (const [label, re] of [
    ['innerHTML', /\binnerHTML\b/],
    ['outerHTML', /\bouterHTML\b/],
    ['insertAdjacentHTML', /\binsertAdjacentHTML\b/],
    ['document.write', /\bdocument\.write\b/],
    ['eval(', /\beval\s*\(/],
    ['pebblejs://', /pebblejs:\/\//i],
    ['return_to', /\breturn_to\b/i],
    ['password input', /type\s*=\s*["']password["']/i],
    ['DEXCOM_USERNAME', /DEXCOM_USERNAME/],
    ['DEXCOM_PASSWORD', /DEXCOM_PASSWORD/],
    ['username', /\busername\b/i],
    ['password', /\bpassword\b/i],
    ['Dexcom CGM', /Dexcom CGM/],
    ['health/glucose', /health\/glucose/],
    ['weather/location', /weather\/location/],
    ['preferences/units', /preferences\/units/],
    ['em-dash', /\u2014|\\u2014/],
    ['en-dash', /\u2013|\\u2013/]
  ]) {
    assert.equal(re.test(html), false, `config.html must not contain ${label}`);
  }
  assert.ok(html.includes(DEXCOM_PLUGIN_NAME), 'config.html must name Pebble Dexcom Plugin');
  assert.ok(html.includes('https://apps.repebble.com/pebble-dexcom-plugin_397ea2c271564bb8b4f70c01'), 'config.html must include Pebble Dexcom Plugin store URL');
  assert.ok(html.includes('Pebble.openUrl'), 'config.html must call Pebble.openUrl for store deep link');

  // Inline script parses cleanly
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'config.html must contain an inline <script>');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  // Dual-unit segmented control & text threshold inputs
  assert.ok(html.includes('id="glucose-unit-group"'));
  assert.ok(html.includes('role="radiogroup"'));
  assert.ok(html.includes('id="unit-mgdl"'));
  assert.ok(html.includes('id="unit-mmol"'));
  assert.ok(html.includes('role="radio"'));
  assert.ok(html.includes('id="sec-target"'));
  assert.ok(html.includes('id="plot-range-heading"'));
  assert.equal(/<input[^>]*type\s*=\s*["']number["']/i.test(html), false, 'threshold inputs must use type="text" instead of type="number"');
  for (const id of ['target-min', 'target-max', 'plot-min', 'plot-max']) {
    const re = new RegExp(`id="${id}"[^>]*type="text"`);
    assert.ok(re.test(html), `${id} must be type="text"`);
  }
});

test('package.json & repo invariants: v1.0.0 manifestVersion 2, no Internet permission, no credentials, settings_html.js deleted', () => {
  const pkgText = fs.readFileSync(PKG_PATH, 'utf8');
  const pkg = JSON.parse(pkgText);

  assert.equal(pkg.version, '1.0.0');
  assert.equal(pkg.pebble.manifestVersion, 2);

  const perms = pkg.pebble.usesPermissions || [];
  assert.equal(perms.some((p) => String(p.name).toLowerCase() === 'internet'), false, 'must have zero Internet permissions');
  const dexPerm = perms.find((p) => p.name === 'ReadDexcomGlucose');
  assert.ok(dexPerm, 'expected required ReadDexcomGlucose permission');
  assert.equal(dexPerm.plugin, DEXCOM_PLUGIN_UUID);
  assert.equal(dexPerm.required, true);
  const loc = perms.find((p) => p.name === 'Location');
  assert.ok(loc, 'expected optional Location permission');
  assert.equal(loc.required, false);

  const uuids = pkgText.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
  assert.deepEqual(uuids, [pkg.pebble.uuid, DEXCOM_PLUGIN_UUID], 'package.json must contain only watchface UUID and DEXCOM_PLUGIN_UUID');

  assert.equal(pkg.pebble.messageKeys.includes('DEXCOM_USERNAME'), false);
  assert.equal(pkg.pebble.messageKeys.includes('DEXCOM_PASSWORD'), false);
  assert.equal(fs.existsSync(SETTINGS_HTML_PATH), false, 'src/pkjs/settings_html.js must be deleted');
});

test('settings_logic.js: pure formatting and validation helpers', () => {
  assert.equal(settingsLogicMod.formatHour12(0), '12:00 AM');
  assert.equal(settingsLogicMod.formatHour12(13), '1:00 PM');
  assert.equal(settingsLogicMod.formatWindowHr(0.5), '30 min');
  assert.equal(settingsLogicMod.formatWindowHr(1), '1 hr');
  assert.equal(settingsLogicMod.formatWindowHr(2.5), '2.5 hrs');
  assert.equal(settingsLogicMod.validateTargetRange('80', '180').valid, true);
  assert.equal(settingsLogicMod.validateTargetRange('180', '180').valid, false);
  assert.equal(settingsLogicMod.validatePlotRange('60', '240').valid, true);
  assert.equal(settingsLogicMod.validatePlotRange('39', '240').valid, false);
});

test('Dual-unit glucose: settings_logic.js conversions, 201-value round-trip, parseMmolTenths, and validators', () => {
  assert.equal(settingsLogicMod.GLUCOSE_UNIT_MGDL, 'mgdl');
  assert.equal(settingsLogicMod.GLUCOSE_UNIT_MMOL, 'mmol');
  assert.equal(settingsLogicMod.MMOL_THRESH_MIN, 2.2);
  assert.equal(settingsLogicMod.MMOL_THRESH_MAX, 22.2);

  assert.equal(settingsLogicMod.normalizeGlucoseUnit('mmol'), 'mmol');
  assert.equal(settingsLogicMod.normalizeGlucoseUnit('mgdl'), 'mgdl');
  assert.equal(settingsLogicMod.normalizeGlucoseUnit('MMOL'), 'mgdl');
  assert.equal(settingsLogicMod.normalizeGlucoseUnit('mmol/L'), 'mgdl');
  assert.equal(settingsLogicMod.normalizeGlucoseUnit(null), 'mgdl');
  assert.equal(settingsLogicMod.normalizeGlucoseUnit(1), 'mgdl');

  // 201-value round-trip (2.2..22.2 -> mg/dL -> mmol/L tenths) with 0 failures
  for (let m10 = 22; m10 <= 222; m10++) {
    const mgdl = settingsLogicMod.mmol10ToMgdl(m10);
    const back = settingsLogicMod.mgdlToMmol10(mgdl);
    assert.equal(back, m10, `round-trip failed for ${(m10 / 10).toFixed(1)} mmol/L (mg/dL=${mgdl})`);
  }
  assert.equal(settingsLogicMod.mmol10ToMgdl(22), 40);
  assert.equal(settingsLogicMod.mmol10ToMgdl(222), 400);
  assert.equal(settingsLogicMod.mgdlToMmol10(0), 0);
  assert.equal(settingsLogicMod.mgdlToMmol10(-10), 0);
  assert.equal(settingsLogicMod.mgdlToMmol10(NaN), 0);
  assert.equal(settingsLogicMod.mmol10ToMgdl(0), 0);
  assert.equal(settingsLogicMod.mmol10ToMgdl(-5), 0);

  assert.equal(settingsLogicMod.formatGlucoseForUnit(180, 'mmol'), '10.0');
  assert.equal(settingsLogicMod.formatGlucoseForUnit(80, 'mmol'), '4.4');
  assert.equal(settingsLogicMod.formatGlucoseForUnit(60, 'mmol'), '3.3');
  assert.equal(settingsLogicMod.formatGlucoseForUnit(240, 'mmol'), '13.3');
  assert.equal(settingsLogicMod.formatGlucoseForUnit(180, 'mgdl'), '180');
  assert.equal(settingsLogicMod.formatGlucoseForUnit(80.4, 'mgdl'), '80');

  assert.equal(settingsLogicMod.parseMmolTenths('4'), 40);
  assert.equal(settingsLogicMod.parseMmolTenths('10'), 100);
  assert.equal(settingsLogicMod.parseMmolTenths('4.4'), 44);
  assert.equal(settingsLogicMod.parseMmolTenths('4,4'), 44);
  assert.equal(settingsLogicMod.parseMmolTenths(' 10.0 '), 100);
  for (const bad of [null, undefined, '', '   ', '-4.4', '4.45', '4.', '.4', 'abc', '+4.4', '1e2']) {
    assert.equal(settingsLogicMod.parseMmolTenths(bad), null, `expected null for ${String(bad)}`);
  }

  // mmol/L target & plot validation
  const tOk = settingsLogicMod.validateTargetRange('4', '10,0', 'mmol');
  assert.equal(tOk.valid, true);
  assert.equal(tOk.min, 72);
  assert.equal(tOk.max, 180);
  assert.equal(tOk.displayMin, '4.0');
  assert.equal(tOk.displayMax, '10.0');

  assert.equal(settingsLogicMod.validateTargetRange('4.45', '10.0', 'mmol').error,
    'Enter numbers with up to 1 decimal place between 2.2 and 22.2 mmol/L.');
  assert.equal(settingsLogicMod.validateTargetRange('2.1', '10.0', 'mmol').error,
    'Target Low must be between 2.2 and 22.2 mmol/L.');
  assert.equal(settingsLogicMod.validateTargetRange('25.0', '10.0', 'mmol').error,
    'Target Low must be 2.2 to 22.2 mmol/L (and below Target High).');
  assert.equal(settingsLogicMod.validateTargetRange('25.0', '10.0', 'mmol').invalidMin, true);
  assert.equal(settingsLogicMod.validateTargetRange('25.0', '10.0', 'mmol').invalidMax, false);
  assert.equal(settingsLogicMod.validateTargetRange('4.0', '22.3', 'mmol').error,
    'Target High must be between 2.2 and 22.2 mmol/L.');
  assert.equal(settingsLogicMod.validateTargetRange('2.1', '22.3', 'mmol').error,
    'Values must be between 2.2 and 22.2 mmol/L.');
  assert.equal(settingsLogicMod.validateTargetRange('10', '10.0', 'mmol').error,
    'Target Low (10.0) must be less than Target High (10.0).');

  const pOk = settingsLogicMod.validatePlotRange('3.0', '14.0', 'mmol');
  assert.equal(pOk.valid, true);
  assert.equal(pOk.min, 54);
  assert.equal(pOk.max, 252);
  assert.equal(settingsLogicMod.validatePlotRange('14.0', '10.0', 'mmol').error,
    'Bottom (14.0) must be less than Top (10.0).');
  assert.equal(settingsLogicMod.validatePlotRange('60', '240', 'mgdl').valid, true);
  assert.equal(settingsLogicMod.validatePlotRange('60', '60').error,
    'Bottom (60) must be less than Top (60).');
});

test('Dual-unit glucose: index.js allow-list, presets, customized preservation, upgrade detection, and zero fetches', async (t) => {
  const h = createIndexHarness({
    initialStorage: {
      LAST_WEATHER_FETCH_MS: '0',
      LAST_DEXCOM_TS: String(BASE_NOW_SEC - 20),
      LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK)
    }
  });
  t.after(h.cleanup);

  assert.equal(h.exports.DEFAULT_GLUCOSE_UNIT, 'mgdl');
  assert.deepEqual(h.exports.DEFAULT_MMOL_THRESHOLDS, {
    plot_min: 54,
    target_min: 72,
    target_max: 180,
    plot_max: 252
  });
  assert.equal(h.exports.loadStoredGlucoseUnit(h.storage), 'mgdl');
  assert.equal(h.exports.glucoseUnitToWire('mgdl'), 0);
  assert.equal(h.exports.glucoseUnitToWire('mmol'), 1);
  assert.equal(h.exports.isThresholdsCustomized(h.storage), false);

  const state0 = await h.mock.sendConfigMessage({ type: 'getState' });
  assert.equal(state0.settings.glucoseUnit, 'mgdl');
  assert.equal(state0.settings.thresholdsCustomized, false);

  // Invalid values fail closed without mutating stored unit or thresholds
  for (const badUnit of ['invalid', 'MMOL', 'mmol/L', 'mg/dL', '', 1, true]) {
    const res = await h.mock.sendConfigMessage({
      type: 'updateSettings',
      settings: { CGM_GLUCOSE_UNIT: badUnit }
    });
    assert.equal(res.ok, true);
    assert.equal(res.glucoseUnit, 'mgdl');
    assert.equal(h.storage.getItem('CGM_GLUCOSE_UNIT'), null);
    assert.deepEqual(res.thresholds, { plot_min: 60, target_min: 80, target_max: 180, plot_max: 240 });
  }

  // Switching to mmol when uncustomized applies 54/72/180/252, keeps customized=false, 0 Dexcom/weather fetches
  const subsBefore = h.mock.subscriptions.length;
  const rMmol = await h.mock.sendConfigMessage({
    type: 'updateSettings',
    settings: { CGM_GLUCOSE_UNIT: 'mmol' }
  });
  assert.equal(rMmol.ok, true);
  assert.equal(rMmol.synced, true);
  assert.equal(rMmol.glucoseUnit, 'mmol');
  assert.equal(rMmol.thresholdsCustomized, false);
  assert.deepEqual(rMmol.thresholds, { plot_min: 54, target_min: 72, target_max: 180, plot_max: 252 });
  assert.equal(h.storage.getItem('CGM_THRESHOLDS_CUSTOMIZED'), 'false');
  assert.equal(h.mock.subscriptions.length, subsBefore, 'unit change must trigger zero Dexcom/weather subscriptions');
  const lastMsg1 = h.mock.sentMessages[h.mock.sentMessages.length - 1];
  assert.equal(lastMsg1.CGM_GLUCOSE_UNIT, 1);
  assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '54,72,180,252|120|0,20,7|0|1|0');

  // Switching back to mgdl when still uncustomized restores 60/80/180/240
  const rMgdl = await h.mock.sendConfigMessage({
    type: 'updateSettings',
    settings: { CGM_GLUCOSE_UNIT: 'mgdl' }
  });
  assert.equal(rMgdl.glucoseUnit, 'mgdl');
  assert.equal(rMgdl.thresholdsCustomized, false);
  assert.deepEqual(rMgdl.thresholds, { plot_min: 60, target_min: 80, target_max: 180, plot_max: 240 });
  assert.equal(h.mock.sentMessages[h.mock.sentMessages.length - 1].CGM_GLUCOSE_UNIT, 0);
  assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '60,80,180,240|120|0,20,7|0|0|0');

  // Editing a threshold marks customized=true; subsequent unit toggles preserve exact mg/dL thresholds
  const rEdit = await h.mock.sendConfigMessage({
    type: 'updateSettings',
    settings: { CGM_TARGET_MIN: '70', CGM_TARGET_MAX: '165' }
  });
  assert.equal(rEdit.thresholdsCustomized, true);
  assert.equal(h.storage.getItem('CGM_THRESHOLDS_CUSTOMIZED'), 'true');
  assert.deepEqual(rEdit.thresholds, { plot_min: 60, target_min: 70, target_max: 165, plot_max: 240 });

  const subsBeforeCustomToggle = h.mock.subscriptions.length;
  const rToggle1 = await h.mock.sendConfigMessage({
    type: 'updateSettings',
    settings: { CGM_GLUCOSE_UNIT: 'mmol' }
  });
  assert.equal(rToggle1.thresholdsCustomized, true);
  assert.deepEqual(rToggle1.thresholds, { plot_min: 60, target_min: 70, target_max: 165, plot_max: 240 });
  const rToggle2 = await h.mock.sendConfigMessage({
    type: 'updateSettings',
    settings: { CGM_GLUCOSE_UNIT: 'mgdl' }
  });
  assert.deepEqual(rToggle2.thresholds, { plot_min: 60, target_min: 70, target_max: 165, plot_max: 240 });
  assert.equal(h.mock.subscriptions.length, subsBeforeCustomToggle);

  // Upgraded user detection: unset flag + non-default threshold -> customized=true; legacy plot_max 300 -> 240 uncustomized
  const upgradedCustom = createStorage({ CGM_TARGET_MIN: '75' });
  assert.equal(h.exports.isThresholdsCustomized(upgradedCustom), true);
  const upgradedLegacy300 = createStorage({ CGM_PLOT_MAX: '300' });
  assert.equal(h.exports.isThresholdsCustomized(upgradedLegacy300), false);
  assert.equal(upgradedLegacy300.getItem('CGM_PLOT_MAX'), '240');
});

test('Dual-unit glucose: config.html DOM behavior (toggles, presets, canonical preservation, pre-blur commit, invalid reset, blur format)', async () => {
  const vm = require('node:vm');
  const html = fs.readFileSync(CONFIG_HTML_PATH, 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  function createMockDomHarness(initialStateReply) {
    const elements = new Map();
    const docListeners = new Map();
    const winListeners = new Map();
    const sentMessages = [];
    let timers = [];
    let nextTimerId = 1;

    function makeEl(id, initialValue = '') {
      const attrs = new Map();
      const listeners = new Map();
      const children = [];
      const el = {
        id,
        value: initialValue,
        checked: false,
        disabled: false,
        className: '',
        textContent: '',
        focused: false,
        children,
        get firstChild() { return children.length ? children[0] : null; },
        appendChild(child) { children.push(child); return child; },
        removeChild(child) {
          const idx = children.indexOf(child);
          if (idx !== -1) children.splice(idx, 1);
          return child;
        },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
        addEventListener(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        dispatch(ev, extra = {}) {
          const fns = listeners.get(ev) || [];
          const eventObj = { preventDefault() {}, ...extra };
          for (const fn of fns) fn(eventObj);
        },
        focus() { el.focused = true; },
        blur() { el.dispatch('blur'); }
      };
      elements.set(id, el);
      return el;
    }

    for (const [id, val] of [
      ['status-banner', ''], ['status-banner-text', ''], ['sources-list', ''],
      ['plugins-compat-note', ''], ['unit-mgdl', ''], ['unit-mmol', ''],
      ['sec-target', 'Target Range (mg/dL)'], ['plot-range-heading', 'Graph Range (mg/dL)'],
      ['target-min', '80'], ['target-max', '180'], ['target-msg', ''],
      ['plot-window', '2'], ['plot-window-val', '2 hrs'],
      ['plot-min', '60'], ['plot-max', '240'], ['plot-msg', ''],
      ['dynamic-min', ''], ['dynamic-max', ''], ['theme-mode', '0'], ['dark-schedule-wrap', ''],
      ['dark-start', '20'], ['dark-end', '7'], ['weather-unit', 'auto']
    ]) {
      makeEl(id, val);
    }

    let state = {
      glucoseUnit: initialStateReply.glucoseUnit || 'mgdl',
      thresholdsCustomized: Boolean(initialStateReply.thresholdsCustomized),
      plotMin: initialStateReply.plotMin !== undefined ? initialStateReply.plotMin : 60,
      targetMin: initialStateReply.targetMin !== undefined ? initialStateReply.targetMin : 80,
      targetMax: initialStateReply.targetMax !== undefined ? initialStateReply.targetMax : 180,
      plotMax: initialStateReply.plotMax !== undefined ? initialStateReply.plotMax : 240,
      plotWindowHr: 2,
      plotDynamicMin: false,
      plotDynamicMax: false,
      themeMode: 0,
      themeDarkStart: 20,
      themeDarkEnd: 7,
      weatherUnit: 'auto'
    };

    const pebble = {
      sendMessage(target, msg) {
        sentMessages.push(msg);
        if (msg.type === 'getState') {
          return Promise.resolve({
            ok: true,
            settings: { ...state },
            dataSources: {
              pluginsSupported: true,
              dexcomPluginInstalled: true,
              glucoseProviders: [{ name: DEXCOM_PLUGIN_NAME }],
              weatherProviders: [{ name: 'Weather' }],
              glucoseProviderName: DEXCOM_PLUGIN_NAME,
              weatherProviderName: 'Weather',
              glucoseStatus: 'ok',
              weatherStatus: 'ok'
            }
          });
        }
        if (msg.type === 'updateSettings') {
          const s = msg.settings;
          const prevUnit = state.glucoseUnit;
          const unitChanged = s.CGM_GLUCOSE_UNIT && s.CGM_GLUCOSE_UNIT !== prevUnit;
          const hadThresh = ('CGM_TARGET_MIN' in s) || ('CGM_PLOT_MIN' in s);
          if ('CGM_TARGET_MIN' in s) {
            state.targetMin = Number(s.CGM_TARGET_MIN);
            state.targetMax = Number(s.CGM_TARGET_MAX);
          }
          if ('CGM_PLOT_MIN' in s) {
            state.plotMin = Number(s.CGM_PLOT_MIN);
            state.plotMax = Number(s.CGM_PLOT_MAX);
          }
          if (hadThresh) {
            state.thresholdsCustomized = true;
          } else if (unitChanged && !state.thresholdsCustomized) {
            if (s.CGM_GLUCOSE_UNIT === 'mmol') {
              state.plotMin = 54; state.targetMin = 72; state.targetMax = 180; state.plotMax = 252;
            } else {
              state.plotMin = 60; state.targetMin = 80; state.targetMax = 180; state.plotMax = 240;
            }
          }
          state.glucoseUnit = s.CGM_GLUCOSE_UNIT;
          return Promise.resolve({
            ok: true,
            synced: true,
            glucoseUnit: state.glucoseUnit,
            thresholdsCustomized: state.thresholdsCustomized,
            thresholds: {
              plot_min: state.plotMin,
              target_min: state.targetMin,
              target_max: state.targetMax,
              plot_max: state.plotMax
            }
          });
        }
        return Promise.resolve({ ok: false });
      },
      addEventListener() {}
    };

    const sandbox = {
      document: {
        hidden: false,
        getElementById(id) { return elements.get(id) || null; },
        createElement(tag) { return makeEl(`__tmp_${tag}_${Math.random()}`); },
        createTextNode(text) { return { textContent: String(text) }; },
        addEventListener(ev, fn) {
          if (!docListeners.has(ev)) docListeners.set(ev, []);
          docListeners.get(ev).push(fn);
        }
      },
      window: null,
      Pebble: pebble,
      setTimeout(fn) {
        const id = nextTimerId++;
        timers.push({ id, fn });
        return id;
      },
      clearTimeout(id) {
        timers = timers.filter((t) => t.id !== id);
      },
      Promise, Number, String, Boolean, Math, Array, Object, RegExp, Error, isFinite, parseInt
    };
    sandbox.window = {
      Pebble: pebble,
      addEventListener(ev, fn) {
        if (!winListeners.has(ev)) winListeners.set(ev, []);
        winListeners.get(ev).push(fn);
      }
    };

    vm.runInNewContext(scriptMatch[1], sandbox);
    return {
      el: (id) => elements.get(id),
      sentMessages,
      getState: () => ({ ...state }),
      async flushMicrotasks() {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      },
      flushTimers() {
        const copy = timers.slice();
        timers = [];
        for (const t of copy) t.fn();
      }
    };
  }

  // 1) Uncustomized defaults switching + headings + inputmode + keyboard toggle
  {
    const dom = createMockDomHarness({ glucoseUnit: 'mgdl', thresholdsCustomized: false });
    await dom.flushMicrotasks();
    assert.equal(dom.el('target-min').value, '80');
    assert.equal(dom.el('unit-mgdl').getAttribute('aria-checked'), 'true');
    assert.equal(dom.el('target-min').getAttribute('inputmode'), 'numeric');

    dom.el('unit-mmol').dispatch('click');
    await dom.flushMicrotasks();
    assert.equal(dom.el('sec-target').textContent, 'Target Range (mmol/L)');
    assert.equal(dom.el('plot-range-heading').textContent, 'Graph Range (mmol/L)');
    assert.equal(dom.el('target-min').getAttribute('inputmode'), 'decimal');
    assert.equal(dom.el('unit-mmol').getAttribute('aria-checked'), 'true');
    assert.equal(dom.el('unit-mgdl').getAttribute('aria-checked'), 'false');
    assert.equal(dom.el('plot-min').value, '3.0');
    assert.equal(dom.el('target-min').value, '4.0');
    assert.equal(dom.el('target-max').value, '10.0');
    assert.equal(dom.el('plot-max').value, '14.0');
    const lastUpd = dom.sentMessages[dom.sentMessages.length - 1].settings;
    assert.equal(lastUpd.CGM_GLUCOSE_UNIT, 'mmol');
    assert.equal('CGM_TARGET_MIN' in lastUpd, false);
    assert.equal('CGM_PLOT_MIN' in lastUpd, false);

    // ArrowLeft toggles back to mg/dL and restores 60/80/180/240
    dom.el('unit-mmol').dispatch('keydown', { key: 'ArrowLeft' });
    await dom.flushMicrotasks();
    assert.equal(dom.el('unit-mgdl').focused, true);
    assert.equal(dom.el('sec-target').textContent, 'Target Range (mg/dL)');
    assert.equal(dom.el('plot-min').value, '60');
    assert.equal(dom.el('target-min').value, '80');
    assert.equal(dom.el('target-max').value, '180');
    assert.equal(dom.el('plot-max').value, '240');
  }

  // 2) Customized lossless repeated toggling + single-field mmol/L canonical preservation (13.3 -> 14.0 keeps 3.3 at 60 mg/dL)
  {
    const dom = createMockDomHarness({
      glucoseUnit: 'mgdl',
      thresholdsCustomized: true,
      plotMin: 60,
      targetMin: 70,
      targetMax: 180,
      plotMax: 240
    });
    await dom.flushMicrotasks();
    for (let i = 0; i < 3; i++) {
      dom.el('unit-mmol').dispatch('click');
      await dom.flushMicrotasks();
      assert.equal(dom.el('plot-min').value, '3.3');
      assert.equal(dom.el('plot-max').value, '13.3');
      dom.el('unit-mgdl').dispatch('click');
      await dom.flushMicrotasks();
      assert.equal(dom.el('plot-min').value, '60');
      assert.equal(dom.el('target-min').value, '70');
      assert.equal(dom.el('target-max').value, '180');
      assert.equal(dom.el('plot-max').value, '240');
    }

    // Switch to mmol, edit ONLY plot max 13.3 -> 14, blur normalizes to 14.0 and keeps plot min at canonical 60 mg/dL
    dom.el('unit-mmol').dispatch('click');
    await dom.flushMicrotasks();
    dom.el('plot-max').value = '14';
    dom.el('plot-max').dispatch('input');
    dom.el('plot-max').dispatch('blur');
    assert.equal(dom.el('plot-max').value, '14.0');
    dom.flushTimers();
    await dom.flushMicrotasks();
    const editPayload = dom.sentMessages[dom.sentMessages.length - 1].settings;
    assert.equal(editPayload.CGM_PLOT_MIN, '60', 'untouched 3.3 must remain canonical 60 mg/dL');
    assert.equal(editPayload.CGM_PLOT_MAX, '252');

    // Comma decimal blur normalizes to dot 1 decimal
    dom.el('target-min').value = '4,4';
    dom.el('target-min').dispatch('blur');
    assert.equal(dom.el('target-min').value, '4.4');
  }

  // 3) Pre-blur edit commit before unit toggle + invalid state reset on unit toggle
  {
    const dom = createMockDomHarness({ glucoseUnit: 'mgdl', thresholdsCustomized: false });
    await dom.flushMicrotasks();
    dom.el('target-min').value = '85';
    dom.el('target-min').dispatch('input');
    // Toggle before blur / debounce expiry
    dom.el('unit-mmol').dispatch('click');
    await dom.flushMicrotasks();
    const commitMsg = dom.sentMessages[dom.sentMessages.length - 1].settings;
    assert.equal(commitMsg.CGM_GLUCOSE_UNIT, 'mmol');
    assert.equal(commitMsg.CGM_TARGET_MIN, '85');
    assert.equal(commitMsg.CGM_TARGET_MAX, '180');
    assert.equal(dom.el('target-min').value, '4.7');
    assert.equal(dom.el('target-max').value, '10.0');
    assert.equal(dom.getState().thresholdsCustomized, true);

    // Invalid input cleared on unit toggle
    dom.el('target-min').value = 'abc';
    dom.el('target-min').dispatch('blur');
    assert.equal(dom.el('target-min').className, 'invalid');
    assert.ok(dom.el('target-msg').textContent.length > 0);
    dom.el('unit-mgdl').dispatch('click');
    await dom.flushMicrotasks();
    assert.equal(dom.el('target-min').className, '');
    assert.equal(dom.el('target-msg').textContent, '');
    assert.equal(dom.el('target-min').value, '85');
    assert.equal(dom.el('target-max').value, '180');
  }
});

test('Audit regressions: PHI clearing, hybrid LOW/HIGH, steady-state core props, delta coalescing, weather sentinels & persisted cooldown', (t) => {
  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  // 1) lastEnvelopeCache cleared on SETUP/AUTH_ERR/PERMISSION_DENIED/dispose
  const mock = createMockPebble({ forbidden });
  const adapter = new GlucosePluginAdapter({
    pebble: mock.pebble,
    nowFn: clock.nowMs,
    getPlotWindowMin: () => 120
  });
  adapter.attachSilent(0);
  mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: clock.nowSec() - 20, value: 130 }));
  assert.ok(adapter.buildPayloadForWindow(120, clock.nowSec()));
  mock.subscriptions[0].onData(makeGlucoseEnvelope({ status: 'denied', includeScalar: false, includeHistory: false }));
  assert.equal(adapter.getStatusSummary().statusReason, 'permission_denied');
  assert.equal(adapter.buildPayloadForWindow(120, clock.nowSec()), null);

  mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: clock.nowSec() - 10, value: 135 }));
  assert.ok(adapter.buildPayloadForWindow(120, clock.nowSec()));
  mock.subscriptions[0].onData(makeGlucoseEnvelope({ status: 'auth', includeScalar: false, includeHistory: false }));
  assert.equal(adapter.buildPayloadForWindow(120, clock.nowSec()), null);
  adapter.dispose();

  // 2) Steady-state subscription omits 'history'
  const mockCore = createMockPebble({ forbidden });
  const coreAdapter = new GlucosePluginAdapter({ pebble: mockCore.pebble, nowFn: clock.nowMs });
  coreAdapter.attachSilent(clock.nowSec() - 120, DEXCOM_STATUS.OK);
  assert.equal(mockCore.subscriptions[0].properties.includes('history'), false);
  coreAdapter.dispose();

  // 3) Hybrid LOW/HIGH with numericValue.value = null + shortText
  const hybridLow = parseGlucosePluginEnvelope({
    instances: [{
      properties: {
        status: { shortText: { text: 'ok' } },
        value: { numericValue: { value: null, unit: 'mg/dl' }, shortText: { text: 'LOW' } },
        time: { timestamp: { value: clock.nowSec() - 15 } }
      }
    }]
  }, clock.nowSec());
  assert.equal(hybridLow.status, DEXCOM_STATUS.OK);
  assert.equal(hybridLow.value, 39);

  // 4) canCoalesceAppMessage rejects 0xFFFE delta onto queued full history
  const indexMod = require(INDEX_PATH);
  assert.equal(
    indexMod.canCoalesceAppMessage(
      { DEXCOM_VALUE: 120, DEXCOM_HISTORY: [100, 0, 110, 0, 120, 0] },
      { DEXCOM_VALUE: 125, DEXCOM_HISTORY: [0xFE, 0xFF, 125, 0] }
    ),
    false
  );

  // 5) Weather rejects sentinel temps and persists PERMISSION_DENIED cooldown across adapter instances
  assert.equal(
    parseWeatherPluginEnvelope({ instances: [{ properties: { temperature: { numericValue: { value: -999, unit: 'F' } } } }] }, 'f', BASE_NOW_MS).ok,
    false
  );
  const wStorage = createStorage();
  const wMock1 = createMockPebble({ forbidden });
  const w1 = new WeatherPluginAdapter({ pebble: wMock1.pebble, storage: wStorage, nowFn: clock.nowMs });
  w1.fetchWeatherOneShot('f', () => {});
  wMock1.subscriptions[0].onError({ code: 'PERMISSION_DENIED' });
  w1.dispose();
  const wMock2 = createMockPebble({ forbidden });
  const w2 = new WeatherPluginAdapter({ pebble: wMock2.pebble, storage: wStorage, nowFn: clock.nowMs });
  assert.equal(w2.isPermissionDenied(clock.nowMs()), true);
  w2.dispose();
});

test('Round 2 regressions: core-only history upgrade, __proto__ guard, throwing storage, weather cooldown/backoff, lagAbsorb, AUTH_ERR attachSilent, async discovery throw', async (t) => {
  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  const indexMod = require(INDEX_PATH);

  // 1) Core-only sub upgrades to full history on >450s gap, nodata, or missing scalar without corrupting cache
  const mockCore = createMockPebble({ forbidden });
  const pushed = [];
  const coreAdapter = new GlucosePluginAdapter({
    pebble: mockCore.pebble,
    nowFn: clock.nowMs,
    getPlotWindowMin: () => 120,
    onUnsolicitedPayload: (p) => pushed.push(p)
  });
  const seedTs = clock.nowSec() - 30;
  coreAdapter.attachSilent(seedTs, DEXCOM_STATUS.OK);
  assert.equal(mockCore.subscriptions[0].properties.includes('history'), false);
  // Seed full cache from explicit history envelope
  mockCore.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: seedTs, value: 120, includeHistory: true }));
  assert.ok(coreAdapter.buildPayloadForWindow(120, clock.nowSec()));
  // 10m gap without history on active core-only sub -> MUST upgrade to GLUCOSE_PROPERTIES, NOT emit 1-point full history!
  clock.advanceBy(600 * 1000);
  const subsBeforeUpgrade = mockCore.subscriptions.length;
  mockCore.subscriptions[subsBeforeUpgrade - 1].onData(makeGlucoseEnvelope({ readingTs: seedTs + 600, value: 132, includeHistory: false }));
  assert.equal(pushed.length, 0);
  assert.equal(mockCore.subscriptions.length, subsBeforeUpgrade + 1);
  const upgradedSub = mockCore.subscriptions[mockCore.subscriptions.length - 1];
  assert.equal(upgradedSub.properties.includes('history'), true);
  // Now full envelope arrives -> pushes cleanly
  upgradedSub.onData(makeGlucoseEnvelope({ readingTs: seedTs + 600, value: 132, includeHistory: true }));
  assert.equal(pushed.length, 1);
  // nodata without history on fresh core-only sub -> upgrades instead of sending NONE
  const mockNodata = createMockPebble({ forbidden });
  const nodataPushed = [];
  const nodataAdapter = new GlucosePluginAdapter({
    pebble: mockNodata.pebble,
    nowFn: clock.nowMs,
    onUnsolicitedPayload: (p) => nodataPushed.push(p)
  });
  nodataAdapter.attachSilent(clock.nowSec() - 60, DEXCOM_STATUS.OK);
  mockNodata.subscriptions[0].onData(makeGlucoseEnvelope({ status: 'nodata', includeScalar: false, includeHistory: false }));
  assert.equal(nodataPushed.length, 0);
  assert.equal(mockNodata.subscriptions.length, 2);
  assert.equal(mockNodata.subscriptions[1].properties.includes('history'), true);
  coreAdapter.dispose();
  nodataAdapter.dispose();

  // 2) mergeAppMessageDicts blocks JSON-parsed __proto__ key
  const hostile = JSON.parse('{"__proto__":{"polluted":1},"DEXCOM_STATUS":4}');
  const target = {};
  indexMod.mergeAppMessageDicts(target, hostile);
  assert.equal(Object.getPrototypeOf(target), Object.prototype);
  assert.equal(({}).polluted, undefined);
  assert.equal(target.DEXCOM_STATUS, 4);

  // 3) Throwing localStorage does not crash loadStored* or processClaySettings
  const throwingStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError'); }
  };
  assert.equal(indexMod.loadStoredWeatherUnit(throwingStorage), 'auto');
  assert.equal(indexMod.loadStoredPlotDynamicMax(throwingStorage), false);
  assert.equal(indexMod.loadStoredPlotWindowMin(throwingStorage), 120);
  assert.equal(indexMod.loadStoredDexcomStatus(throwingStorage), null);
  assert.doesNotThrow(() => indexMod.processClaySettings({ CGM_TARGET_MIN: 70, CGM_TARGET_MAX: 150, WEATHER_UNIT: 'c' }, throwingStorage));

  // 4) WeatherPluginAdapter records cooldown on PLUGIN_UNAVAILABLE and clears future-skewed >2h cooldown
  const wStorage = createStorage();
  const wMock = createMockPebble({ forbidden });
  const w = new WeatherPluginAdapter({ pebble: wMock.pebble, storage: wStorage, nowFn: clock.nowMs });
  w.fetchWeatherOneShot('f', () => {});
  wMock.subscriptions[0].onError({ code: 'PLUGIN_UNAVAILABLE' });
  assert.equal(w.isPermissionDenied(clock.nowMs()), true);
  wStorage.setItem('WEATHER_PERMISSION_DENIED_UNTIL_MS', String(clock.nowMs() + 10 * 3600 * 1000));
  const wSkew = new WeatherPluginAdapter({ pebble: wMock.pebble, storage: wStorage, nowFn: clock.nowMs });
  assert.equal(wSkew.isPermissionDenied(clock.nowMs()), false);
  w.dispose();
  wSkew.dispose();

  // 5) isWeatherDue enforces exponential backoff (and 2h overnight cap)
  const expStorage = createStorage({
    LAST_WEATHER_FAIL_MS: String(BASE_NOW_MS),
    LAST_WEATHER_FAIL_BACKOFF_MS: String(960000)
  });
  assert.equal(indexMod.isWeatherDue(expStorage, BASE_NOW_MS + 300000), false);
  assert.equal(indexMod.isWeatherDue(expStorage, BASE_NOW_MS + 960000), true);
  const nightStorage = createStorage({
    LAST_WEATHER_FAIL_MS: String(NIGHT_NOW_MS),
    LAST_WEATHER_FAIL_BACKOFF_MS: String(1800000)
  });
  assert.equal(indexMod.isWeatherDue(nightStorage, NIGHT_NOW_MS + 1800000), false);
  assert.equal(indexMod.isWeatherDue(nightStorage, NIGHT_NOW_MS + 7200000), true);

  // 6) requestSnapshot for same overdue readingTs does not re-arm +20s lag-absorb
  const lagMock = createMockPebble({ forbidden });
  const lagAdapter = new GlucosePluginAdapter({ pebble: lagMock.pebble, nowFn: clock.nowMs });
  const overdueTs = clock.nowSec() - 365;
  lagAdapter.watchAckedTs = overdueTs;
  lagAdapter._lagAbsorbTs = overdueTs;
  lagAdapter.requestSnapshot(overdueTs, () => {}, false);
  lagMock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: overdueTs, value: 118 }));
  assert.equal(lagAdapter.lagFallbackTimer, null);
  lagAdapter.dispose();

  // 7) attachSilent(seedTs, AUTH_ERR) resets watchAckedTs = 0 so recovery emits full history
  const authMock = createMockPebble({ forbidden });
  const authPushed = [];
  const authAdapter = new GlucosePluginAdapter({
    pebble: authMock.pebble,
    nowFn: clock.nowMs,
    onUnsolicitedPayload: (p) => authPushed.push(p)
  });
  authAdapter.attachSilent(clock.nowSec() - 60, DEXCOM_STATUS.AUTH_ERR);
  assert.equal(authAdapter.watchAckedTs, 0);
  authMock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: clock.nowSec() - 20, value: 124 }));
  assert.equal(authPushed.length, 1);
  assert.ok(Array.isArray(authPushed[0].DEXCOM_HISTORY) && authPushed[0].DEXCOM_HISTORY.length >= 4);
  authAdapter.dispose();

  // 8) PluginDiscoveryService async Promise throwing getter settles safely to unsupportedResult()
  const badPlugin = {};
  Object.defineProperty(badPlugin, 'sources', { get() { throw new Error('boom'); } });
  const discRes = await new PluginDiscoveryService({
    pebble: { enumeratePlugins: () => Promise.resolve([badPlugin]) }
  }).discover();
  assert.equal(discRes.pluginsSupported, false);
  assert.deepEqual(discRes.glucoseProviders, []);
});

test('Round 3 regressions: weatherUnit clears in-memory cooldown, single NET_ERR backoff per fetch, stripDexcom & meta forwarding', async (t) => {
  // 1) Battery Defect 1: weatherUnitChanged clears in-memory PERMISSION_DENIED cooldown and immediately fetches
  {
    const h = createIndexHarness({
      initialStorage: {
        LAST_WEATHER_FETCH_MS: '0',
        WEATHER_UNIT: 'f'
      }
    });
    try {
      h.mock.emit('appmessage', { payload: { REQUEST_DATA: 2, DEXCOM_TIMESTAMP: 0 } });
      const wDeniedSub = h.mock.subscriptions.find((s) => s.category === 'weather');
      assert.ok(wDeniedSub);
      wDeniedSub.onError({ code: 'PERMISSION_DENIED' });
      assert.equal(h.mock.sentMessages[h.mock.sentMessages.length - 1].WEATHER_STATUS, WEATHER_STATUS.DISABLED);

      const weatherSubsBefore = h.mock.subscriptions.filter((s) => s.category === 'weather').length;
      const unitPromise = h.mock.sendConfigMessage({
        type: 'updateSettings',
        settings: { WEATHER_UNIT: 'c' }
      });
      const weatherSubsAfter = h.mock.subscriptions.filter((s) => s.category === 'weather');
      assert.equal(weatherSubsAfter.length, weatherSubsBefore + 1, 'weatherUnitChanged must bypass stale in-memory permission cooldown');
      weatherSubsAfter[weatherSubsAfter.length - 1].onData({
        instances: [{ properties: { temperature: { numericValue: { value: 68, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      const unitRes = await unitPromise;
      assert.equal(unitRes.ok, true);
      assert.equal(h.mock.sentMessages[h.mock.sentMessages.length - 1].WEATHER_TEMP, 20);
      assert.equal(h.mock.sentMessages[h.mock.sentMessages.length - 1].WEATHER_STATUS, WEATHER_STATUS.OK);
    } finally {
      h.cleanup();
    }
  }

  // 2) Battery Defect 2: end-to-end fetchWeather NET_ERR doubles LAST_WEATHER_FAIL_BACKOFF_MS once per fetch (not twice)
  {
    const h = createIndexHarness({
      initialStorage: {
        LAST_WEATHER_FETCH_MS: '0',
        WEATHER_UNIT: 'f'
      }
    });
    try {
      const expected = [120000, 240000, 480000, 960000, 1800000];
      for (let i = 0; i < expected.length; i++) {
        h.mock.emit('appmessage', { payload: { REQUEST_DATA: 2, DEXCOM_TIMESTAMP: 0 } });
        const weatherSubs = h.mock.subscriptions.filter((s) => s.category === 'weather');
        const sub = weatherSubs[weatherSubs.length - 1];
        sub.onError({ code: 'NETWORK' });
        assert.equal(h.storage.getItem('LAST_WEATHER_FAIL_BACKOFF_MS'), String(expected[i]));
        h.clock.advanceBy(expected[i]);
      }
    } finally {
      h.cleanup();
    }
  }

  // 3) Arch Defect 4a: second updateSettings resizing plot window strips stale DEXCOM_DATA_KEYS from pending weather batch
  {
    const h = createIndexHarness({
      initialStorage: {
        WEATHER_UNIT: 'f',
        LAST_DEXCOM_TS: String(BASE_NOW_SEC - 20),
        LAST_WEATHER_FETCH_MS: '0',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      // Seed full glucose cache
      h.mock.emit('appmessage', { payload: { REQUEST_DATA: 1, DEXCOM_TIMESTAMP: 0 } });
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      const r1Ts = BASE_NOW_SEC - 20;
      gSub.onData(makeGlucoseEnvelope({ readingTs: r1Ts, value: 122, includeHistory: true }));
      const sentAfterSeed = h.mock.sentMessages.length;

      // Newer glucose reading triggers unsolicited push + piggybacked weather (doDexcom=false, doWeather=true, extraDict has DEXCOM_DATA_KEYS)
      h.clock.advanceBy(300 * 1000);
      const r2Ts = r1Ts + 300;
      gSub.onData(makeGlucoseEnvelope({ readingTs: r2Ts, value: 128, includeHistory: true }));
      const piggySub = h.mock.subscriptions.filter((s) => s.category === 'weather').pop();
      assert.ok(piggySub && !piggySub.unsubscribed);
      assert.equal(h.mock.sentMessages.length, sentAfterSeed, 'weather batch should still be pending');

      // Before weather resolves, resize window 2h -> 6h (cachedWinPayload, !doDexcom && !doWeather)
      const winRes = await h.mock.sendConfigMessage({
        type: 'updateSettings',
        settings: { CGM_PLOT_WINDOW_HR: 6 }
      });
      assert.equal(winRes.ok, true);
      const resizeMsg = h.mock.sentMessages[h.mock.sentMessages.length - 1];
      assert.equal(resizeMsg.CGM_PLOT_WINDOW_MIN, 360);
      assert.equal(resizeMsg.DEXCOM_HISTORY.length, 144);
      const sentAfterResize = h.mock.sentMessages.length;

      // Now pending weather resolves -> MUST send weather-only (no stale DEXCOM_DATA_KEYS overwriting 6h window)
      piggySub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 70, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      assert.equal(h.mock.sentMessages.length, sentAfterResize + 1);
      const wxMsg = h.mock.sentMessages[h.mock.sentMessages.length - 1];
      assert.equal(wxMsg.WEATHER_STATUS, WEATHER_STATUS.OK);
      assert.equal('DEXCOM_HISTORY' in wxMsg, false);
      assert.equal('DEXCOM_VALUE' in wxMsg, false);
      assert.equal('DEXCOM_TIMESTAMP' in wxMsg, false);
    } finally {
      h.cleanup();
    }
  }

  // 4) Arch Defect 4b: onPushAck forwards meta so stripped stale settings sig_A never overwrites sig_B
  {
    const h = createIndexHarness({
      initialStorage: {
        WEATHER_UNIT: 'f',
        LAST_DEXCOM_TS: String(BASE_NOW_SEC - 20),
        LAST_WEATHER_FETCH_MS: '0',
        CGM_TARGET_MIN: '75',
        CGM_TARGET_MAX: '175',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      // Seed glucose cache
      h.mock.emit('appmessage', { payload: { REQUEST_DATA: 1, DEXCOM_TIMESTAMP: 0 } });
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      const r1Ts = BASE_NOW_SEC - 20;
      gSub.onData(makeGlucoseEnvelope({ readingTs: r1Ts, value: 120, includeHistory: true }));
      // Reset sync key so sig_A is unsynced on the next unsolicited glucose push
      h.storage.setItem('LAST_SYNCED_SETTINGS_V2', '60,80,180,240|120|0,20,7|0|0|0');

      // Newer reading triggers unsolicited glucose + unsynced sig_A + piggybacked weather
      h.clock.advanceBy(300 * 1000);
      gSub.onData(makeGlucoseEnvelope({ readingTs: r1Ts + 300, value: 130, includeHistory: true }));
      const piggySub = h.mock.subscriptions.filter((s) => s.category === 'weather').pop();
      assert.ok(piggySub && !piggySub.unsubscribed);

      // Before weather resolves, user updates target range to sig_B (strips settings from pending batch)
      const updRes = await h.mock.sendConfigMessage({
        type: 'updateSettings',
        settings: { CGM_TARGET_MIN: 90, CGM_TARGET_MAX: 190 }
      });
      assert.equal(updRes.ok, true);
      const sigB = h.storage.getItem('LAST_SYNCED_SETTINGS_V2');
      assert.ok(sigB && sigB.includes('60,90,190,240'));

      // Weather resolves and ACKs -> SETTINGS_SYNC_KEY must remain sig_B, not revert to sig_A
      piggySub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 72, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), sigB);
    } finally {
      h.cleanup();
    }
  }
});

test('Explicit Dexcom plugin binding: rejects missing plugin & wrong UUID, auto-recovers on getState', async (t) => {
  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  const otherPlugin = {
    name: 'Some Other Glucose Plugin',
    uuid: '99999999-8888-4777-8666-555555555555',
    sources: [{ category: 'health', items: ['glucose'] }]
  };

  // 1) Sync enumeratePlugins() has only an unrelated glucose plugin -> 0 subscribeToSource calls, NO_PLUGIN
  const mockMissing = createMockPebble({ forbidden, enumeratePlugins: () => [otherPlugin] });
  const pushedMissing = [];
  const aMissing = new GlucosePluginAdapter({
    pebble: mockMissing.pebble,
    nowFn: clock.nowMs,
    onUnsolicitedPayload: (p) => pushedMissing.push(p)
  });
  aMissing.attachSilent(0);
  assert.equal(mockMissing.subscriptions.length, 0, 'MUST NOT subscribe to unrelated health/glucose plugin');
  assert.equal(pushedMissing.length, 1);
  assert.equal(pushedMissing[0].DEXCOM_STATUS, DEXCOM_STATUS.NO_PLUGIN);
  assert.equal(aMissing.getStatusSummary().statusReason, 'plugin_unavailable');
  aMissing.dispose();

  // 2) Async Promise enumeratePlugins() missing target UUID -> 0 subscribeToSource calls, NO_PLUGIN
  const mockAsyncMissing = createMockPebble({ forbidden, enumeratePlugins: () => Promise.resolve([otherPlugin]) });
  const pushedAsync = [];
  const aAsync = new GlucosePluginAdapter({
    pebble: mockAsyncMissing.pebble,
    nowFn: clock.nowMs,
    onUnsolicitedPayload: (p) => pushedAsync.push(p)
  });
  aAsync.attachSilent(0);
  await Promise.resolve();
  assert.equal(mockAsyncMissing.subscriptions.length, 0);
  assert.equal(pushedAsync.length, 1);
  assert.equal(pushedAsync[0].DEXCOM_STATUS, DEXCOM_STATUS.NO_PLUGIN);
  aAsync.dispose();

  // 3) Envelope pluginUuid mismatch defense-in-depth (when enumeratePlugins throws/unavailable) -> unsubscribe + NO_PLUGIN
  const mockFallback = createMockPebble({
    forbidden,
    enumeratePlugins: () => { throw new Error('unavailable'); }
  });
  const pushedFallback = [];
  const aFallback = new GlucosePluginAdapter({
    pebble: mockFallback.pebble,
    nowFn: clock.nowMs,
    onUnsolicitedPayload: (p) => pushedFallback.push(p)
  });
  aFallback.attachSilent(0);
  assert.equal(mockFallback.subscriptions.length, 1);
  assert.equal(mockFallback.subscriptions[0].plugin, DEXCOM_PLUGIN_UUID);
  mockFallback.subscriptions[0].onData(makeGlucoseEnvelope({
    pluginUuid: otherPlugin.uuid,
    readingTs: clock.nowSec() - 10,
    value: 140
  }));
  assert.equal(mockFallback.subscriptions[0].unsubscribed, true);
  assert.equal(pushedFallback.length, 1);
  assert.equal(pushedFallback[0].DEXCOM_STATUS, DEXCOM_STATUS.NO_PLUGIN);
  assert.equal(aFallback.getStatusSummary().statusReason, 'plugin_unavailable');
  aFallback.dispose();

  // 4) index.js getState reports plugin_unavailable when missing, then auto-reattaches once installed
  let installedList = [otherPlugin];
  const h = createIndexHarness({
    initialStorage: {
      LAST_DEXCOM_TS: String(BASE_NOW_SEC - 20),
      LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
      LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS)
    },
    enumeratePlugins: () => installedList
  });
  try {
    const state1 = await h.mock.sendConfigMessage({ type: 'getState' });
    assert.equal(state1.dataSources.dexcomPluginInstalled, false);
    assert.equal(state1.dataSources.glucoseStatus, 'plugin_unavailable');
    assert.equal(h.mock.sentMessages[h.mock.sentMessages.length - 1].DEXCOM_STATUS, DEXCOM_STATUS.NO_PLUGIN);

    // Simulate user installing Pebble Dexcom Plugin and reopening Settings:
    // getState waits for real plugin response and returns 'setup' (NOT stuck on 'sync').
    installedList = [{
      name: DEXCOM_PLUGIN_NAME,
      uuid: DEXCOM_PLUGIN_UUID,
      sources: [{ category: 'health', items: ['glucose'] }]
    }];
    const state2Promise = h.mock.sendConfigMessage({ type: 'getState' });
    const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
    assert.ok(gSub, 'expected auto-reattach subscribeToSource once plugin is installed');
    assert.equal(gSub.plugin, DEXCOM_PLUGIN_UUID);
    gSub.onData({ pluginUuid: DEXCOM_PLUGIN_UUID, instances: [] });
    const state2 = await state2Promise;
    assert.equal(state2.dataSources.dexcomPluginInstalled, true);
    assert.equal(state2.dataSources.glucoseProviderName, DEXCOM_PLUGIN_NAME);
    assert.equal(state2.dataSources.glucoseStatus, 'setup');
  } finally {
    h.cleanup();
  }

  // 5) inDexcomFailCooldown (< 2m after NET_ERR) MUST NOT skip local enumeratePlugins() check
  const hCool = createIndexHarness({
    initialStorage: {
      LAST_DEXCOM_TS: String(BASE_NOW_SEC - 1200),
      LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NET_ERR),
      LAST_DEXCOM_FAIL_MS: String(BASE_NOW_MS - 30000),
      LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS)
    },
    enumeratePlugins: () => [otherPlugin]
  });
  try {
    hCool.mock.emit('ready', {});
    hCool.clock.advanceBy(hCool.exports.READY_DEFER_MS);
    assert.equal(hCool.mock.subscriptions.filter((s) => s.category === 'health').length, 0);
    const lastMsg = hCool.mock.sentMessages[hCool.mock.sentMessages.length - 1];
    assert.ok(lastMsg, 'expected NO_PLUGIN AppMessage even inside NET_ERR cooldown');
    assert.equal(lastMsg.DEXCOM_STATUS, DEXCOM_STATUS.NO_PLUGIN);
    assert.equal(hCool.storage.getItem('LAST_DEXCOM_FAIL_MS'), null);
  } finally {
    hCool.cleanup();
  }
});

test('Audit Round 4 regressions (Items 1, 5, 9, 11, 13): live removal/update retry cap, async enum timeout, backward clock jump, account switch, weather mapping', async (t) => {
  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  // Item 1a: UNKNOWN error when plugin was uninstalled tears down sub, emits NO_PLUGIN, clears PHI, 0 retries
  {
    let plugins = [{ name: DEXCOM_PLUGIN_NAME, uuid: DEXCOM_PLUGIN_UUID, sources: [{ category: 'health', items: ['glucose'] }] }];
    const mock = createMockPebble({ forbidden, enumeratePlugins: () => plugins });
    const pushed = [];
    const adapter = new GlucosePluginAdapter({
      pebble: mock.pebble,
      nowFn: clock.nowMs,
      onUnsolicitedPayload: (p) => pushed.push(p)
    });
    adapter.attachSilent(0);
    mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: clock.nowSec() - 10, value: 124 }));
    assert.ok(adapter.buildPayloadForWindow(120, clock.nowSec()));

    plugins = [];
    mock.subscriptions[0].onError({ code: 'UNKNOWN' });
    assert.equal(mock.subscriptions[0].unsubscribed, true);
    assert.equal(adapter.isAttached(), false);
    assert.equal(adapter.watchAckedTs, 0);
    assert.equal(adapter.buildPayloadForWindow(120, clock.nowSec()), null);
    assert.equal(pushed[pushed.length - 1].DEXCOM_STATUS, DEXCOM_STATUS.NO_PLUGIN);

    clock.advanceBy(60000);
    assert.equal(mock.subscriptions.length, 1, 'uninstalled plugin must not schedule retry loop');
    adapter.dispose();
  }

  // Item 1b: UNKNOWN error during in-place plugin update schedules bounded retries and stops at cap
  {
    const mock = createMockPebble({ forbidden });
    const pushed = [];
    const adapter = new GlucosePluginAdapter({
      pebble: mock.pebble,
      nowFn: clock.nowMs,
      onUnsolicitedPayload: (p) => pushed.push(p)
    });
    adapter.attachSilent(0);
    mock.subscriptions[0].onError({ code: 'UNKNOWN' });
    assert.equal(mock.subscriptions[0].unsubscribed, true);
    assert.equal(pushed[pushed.length - 1].DEXCOM_STATUS, DEXCOM_STATUS.NET_ERR);

    for (let i = 0; i < ERROR_RETRY_MAX_ATTEMPTS; i++) {
      clock.advanceBy(ERROR_RETRY_BASE_MS * Math.pow(2, i));
      assert.equal(mock.subscriptions.length, i + 2);
      mock.subscriptions[i + 1].onError({ code: 'UNKNOWN' });
    }
    const countAtCap = mock.subscriptions.length;
    clock.advanceBy(120000);
    assert.equal(mock.subscriptions.length, countAtCap, 'retries must stop after ERROR_RETRY_MAX_ATTEMPTS');
    adapter.dispose();
  }

  // Item 5: Async enumeratePlugins() pending sets isAttached()=true and honors SNAPSHOT_TIMEOUT_MS
  {
    let resolveEnum = null;
    const mock = createMockPebble({
      forbidden,
      enumeratePlugins: () => new Promise((resolve) => { resolveEnum = resolve; })
    });
    const adapter = new GlucosePluginAdapter({ pebble: mock.pebble, nowFn: clock.nowMs });
    let snapResult = null;
    adapter.requestSnapshot(0, (p) => { snapResult = p; }, true);
    assert.equal(adapter.isAttached(), true, 'isAttached() must be true while async enumeratePlugins is pending');
    assert.equal(mock.subscriptions.length, 0);

    clock.advanceBy(SNAPSHOT_TIMEOUT_MS);
    assert.deepEqual(snapResult, { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
    assert.equal(adapter.isAttached(), false);

    // Late resolution of stale enumeratePlugins must not open a zombie subscription
    resolveEnum([{ name: DEXCOM_PLUGIN_NAME, uuid: DEXCOM_PLUGIN_UUID, sources: [{ category: 'health', items: ['glucose'] }] }]);
    await Promise.resolve();
    assert.equal(mock.subscriptions.length, 0);
    adapter.dispose();
  }

  // Item 9: Backward clock jump resets watchAckedTs and forces full DEXCOM_HISTORY resync
  {
    const mock = createMockPebble({ forbidden });
    const pushed = [];
    const adapter = new GlucosePluginAdapter({
      pebble: mock.pebble,
      nowFn: clock.nowMs,
      getPlotWindowMin: () => 120,
      onUnsolicitedPayload: (p) => pushed.push(p)
    });
    const tFuture = clock.nowSec() + MAX_FUTURE_SKEW_SEC + 600;
    adapter.watchAckedTs = tFuture;
    adapter.lastDeliveredTs = tFuture;
    adapter.lastSentWatchStatus = DEXCOM_STATUS.OK;
    adapter.attachSilent(tFuture, DEXCOM_STATUS.OK);

    const tNow = clock.nowSec() - 20;
    mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: tNow, value: 116 }));
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].DEXCOM_VALUE, 116);
    assert.equal(pushed[0].DEXCOM_HISTORY.length, 48, 'backward clock jump must force full history resync');
    adapter.dispose();
  }

  // Item 13: Account switch (instanceId change) on core-only sub upgrades to full history and never splices graphs
  {
    const mock = createMockPebble({ forbidden });
    const pushed = [];
    const adapter = new GlucosePluginAdapter({
      pebble: mock.pebble,
      nowFn: clock.nowMs,
      getPlotWindowMin: () => 120,
      onUnsolicitedPayload: (p) => pushed.push(p)
    });
    const t1 = clock.nowSec() - 20;
    adapter.attachSilent(t1, DEXCOM_STATUS.OK);
    assert.equal(mock.subscriptions[0].properties.includes('history'), false);

    // Account A reading seeds _lastInstanceId
    const envA = makeGlucoseEnvelope({ readingTs: t1, value: 120, includeHistory: false });
    envA.instances[0].id = 'account-a';
    mock.subscriptions[0].onData(envA);
    assert.equal(pushed.length, 0);

    // Account B reading (even with older timestamp!) on core-only sub -> resets state & upgrades to full history
    const envBCore = makeGlucoseEnvelope({ readingTs: t1 - 60, value: 210, includeHistory: false });
    envBCore.instances[0].id = 'account-b';
    mock.subscriptions[0].onData(envBCore);
    assert.equal(pushed.length, 0);
    assert.equal(adapter.watchAckedTs, 0);
    assert.equal(mock.subscriptions.length, 2);
    assert.equal(mock.subscriptions[1].properties.includes('history'), true);

    const envBFull = makeGlucoseEnvelope({ readingTs: t1 - 60, value: 210, includeHistory: true });
    envBFull.instances[0].id = 'account-b';
    mock.subscriptions[1].onData(envBFull);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].DEXCOM_VALUE, 210);
    assert.equal(pushed[0].DEXCOM_HISTORY.length, 48);
    adapter.dispose();
  }

  // Item 11: Weather discovery (source check + persisted name preference) and weather mapping/units/is_day
  {
    assert.equal(WEATHER_PROPERTIES.includes('is_day'), true);
    assert.equal(resolveIsDay({ condition_code: { shortText: { text: 'clear-night' } } }, BASE_NOW_MS), 0);
    assert.equal(resolveIsDay({ condition: { shortText: { text: 'Clear Night' } } }, BASE_NOW_MS), 0);
    assert.equal(mapWeatherConditionToWmo(null, 'Rain and snow'), 66);
    assert.equal(mapWeatherConditionToWmo(null, 'Pouring'), 61);
    assert.equal(mapWeatherConditionToWmo(null, 'Volcanic ash'), 2);
    assert.equal(mapWeatherConditionToWmo(null, ''), 0);

    const kelvinC = parseWeatherPluginEnvelope({
      instances: [{ properties: { temperature: { numericValue: { value: 293.15, unit: 'K' } } } }]
    }, 'c', BASE_NOW_MS);
    assert.equal(kelvinC.ok, true);
    assert.equal(kelvinC.payload.WEATHER_TEMP, 20);

    const kelvinF = parseWeatherPluginEnvelope({
      instances: [{ properties: { temperature: { numericValue: { value: 293.15, unit: 'kelvin' } } } }]
    }, 'f', BASE_NOW_MS);
    assert.equal(kelvinF.ok, true);
    assert.equal(kelvinF.payload.WEATHER_TEMP, 68);

    const badUnit = parseWeatherPluginEnvelope({
      instances: [{ properties: { temperature: { numericValue: { value: 520, unit: 'Rankine' } } } }]
    }, 'f', BASE_NOW_MS);
    assert.equal(badUnit.ok, false);

    // Discovery ignores UUID if plugin no longer offers weather/location, and prefers persisted provider name over 'Weather'
    const plugins = [
      { name: 'Dropped Weather Plugin', uuid: '11111111-1111-4111-8111-111111111111', sources: [{ category: 'health', items: ['steps'] }] },
      { name: 'Weather', uuid: '22222222-2222-4222-8222-222222222222', sources: [{ category: 'weather', items: ['location'] }] },
      { name: 'Open-Meteo Custom', uuid: '33333333-3333-4333-8333-333333333333', sources: [{ category: 'weather', items: ['location'] }] }
    ];
    const disc = new PluginDiscoveryService({ pebble: { enumeratePlugins: () => plugins } }).discover(null, {
      weatherUuid: '11111111-1111-4111-8111-111111111111',
      weatherProviderName: 'Open-Meteo Custom'
    });
    assert.equal(disc.activeWeatherProvider, 'Open-Meteo Custom');
  }
});

// ============================================================================
// 6. Glucose Sync Delay Fixes Regression Tests
// ============================================================================

test('Sync delay fix: SNAPSHOT_TIMEOUT_MS === 15000 allows 12s fetch without premature NET_ERR', (t) => {
  assert.equal(SNAPSHOT_TIMEOUT_MS, 15000);

  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  const mock = createMockPebble({ forbidden });
  const adapter = new GlucosePluginAdapter({ pebble: mock.pebble, nowFn: clock.nowMs });
  t.after(() => adapter.dispose());

  let reply = null;
  adapter.requestSnapshot(0, (p) => { reply = p; }, true);
  assert.equal(mock.subscriptions.length, 1);

  clock.advanceBy(12000);
  assert.equal(reply, null, '12s must not time out with 15s SNAPSHOT_TIMEOUT_MS');

  mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: clock.nowSec() - 10, value: 127 }));
  assert.ok(reply);
  assert.equal(reply.DEXCOM_STATUS, DEXCOM_STATUS.OK);
  assert.equal(reply.DEXCOM_VALUE, 127);

  // Confirm timeout still fires at exactly 15000ms
  let timeoutReply = null;
  adapter.requestSnapshot(0, (p) => { timeoutReply = p; }, true);
  clock.advanceBy(14999);
  assert.equal(timeoutReply, null);
  clock.advanceBy(1);
  assert.deepEqual(timeoutReply, { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
});

test('Sync delay fix (C1): NET_ERR -> OK recovery bypasses overdue unchanged and _scheduleErrorRetry suppression', (t) => {
  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  // Path A: Overdue unchanged (>= 315s) after NET_ERR emits OK immediately
  {
    const pushed = [];
    const mock = createMockPebble({ forbidden });
    const adapter = new GlucosePluginAdapter({
      pebble: mock.pebble,
      nowFn: clock.nowMs,
      onUnsolicitedPayload: (p, meta) => pushed.push({ p, meta })
    });
    const staleTs = clock.nowSec() - 400;
    adapter.attachSilent(staleTs, DEXCOM_STATUS.NET_ERR);
    assert.equal(adapter.lastSentWatchStatus, DEXCOM_STATUS.NET_ERR);
    assert.equal(adapter.watchAckedTs, staleTs);

    mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: staleTs, value: 119 }));
    assert.equal(pushed.length, 1, 'NET_ERR -> OK recovery on overdue unchanged reading must emit');
    assert.equal(pushed[0].p.DEXCOM_STATUS, DEXCOM_STATUS.OK);
    assert.equal(pushed[0].p.DEXCOM_VALUE, 119);
    assert.equal(pushed[0].meta.prevSentStatus, DEXCOM_STATUS.NET_ERR);
    assert.equal(pushed[0].meta.prevAckedTs, staleTs);
    adapter.dispose();
  }

  // Path B: _scheduleErrorRetry passes suppressInitialIfTsLE = 0 when watch is in NET_ERR
  {
    const pushed = [];
    const mock = createMockPebble({ forbidden });
    const adapter = new GlucosePluginAdapter({
      pebble: mock.pebble,
      nowFn: clock.nowMs,
      onUnsolicitedPayload: (p, meta) => pushed.push({ p, meta })
    });
    const t1 = clock.nowSec() - 60;
    adapter.attachSilent(0);
    mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: t1, value: 122 }));
    assert.equal(pushed.length, 1);

    mock.subscriptions[0].onError({ code: 'TIMEOUT' });
    assert.equal(pushed.length, 2);
    assert.equal(pushed[1].p.DEXCOM_STATUS, DEXCOM_STATUS.NET_ERR);

    clock.advanceBy(ERROR_RETRY_BASE_MS);
    assert.equal(mock.subscriptions.length, 2);
    assert.equal(adapter.suppressInitialIfTsLE, 0, '_scheduleErrorRetry must not suppress OK recovery when watch is NET_ERR');

    mock.subscriptions[1].onData(makeGlucoseEnvelope({ readingTs: t1, value: 122 }));
    assert.equal(pushed.length, 3, 'NET_ERR -> OK recovery on retry with same readingTs must emit');
    assert.equal(pushed[2].p.DEXCOM_STATUS, DEXCOM_STATUS.OK);
    assert.equal(pushed[2].p.DEXCOM_VALUE, 122);
    assert.equal(pushed[2].meta.prevSentStatus, DEXCOM_STATUS.NET_ERR);
    adapter.dispose();
  }

  // Path C: H5 unchanged timestamp stays on core-only sub without unnecessary history upgrade
  {
    const pushed = [];
    const mock = createMockPebble({ forbidden });
    const adapter = new GlucosePluginAdapter({
      pebble: mock.pebble,
      nowFn: clock.nowMs,
      onUnsolicitedPayload: (p) => pushed.push(p)
    });
    const t1 = clock.nowSec() - 320;
    adapter.attachSilent(t1, DEXCOM_STATUS.NET_ERR);
    adapter._lastDeliveredHadTrailingNull = false;
    assert.equal(mock.subscriptions[0].properties.includes('history'), false);

    mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: t1, value: 118, includeHistory: false }));
    assert.equal(mock.subscriptions.length, 1, 'unchanged timestamp recovery should stay on core-only sub');
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].DEXCOM_STATUS, DEXCOM_STATUS.OK);
    assert.equal(pushed[0].DEXCOM_VALUE, 118);
    adapter.dispose();
  }
});

test('Sync delay fix (C4): launch-snapshot +20s lag-absorb arms for 315-599s and does NOT arm at >= 600s', (t) => {
  assert.equal(LAG_ABSORB_MAX_AGE_SEC, 600);

  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  // ageSec = 315 (lower bound): arms +20s lag-absorb
  {
    const mock = createMockPebble({ forbidden });
    const adapter = new GlucosePluginAdapter({ pebble: mock.pebble, nowFn: clock.nowMs });
    const ts315 = clock.nowSec() - 315;
    let reply = null;
    adapter.requestSnapshot(ts315, (p) => { reply = p; }, true);
    mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: ts315, value: 110 }));
    assert.ok(reply);
    assert.notEqual(adapter.lagFallbackTimer, null, 'ageSec=315 launch snapshot must arm +20s lag-absorb');
    clock.advanceBy(LAG_ABSORB_DELAY_MS - 1);
    assert.equal(mock.subscriptions.length, 1);
    clock.advanceBy(1);
    assert.equal(mock.subscriptions.length, 2);
    adapter.dispose();
  }

  // ageSec = 599 (upper bound): arms +20s lag-absorb
  {
    const mock = createMockPebble({ forbidden });
    const adapter = new GlucosePluginAdapter({ pebble: mock.pebble, nowFn: clock.nowMs });
    const ts599 = clock.nowSec() - 599;
    let reply = null;
    adapter.requestSnapshot(ts599, (p) => { reply = p; }, true);
    mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: ts599, value: 111 }));
    assert.ok(reply);
    assert.notEqual(adapter.lagFallbackTimer, null, 'ageSec=599 launch snapshot must arm +20s lag-absorb');
    adapter.dispose();
  }

  // ageSec = 600 (cap): does NOT arm +20s lag-absorb
  {
    const mock = createMockPebble({ forbidden });
    const adapter = new GlucosePluginAdapter({ pebble: mock.pebble, nowFn: clock.nowMs });
    const ts600 = clock.nowSec() - 600;
    let reply = null;
    adapter.requestSnapshot(ts600, (p) => { reply = p; }, true);
    mock.subscriptions[0].onData(makeGlucoseEnvelope({ readingTs: ts600, value: 112 }));
    assert.ok(reply);
    assert.equal(adapter.lagFallbackTimer, null, 'ageSec=600 launch snapshot must NOT arm +20s lag-absorb');
    adapter.dispose();
  }
});

test('Sync delay fix (C5, H1, M3): runReadyFetch catch-up parity for stale OK/NET_ERR/NONE vs fresh <330s OK', (t) => {
  // 1) Stale OK at exact 330s boundary with due weather sends explicit forceFull 48B reply without waiting for weather
  {
    const staleTs = BASE_NOW_SEC - 330;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(staleTs),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: '0',
        WEATHER_UNIT: 'f',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      assert.equal(h.exports.READY_REPLY_STALE_SEC, 330);
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      const wSub = h.mock.subscriptions.find((s) => s.category === 'weather');
      assert.ok(gSub && wSub, 'stale OK launch must request glucose AND fetch due weather separately');

      // Glucose replies unchanged while weather is still pending -> MUST send immediately with 48B history
      gSub.onData(makeGlucoseEnvelope({ readingTs: staleTs, value: 120, includeHistory: true }));
      assert.equal(h.mock.sentMessages.length, 1, 'stale OK reply must not block behind due weather');
      assert.equal(h.mock.sentMessages[0].DEXCOM_STATUS, DEXCOM_STATUS.OK);
      assert.equal(h.mock.sentMessages[0].DEXCOM_HISTORY.length, 48, 'must forceFull 48B history even on unchanged reading');
      assert.equal('WEATHER_STATUS' in h.mock.sentMessages[0], false);

      wSub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 70, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      assert.equal(h.mock.sentMessages.length, 2);
      assert.equal(h.mock.sentMessages[1].WEATHER_STATUS, WEATHER_STATUS.OK);
    } finally {
      h.cleanup();
    }
  }

  // 2) Stale NET_ERR relaunch sends explicit reply with forceFull history
  {
    const staleTs = BASE_NOW_SEC - 400;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(staleTs),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NET_ERR),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      assert.ok(gSub);
      gSub.onData(makeGlucoseEnvelope({ readingTs: staleTs, value: 130, includeHistory: true }));
      assert.equal(h.mock.sentMessages.length, 1);
      assert.equal(h.mock.sentMessages[0].DEXCOM_STATUS, DEXCOM_STATUS.OK);
      assert.equal(h.mock.sentMessages[0].DEXCOM_HISTORY.length, 48);
    } finally {
      h.cleanup();
    }
  }

  // 3) NONE relaunch sends explicit reply (even with fresh timestamp)
  {
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(BASE_NOW_SEC - 20),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NONE),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      assert.ok(gSub);
      gSub.onData(makeGlucoseEnvelope({ status: 'nodata', includeScalar: false, values: [] }));
      assert.equal(h.mock.sentMessages.length, 1);
      assert.equal(h.mock.sentMessages[0].DEXCOM_STATUS, DEXCOM_STATUS.NONE);
    } finally {
      h.cleanup();
    }
  }

  // 4) Fresh <330s OK with LAST_DEXCOM_STATUS === null stays silent (0 BLE packets)
  {
    const freshTs = BASE_NOW_SEC - 329;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(freshTs),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      assert.ok(gSub);
      gSub.onData(makeGlucoseEnvelope({ readingTs: freshTs, value: 120, includeHistory: true }));
      assert.equal(h.mock.sentMessages.length, 0, 'fresh <330s OK (null status) must stay silent');
    } finally {
      h.cleanup();
    }
  }
});

test('Sync delay fix (C2, H3, M2): inDexcomFailCooldown + stale launch waits for async enumeratePlugins, emits direct NET_ERR without renewing fail timestamp, and auto-attaches after cooldown', async (t) => {
  const staleTs = BASE_NOW_SEC - 500;
  const origFailMs = BASE_NOW_MS - 30000; // 90s remaining of 120s cooldown
  let resolveEnum = null;
  let enumCalls = 0;

  const h = createIndexHarness({
    initialStorage: {
      LAST_DEXCOM_TS: String(staleTs),
      LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
      LAST_DEXCOM_FAIL_MS: String(origFailMs),
      LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
      LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
    },
    enumeratePlugins: () => {
      enumCalls += 1;
      if (enumCalls === 1) {
        return new Promise((resolve) => { resolveEnum = resolve; });
      }
      return [{
        name: DEXCOM_PLUGIN_NAME,
        uuid: DEXCOM_PLUGIN_UUID,
        sources: [{ category: 'health', items: ['glucose'] }]
      }];
    }
  });
  t.after(h.cleanup);

  h.mock.emit('ready', {});
  h.clock.advanceBy(h.exports.READY_DEFER_MS);

  // Must wait for async enumeratePlugins() before flashing NET_ERR
  assert.equal(h.mock.sentMessages.length, 0);
  assert.equal(typeof resolveEnum, 'function');

  // Plugin IS still installed
  resolveEnum([{
    name: DEXCOM_PLUGIN_NAME,
    uuid: DEXCOM_PLUGIN_UUID,
    sources: [{ category: 'health', items: ['glucose'] }]
  }]);
  await Promise.resolve();
  await Promise.resolve();

  // Direct NET_ERR sent without touching LAST_DEXCOM_FAIL_MS or LAST_DEXCOM_STATUS
  assert.equal(h.mock.sentMessages.length, 1);
  assert.deepEqual(h.mock.sentMessages[0], { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
  assert.equal(h.storage.getItem('LAST_DEXCOM_FAIL_MS'), String(origFailMs), 'must not renew LAST_DEXCOM_FAIL_MS');
  assert.equal(h.storage.getItem('LAST_DEXCOM_STATUS'), String(DEXCOM_STATUS.OK), 'must not overwrite LAST_DEXCOM_STATUS');
  assert.equal(h.mock.subscriptions.filter((s) => s.category === 'health').length, 0);

  // Wait remaining cooldown -> auto-attaches silently
  const remainingMs = 120000 - (h.clock.nowMs() - origFailMs);
  h.clock.advanceBy(remainingMs - 1);
  assert.equal(h.mock.subscriptions.filter((s) => s.category === 'health').length, 0);
  h.clock.advanceBy(1);
  assert.equal(h.mock.subscriptions.filter((s) => s.category === 'health').length, 1, 'must auto-attach when cooldown expires');
});

test('Sync delay fix (H6): appmessage REQUEST_DATA preempting windowUnsynced runReadyFetch does not commit SETTINGS_SYNC_KEY early', (t) => {
  const staleTs = BASE_NOW_SEC - 400;
  const h = createIndexHarness({
    initialStorage: {
      LAST_DEXCOM_TS: String(staleTs),
      LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
      LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
      CGM_PLOT_WINDOW_MIN: '360',
      LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
    }
  });
  t.after(h.cleanup);

  // runReadyFetch launches windowUnsynced glucose fetch (in flight, no reply yet)
  h.mock.emit('ready', {});
  h.clock.advanceBy(h.exports.READY_DEFER_MS);
  const readySub = h.mock.subscriptions.find((s) => s.category === 'health');
  assert.ok(readySub);
  assert.equal(h.mock.sentMessages.length, 0);

  // Watch REQUEST_DATA=1 preempts it
  h.mock.emit('appmessage', { payload: { REQUEST_DATA: 1, DEXCOM_TIMESTAMP: staleTs } });
  const reqSub = h.mock.subscriptions.filter((s) => s.category === 'health').pop();
  assert.notEqual(reqSub, readySub);

  // Preempted runReadyFetch must NOT have flushed bare settings or updated SETTINGS_SYNC_KEY
  assert.equal(h.mock.sentMessages.length, 0, 'preempted windowUnsynced runReadyFetch must not flush bare settings');
  assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '60,80,180,240|120|0,20,7|0|0|0');

  // Once REQUEST_DATA completes with full 6h history, SETTINGS_SYNC_KEY commits cleanly
  reqSub.onData(makeGlucoseEnvelope({ readingTs: staleTs + 300, value: 129, includeHistory: true }));
  assert.equal(h.mock.sentMessages.length, 1);
  assert.equal(h.mock.sentMessages[0].CGM_PLOT_WINDOW_MIN, 360);
  assert.equal(h.mock.sentMessages[0].DEXCOM_HISTORY.length, 144);
  assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '60,80,180,240|360|0,20,7|0|0|0');
});

test('Sync delay fix (H7): onUnsolicitedPayload delivers stale (>=360s) and error-recovery catch-up glucose immediately without waiting on due weather', (t) => {
  // 1) Stale (>= 360s) catch-up sends immediately even when localStorage throws
  {
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(BASE_NOW_SEC - 100),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        WEATHER_UNIT: 'f',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      assert.equal(h.mock.sentMessages.length, 0);

      // Make localStorage throw so both isWeatherDue -> true and catch-up relies on meta.prevAckedTs / meta.prevSentStatus
      const origGet = h.storage.getItem;
      h.storage.getItem = () => { throw new Error('SecurityError'); };

      h.clock.advanceBy(400 * 1000);
      const activeGSub = h.mock.subscriptions.filter((s) => s.category === 'health').pop();
      assert.ok(activeGSub);
      activeGSub.onData(makeGlucoseEnvelope({ readingTs: h.clock.nowSec() - 10, value: 141 }));
      h.storage.getItem = origGet;

      // Glucose MUST be delivered immediately without waiting for weather
      assert.equal(h.mock.sentMessages.length, 1, 'stale >=360s catch-up glucose must not block on due weather');
      assert.equal(h.mock.sentMessages[0].DEXCOM_VALUE, 141);
      assert.equal('WEATHER_STATUS' in h.mock.sentMessages[0], false);

      const prefSub = h.mock.subscriptions.find((s) => s.category === 'preferences');
      if (prefSub) {
        prefSub.onData({ instances: [{ properties: { temperature: { shortText: { text: 'F' } } } }] });
      }
      const wSub = h.mock.subscriptions.find((s) => s.category === 'weather');
      assert.ok(wSub, 'due weather should still be fetched separately');
      wSub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 68, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      assert.equal(h.mock.sentMessages.length, 2);
      assert.equal(h.mock.sentMessages[1].WEATHER_STATUS, WEATHER_STATUS.OK);
    } finally {
      h.cleanup();
    }
  }

  // 2) Error-recovery catch-up (NET_ERR -> OK) sends immediately without waiting on due weather
  {
    const freshTs = BASE_NOW_SEC - 20;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(freshTs),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NET_ERR),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        WEATHER_UNIT: 'f',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      assert.ok(gSub);

      h.storage.setItem('LAST_WEATHER_FETCH_MS', '0');
      gSub.onData(makeGlucoseEnvelope({ readingTs: freshTs, value: 133 }));
      assert.equal(h.mock.sentMessages.length, 1, 'NET_ERR -> OK catch-up must not block on due weather');
      assert.equal(h.mock.sentMessages[0].DEXCOM_STATUS, DEXCOM_STATUS.OK);
      assert.equal(h.mock.sentMessages[0].DEXCOM_VALUE, 133);
      assert.equal('WEATHER_STATUS' in h.mock.sentMessages[0], false);

      const wSub = h.mock.subscriptions.find((s) => s.category === 'weather');
      assert.ok(wSub);
      wSub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 72, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      assert.equal(h.mock.sentMessages.length, 2);
      assert.equal(h.mock.sentMessages[1].WEATHER_STATUS, WEATHER_STATUS.OK);
    } finally {
      h.cleanup();
    }
  }

  // 3) Routine <360s tick still coalesces/piggybacks due weather
  {
    const t1 = BASE_NOW_SEC - 20;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(t1),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        WEATHER_UNIT: 'f',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      assert.ok(gSub);

      h.storage.setItem('LAST_WEATHER_FETCH_MS', '0');
      h.clock.advanceBy(300 * 1000);
      gSub.onData(makeGlucoseEnvelope({ readingTs: t1 + 300, value: 126 }));
      assert.equal(h.mock.sentMessages.length, 0, 'routine <360s tick should still piggyback due weather');

      const wSub = h.mock.subscriptions.find((s) => s.category === 'weather');
      assert.ok(wSub);
      wSub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 65, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      assert.equal(h.mock.sentMessages.length, 1);
      assert.equal(h.mock.sentMessages[0].DEXCOM_VALUE, 126);
      assert.equal(h.mock.sentMessages[0].WEATHER_STATUS, WEATHER_STATUS.OK);
    } finally {
      h.cleanup();
    }
  }
});

test('Review fix #1: REQUEST_DATA preserves in-flight weather and unsent piggybacked glucose; updateSettings respects protected domains', async (t) => {
  // 1a) REQUEST_DATA=2 while runReadyFetch weather is in flight does NOT black-hole weather
  {
    const freshTs = BASE_NOW_SEC - 20;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(freshTs),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: '0',
        WEATHER_UNIT: 'f',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const wSub = h.mock.subscriptions.find((s) => s.category === 'weather');
      assert.ok(wSub, 'runReadyFetch must start weather fetch');

      // Watch sends REQUEST_DATA=2 while runReadyFetch weather is still pending
      h.mock.emit('appmessage', { payload: { REQUEST_DATA: 2, DEXCOM_TIMESTAMP: freshTs } });
      assert.equal(wSub.unsubscribed, false);

      wSub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 71, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      assert.equal(h.mock.sentMessages.length, 1, 'weather reply must not be black-holed by REQUEST_DATA=2');
      assert.equal(h.mock.sentMessages[0].WEATHER_STATUS, WEATHER_STATUS.OK);
      assert.equal(h.mock.sentMessages[0].WEATHER_TEMP, 71);
    } finally {
      h.cleanup();
    }
  }

  // 1b) REQUEST_DATA=3 while runReadyFetch weather is in flight delivers BOTH glucose and weather
  {
    const freshTs = BASE_NOW_SEC - 20;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(freshTs),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: '0',
        WEATHER_UNIT: 'f',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const wSub = h.mock.subscriptions.find((s) => s.category === 'weather');
      assert.ok(wSub);

      h.mock.emit('appmessage', { payload: { REQUEST_DATA: 3, DEXCOM_TIMESTAMP: freshTs } });
      const gSub = h.mock.subscriptions.filter((s) => s.category === 'health').pop();
      gSub.onData(makeGlucoseEnvelope({ readingTs: freshTs + 300, value: 134 }));
      wSub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 66, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      assert.equal(h.mock.sentMessages.length, 2, 'both glucose and in-flight weather must be delivered');
      assert.equal(h.mock.sentMessages.some((m) => m.DEXCOM_VALUE === 134), true);
      assert.equal(h.mock.sentMessages.some((m) => m.WEATHER_TEMP === 66), true);
    } finally {
      h.cleanup();
    }
  }

  // 1c) REQUEST_DATA=2 during onUnsolicitedPayload piggyback does NOT drop unsent glucose
  {
    const t1 = BASE_NOW_SEC - 20;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(t1),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        WEATHER_UNIT: 'f',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');

      h.storage.setItem('LAST_WEATHER_FETCH_MS', '0');
      h.clock.advanceBy(300 * 1000);
      gSub.onData(makeGlucoseEnvelope({ readingTs: t1 + 300, value: 138 }));
      const wSub = h.mock.subscriptions.find((s) => s.category === 'weather');
      assert.ok(wSub);
      assert.equal(h.mock.sentMessages.length, 0);

      h.mock.emit('appmessage', { payload: { REQUEST_DATA: 2, DEXCOM_TIMESTAMP: t1 } });
      assert.equal(h.mock.sentMessages.length, 0);

      wSub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 73, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      assert.equal(h.mock.sentMessages.length, 1, 'piggybacked glucose must not be dropped by REQUEST_DATA=2');
      assert.equal(h.mock.sentMessages[0].DEXCOM_VALUE, 138);
      assert.equal(h.mock.sentMessages[0].WEATHER_TEMP, 73);
    } finally {
      h.cleanup();
    }
  }

  // 1d) updateSettings (weather-only, force=true) preserves unsent piggybacked glucose
  {
    const t1 = BASE_NOW_SEC - 20;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(t1),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        WEATHER_UNIT: 'f',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');

      h.storage.setItem('LAST_WEATHER_FETCH_MS', '0');
      h.clock.advanceBy(300 * 1000);
      gSub.onData(makeGlucoseEnvelope({ readingTs: t1 + 300, value: 147 }));
      assert.equal(h.mock.sentMessages.length, 0);

      const updPromise = h.mock.sendConfigMessage({ type: 'updateSettings', settings: { WEATHER_UNIT: 'c' } });
      assert.equal(h.mock.sentMessages.length, 1, 'weather-only updateSettings must flush unsent piggybacked glucose');
      assert.equal(h.mock.sentMessages[0].DEXCOM_VALUE, 147);

      const wSub2 = h.mock.subscriptions.filter((s) => s.category === 'weather').pop();
      wSub2.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 68, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      const updRes = await updPromise;
      assert.equal(updRes.ok, true);
      assert.equal(h.mock.sentMessages[1].WEATHER_TEMP, 20);
    } finally {
      h.cleanup();
    }
  }
});

test('Review fix #3: windowUnsynced keeps old window in SETTINGS_SYNC_KEY on NET_ERR and 3.5s COALESCE_DEADLINE_MS flush, updates on late full history ACK', async (t) => {
  // 3a) Dexcom NET_ERR during windowUnsynced REQUEST_DATA=1 keeps old window 120
  {
    const t1 = BASE_NOW_SEC - 400;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(t1),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        CGM_PLOT_WINDOW_MIN: '360',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('appmessage', { payload: { REQUEST_DATA: 1, DEXCOM_TIMESTAMP: t1 } });
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      gSub.onError({ code: 'TIMEOUT' });
      assert.equal(h.mock.sentMessages.length, 1);
      assert.equal(h.mock.sentMessages[0].DEXCOM_STATUS, DEXCOM_STATUS.NET_ERR);
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2').split('|')[1], '120', 'NET_ERR must not commit unsynced window 360');
    } finally {
      h.cleanup();
    }
  }

  // 3b) 3.5s COALESCE_DEADLINE_MS flush holds old window 120, then late full 6h history ACK commits 360
  {
    const t1 = BASE_NOW_SEC - 400;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(t1),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: '0',
        WEATHER_UNIT: 'f',
        CGM_PLOT_WINDOW_MIN: '360',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('appmessage', { payload: { REQUEST_DATA: 3, DEXCOM_TIMESTAMP: t1 } });
      const wSub = h.mock.subscriptions.find((s) => s.category === 'weather');
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      wSub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 70, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });

      // Cross 3.5s COALESCE_DEADLINE_MS without Dexcom finishing
      h.clock.advanceBy(3500);
      assert.equal(h.mock.sentMessages.length, 1);
      assert.equal(h.mock.sentMessages[0].WEATHER_STATUS, WEATHER_STATUS.OK);
      assert.equal('DEXCOM_HISTORY' in h.mock.sentMessages[0], false);
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2').split('|')[1], '120', 'deadline flush without history must keep old window 120');

      // Late full 6h history arrives and ACKs -> commits 360
      gSub.onData(makeGlucoseEnvelope({ readingTs: t1 + 300, value: 131, includeHistory: true }));
      assert.equal(h.mock.sentMessages.length, 2);
      assert.equal(h.mock.sentMessages[1].DEXCOM_HISTORY.length, 144);
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2').split('|')[1], '360', 'late full history ACK must commit window 360');
    } finally {
      h.cleanup();
    }
  }

  // 3c) updateSettings plotWindowChanged returning NET_ERR keeps prevWindowMin (120)
  {
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(BASE_NOW_SEC - 20),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      const updPromise = h.mock.sendConfigMessage({ type: 'updateSettings', settings: { CGM_PLOT_WINDOW_HR: 6 } });
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      assert.ok(gSub);
      gSub.onError({ code: 'TIMEOUT' });
      const res = await updPromise;
      assert.equal(res.ok, true);
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2').split('|')[1], '120', 'updateSettings NET_ERR must keep prevWindowMin 120');
    } finally {
      h.cleanup();
    }
  }

  // 3d) Follow-up non-window updateSettings (THEME_MODE: 1) while windowUnsynced preserves held 120
  {
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(BASE_NOW_SEC - 20),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      const upd1Promise = h.mock.sendConfigMessage({ type: 'updateSettings', settings: { CGM_PLOT_WINDOW_HR: 6 } });
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      assert.ok(gSub);
      gSub.onError({ code: 'TIMEOUT' });
      const res1 = await upd1Promise;
      assert.equal(res1.ok, true);
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '60,80,180,240|120|0,20,7|0|0|0');

      const res2 = await h.mock.sendConfigMessage({ type: 'updateSettings', settings: { THEME_MODE: 1 } });
      assert.equal(res2.ok, true);
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '60,80,180,240|120|1,20,7|0|0|0', 'non-window updateSettings must keep held window 120');
    } finally {
      h.cleanup();
    }
  }

  // 3e) Unsolicited NET_ERR push while windowUnsynced preserves held window 120
  {
    const freshTs = BASE_NOW_SEC - 20;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(freshTs),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        CGM_PLOT_WINDOW_MIN: '360',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
      assert.ok(gSub);

      gSub.onData(makeGlucoseEnvelope({ status: 'net', includeScalar: false, includeHistory: false }));
      assert.equal(h.mock.sentMessages.length, 1);
      assert.equal(h.mock.sentMessages[0].DEXCOM_STATUS, DEXCOM_STATUS.NET_ERR);
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2').split('|')[1], '120', 'unsolicited NET_ERR must preserve held window 120');
    } finally {
      h.cleanup();
    }
  }
});

test('Review fix #4: !watchNeedsReply fail cooldown guards async enumeratePlugins on unload and auto-attaches on cooldown expiry', async (t) => {
  // 4a) unload during pending async enumeratePlugins() in !watchNeedsReply cooldown does NOT zombie-attach
  {
    const freshTs = BASE_NOW_SEC - 20;
    let resolveEnum = null;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(freshTs),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NET_ERR),
        LAST_DEXCOM_FAIL_MS: String(BASE_NOW_MS - 30000),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      },
      enumeratePlugins: () => new Promise((resolve) => { resolveEnum = resolve; })
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      assert.equal(typeof resolveEnum, 'function');

      h.mock.emit('unload', {});
      // Resolve with empty list after unload -> must NOT call attachSilent / subscribeToSource
      resolveEnum([]);
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(h.mock.subscriptions.filter((s) => s.category === 'health').length, 0);
      assert.equal(h.mock.sentMessages.length, 0);
    } finally {
      h.cleanup();
    }
  }

  // 4b) !watchNeedsReply cooldown auto-attaches when remaining cooldown expires
  {
    const freshTs = BASE_NOW_SEC - 20;
    const failMs = BASE_NOW_MS - 30000; // 90s remaining
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(freshTs),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NET_ERR),
        LAST_DEXCOM_FAIL_MS: String(failMs),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      assert.equal(h.mock.subscriptions.filter((s) => s.category === 'health').length, 0);

      const remainingMs = 120000 - (h.clock.nowMs() - failMs);
      h.clock.advanceBy(remainingMs - 1);
      assert.equal(h.mock.subscriptions.filter((s) => s.category === 'health').length, 0);
      h.clock.advanceBy(1);
      assert.equal(h.mock.subscriptions.filter((s) => s.category === 'health').length, 1, 'must auto-attach after cooldown expires');
    } finally {
      h.cleanup();
    }
  }

  // 4c) Without unload, async enumeratePlugins() resolving [] during !watchNeedsReply cooldown clears fail ts & pushes NO_PLUGIN
  {
    const freshTs = BASE_NOW_SEC - 20;
    let resolveEnum = null;
    let enumCalls = 0;
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(freshTs),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NET_ERR),
        LAST_DEXCOM_FAIL_MS: String(BASE_NOW_MS - 30000),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      },
      enumeratePlugins: () => {
        enumCalls += 1;
        if (enumCalls === 1) {
          return new Promise((resolve) => { resolveEnum = resolve; });
        }
        return [];
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      assert.equal(typeof resolveEnum, 'function');
      assert.equal(h.mock.sentMessages.length, 0);

      // Plugin missing confirmed asynchronously during cooldown -> must clear LAST_DEXCOM_FAIL_MS and push NO_PLUGIN
      resolveEnum([]);
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(h.storage.getItem('LAST_DEXCOM_FAIL_MS'), null, 'must clear LAST_DEXCOM_FAIL_MS when plugin is missing');
      assert.equal(h.mock.sentMessages.length, 1);
      assert.equal(h.mock.sentMessages[0].DEXCOM_STATUS, DEXCOM_STATUS.NO_PLUGIN);
    } finally {
      h.cleanup();
    }
  }
});

test('Review fix #5: forceFull launch snapshot failing attempt 1 still sends full 48B DEXCOM_HISTORY on +2s retry', (t) => {
  const clock = createVirtualClock(BASE_NOW_MS);
  const forbidden = createForbiddenApiGuards();
  clock.install();
  t.after(() => { forbidden.assertZero(); clock.restore(); forbidden.restore(); });

  const replies = [];
  const pushed = [];
  const mock = createMockPebble({ forbidden });
  const adapter = new GlucosePluginAdapter({
    pebble: mock.pebble,
    nowFn: clock.nowMs,
    getPlotWindowMin: () => 120,
    onUnsolicitedPayload: (p) => pushed.push(p)
  });
  t.after(() => adapter.dispose());

  const staleTs = clock.nowSec() - 400;
  adapter.requestSnapshot(staleTs, (p) => replies.push(p), true);
  assert.equal(mock.subscriptions.length, 1);

  // Attempt 1 fails with TIMEOUT -> dispatches NET_ERR reply, keeps _needsFullHistory = true
  mock.subscriptions[0].onError({ code: 'TIMEOUT' });
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0], { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
  assert.equal(adapter._needsFullHistory, true);

  // +2s retry must request 'history' and deliver full 48B DEXCOM_HISTORY even at unchanged staleTs
  clock.advanceBy(ERROR_RETRY_BASE_MS);
  assert.equal(mock.subscriptions.length, 2);
  assert.equal(mock.subscriptions[1].properties.includes('history'), true);

  mock.subscriptions[1].onData(makeGlucoseEnvelope({ readingTs: staleTs, value: 123, includeHistory: true }));
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].DEXCOM_STATUS, DEXCOM_STATUS.OK);
  assert.equal(pushed[0].DEXCOM_HISTORY.length, 48, 'retry after forceFull NET_ERR must send full 48B history');
  assert.equal(adapter._needsFullHistory, false, '_needsFullHistory must reset once full history is dispatched');
});

test('Review fix #7: onUnsolicitedPayload falls back to stored LAST_DEXCOM_STATUS=NET_ERR when meta.prevSentStatus is null', (t) => {
  const freshTs = BASE_NOW_SEC - 20;
  let capturedOnUnsolicited = null;
  const origAdapt = glucoseMod.GlucosePluginAdapter.prototype._dispatchToConsumer;
  const h = createIndexHarness({
    initialStorage: {
      LAST_DEXCOM_TS: String(freshTs),
      LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NET_ERR),
      LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
      WEATHER_UNIT: 'f',
      LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
    }
  });
  try {
    h.mock.emit('ready', {});
    h.clock.advanceBy(h.exports.READY_DEFER_MS);
    const gSub = h.mock.subscriptions.find((s) => s.category === 'health');
    assert.ok(gSub);

    // Override _dispatchToConsumer once to pass meta.prevSentStatus === null with a fresh prevAckedTs (< 360s)
    // so ONLY the localStorage LAST_DEXCOM_STATUS=NET_ERR fallback can mark isCatchUp=true.
    h.storage.setItem('LAST_WEATHER_FETCH_MS', '0');
    glucoseMod.GlucosePluginAdapter.prototype._dispatchToConsumer = function (payload, hadTrailingNull, readingTs, mappedStatus) {
      capturedOnUnsolicited = this._onUnsolicitedPayload;
      this.watchAwaitingReply = false;
      this._pendingPullCallback = null;
      this._pendingPullForceFull = false;
      capturedOnUnsolicited(payload, { prevAckedTs: freshTs, prevSentStatus: null });
    };

    gSub.onData(makeGlucoseEnvelope({ readingTs: freshTs + 20, value: 135, includeHistory: true }));
    assert.equal(typeof capturedOnUnsolicited, 'function');
    assert.equal(h.mock.sentMessages.length, 1, 'meta.prevSentStatus===null must fall back to stored NET_ERR and bypass weather hold');
    assert.equal(h.mock.sentMessages[0].DEXCOM_STATUS, DEXCOM_STATUS.OK);
    assert.equal(h.mock.sentMessages[0].DEXCOM_VALUE, 135);
    assert.equal('WEATHER_STATUS' in h.mock.sentMessages[0], false);

    const wSub = h.mock.subscriptions.find((s) => s.category === 'weather');
    assert.ok(wSub, 'due weather must still run separately');
    wSub.onData({
      instances: [{ properties: { temperature: { numericValue: { value: 67, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
    });
    assert.equal(h.mock.sentMessages.length, 2);
    assert.equal(h.mock.sentMessages[1].WEATHER_STATUS, WEATHER_STATUS.OK);
  } finally {
    glucoseMod.GlucosePluginAdapter.prototype._dispatchToConsumer = origAdapt;
    h.cleanup();
  }
});

test('Auto-Scale Min (CGM_PLOT_DYNAMIC_MIN): defaults, coercion, persistence, getState, zero fetches, upgrade resync, and heldSig preservation', async () => {
  const index = require(INDEX_PATH);
  // 1) Defaults, coercion, persistence, settingsSignature (6 fields), settingsToAppMessage
  assert.equal(index.DEFAULT_PLOT_DYNAMIC_MIN, false);
  const sEmpty = createStorage();
  assert.equal(index.loadStoredPlotDynamicMin(sEmpty), false);

  const cases = [
    [true, true, '1'],
    [false, false, '0'],
    [1, true, '1'],
    [0, false, '0'],
    ['true', true, '1'],
    ['false', false, '0'],
    ['1', true, '1'],
    ['0', false, '0'],
    ['  TRUE  ', true, '1'],
    ['  0  ', false, '0'],
    ['invalid', false, '0'], // falls back to previous value (false)
    ['1', true, '1'],
    ['invalid', true, '1'],  // falls back to previous value (true)
    [null, true, '1']        // falls back to previous value (true)
  ];
  let expectedPrev = false;
  const sCoerce = createStorage();
  for (const [input, expected, stored] of cases) {
    const out = index.processClaySettings({ CGM_PLOT_DYNAMIC_MIN: input }, sCoerce);
    assert.equal(out.plotDynamicMin, expected, `input=${JSON.stringify(input)} prev=${expectedPrev}`);
    assert.equal(out.appMessage.CGM_PLOT_DYNAMIC_MIN, expected ? 1 : 0);
    assert.equal(sCoerce.getItem('CGM_PLOT_DYNAMIC_MIN'), stored);
    assert.equal(index.loadStoredPlotDynamicMin(sCoerce), expected);
    expectedPrev = expected;
  }

  const sigOff = index.settingsSignature(index.DEFAULT_THRESHOLDS, 120, index.DEFAULT_THEME_CONFIG, false, 'mgdl', false);
  const sigOn = index.settingsSignature(index.DEFAULT_THRESHOLDS, 120, index.DEFAULT_THEME_CONFIG, false, 'mgdl', true);
  assert.equal(sigOff, '60,80,180,240|120|0,20,7|0|0|0');
  assert.equal(sigOn, '60,80,180,240|120|0,20,7|0|0|1');
  assert.equal(sigOff.split('|')[1], '120');
  assert.equal(sigOn.split('|')[5], '1');
  assert.equal(index.settingsToAppMessage(index.DEFAULT_THRESHOLDS, 120, index.DEFAULT_THEME_CONFIG, false, 'mgdl', true).CGM_PLOT_DYNAMIC_MIN, 1);
  assert.equal(index.settingsToAppMessage(index.DEFAULT_THRESHOLDS, 120, index.DEFAULT_THEME_CONFIG, true, 'mmol', false).CGM_PLOT_DYNAMIC_MIN, 0);

  // 2) Live PKJS: getState, updateSettings allow-list acceptance, zero Dexcom/weather fetches on toggle
  const freshTs = BASE_NOW_SEC - 20;
  {
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(freshTs),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const st0 = await h.mock.sendConfigMessage({ type: 'getState' });
      assert.equal(st0.ok, true);
      assert.equal(st0.settings.plotDynamicMin, false);

      const subsBefore = h.mock.subscriptions.length;
      const rOn = await h.mock.sendConfigMessage({
        type: 'updateSettings',
        settings: { CGM_PLOT_DYNAMIC_MIN: true }
      });
      assert.equal(rOn.ok, true);
      assert.equal(rOn.synced, true);
      assert.equal(h.mock.subscriptions.length, subsBefore, 'toggling CGM_PLOT_DYNAMIC_MIN must trigger zero Dexcom/weather fetches');
      assert.equal(h.storage.getItem('CGM_PLOT_DYNAMIC_MIN'), '1');
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '60,80,180,240|120|0,20,7|0|0|1');
      assert.equal(h.mock.sentMessages[h.mock.sentMessages.length - 1].CGM_PLOT_DYNAMIC_MIN, 1);

      const st1 = await h.mock.sendConfigMessage({ type: 'getState' });
      assert.equal(st1.settings.plotDynamicMin, true);

      const rOff = await h.mock.sendConfigMessage({
        type: 'updateSettings',
        settings: { CGM_PLOT_DYNAMIC_MIN: false }
      });
      assert.equal(rOff.ok, true);
      assert.equal(h.mock.subscriptions.length, subsBefore, 'toggling CGM_PLOT_DYNAMIC_MIN off must trigger zero Dexcom/weather fetches');
      assert.equal(h.storage.getItem('CGM_PLOT_DYNAMIC_MIN'), '0');
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '60,80,180,240|120|0,20,7|0|0|0');
      assert.equal(h.mock.sentMessages[h.mock.sentMessages.length - 1].CGM_PLOT_DYNAMIC_MIN, 0);
    } finally {
      h.cleanup();
    }
  }

  // 3) 5-field -> 6-field V4->V5 upgrade resync sends CGM_PLOT_DYNAMIC_MIN: 0 once
  {
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(freshTs),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0' // legacy 5-field signature
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      assert.equal(h.mock.sentMessages.length, 1, '5-field stored sig must trigger one-time V4->V5 settings resync');
      assert.equal(h.mock.sentMessages[0].CGM_PLOT_DYNAMIC_MIN, 0);
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '60,80,180,240|120|0,20,7|0|0|0');
    } finally {
      h.cleanup();
    }
  }

  // 4) heldSig preservation during fail-cooldown window widening when dynamicMin === true
  {
    const h = createIndexHarness({
      initialStorage: {
        LAST_DEXCOM_TS: String(BASE_NOW_SEC - 400),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NET_ERR),
        LAST_DEXCOM_FAIL_MS: String(BASE_NOW_MS - 30000),
        LAST_WEATHER_FETCH_MS: String(BASE_NOW_MS),
        CGM_PLOT_WINDOW_MIN: '360',
        CGM_PLOT_DYNAMIC_MIN: '1',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|1'
      }
    });
    try {
      h.mock.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      assert.equal(h.mock.sentMessages.length, 1);
      assert.equal(h.mock.sentMessages[0].DEXCOM_STATUS, DEXCOM_STATUS.NET_ERR);
      assert.equal(h.mock.sentMessages[0].CGM_PLOT_DYNAMIC_MIN, 1);
      const synced = h.storage.getItem('LAST_SYNCED_SETTINGS_V2');
      assert.equal(synced, '60,80,180,240|120|0,20,7|0|0|1', 'heldSig must hold window 120 and preserve dynamicMin=1');
    } finally {
      h.cleanup();
    }
  }
});

test('Auto-Scale Min: config.html DOM hydration, toggle dispatch, pre-hydration disable, and copy invariants', async () => {
  const vm = require('node:vm');
  const html = fs.readFileSync(CONFIG_HTML_PATH, 'utf8');
  assert.ok(html.includes('Sets reading colors and graph auto-scale.'));
  assert.ok(!html.includes('(no alerts)'));
  assert.ok(html.includes('Auto-Scale Min'));
  assert.ok(html.includes('Zooms bottom to Target Low; expands down to Min for lows.'));
  assert.ok(html.includes('Auto-Scale Max'));
  assert.ok(html.includes('Zooms top to Target High; expands up to Max for highs.'));
  assert.ok(html.indexOf('for="dynamic-min"') < html.indexOf('for="dynamic-max"'), 'Auto-Scale Min must appear above Auto-Scale Max');
  assert.ok(!/[\u2013\u2014]/.test(html), 'config.html must contain zero em-dashes or en-dashes');

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const elements = new Map();
  const sentMessages = [];
  let timers = [];
  let nextTimerId = 1;
  let resolveGetState = null;

  function makeEl(id, initialValue = '') {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const el = {
      id,
      value: initialValue,
      checked: false,
      disabled: false,
      className: '',
      textContent: '',
      children,
      get firstChild() { return children.length ? children[0] : null; },
      appendChild(child) { children.push(child); return child; },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx !== -1) children.splice(idx, 1);
        return child;
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch(ev, extra = {}) {
        const fns = listeners.get(ev) || [];
        const eventObj = { preventDefault() {}, ...extra };
        for (const fn of fns) fn(eventObj);
      }
    };
    elements.set(id, el);
    return el;
  }

  for (const [id, val] of [
    ['status-banner', ''], ['status-banner-text', ''], ['sources-list', ''],
    ['plugins-compat-note', ''], ['unit-mgdl', ''], ['unit-mmol', ''],
    ['sec-target', 'Target Range (mg/dL)'], ['plot-range-heading', 'Graph Range (mg/dL)'],
    ['target-min', '80'], ['target-max', '180'], ['target-msg', ''],
    ['plot-window', '2'], ['plot-window-val', '2 hrs'],
    ['plot-min', '60'], ['plot-max', '240'], ['plot-msg', ''],
    ['dynamic-min', ''], ['dynamic-max', ''], ['theme-mode', '0'], ['dark-schedule-wrap', ''],
    ['dark-start', '20'], ['dark-end', '7'], ['weather-unit', 'auto']
  ]) {
    makeEl(id, val);
  }

  const pebble = {
    sendMessage(target, msg) {
      sentMessages.push(msg);
      if (msg.type === 'getState') {
        return new Promise((resolve) => { resolveGetState = resolve; });
      }
      return Promise.resolve({ ok: true, synced: true });
    },
    addEventListener() {}
  };

  const sandbox = {
    document: {
      hidden: false,
      getElementById(id) { return elements.get(id) || null; },
      createElement(tag) { return makeEl(`__tmp_${tag}_${Math.random()}`); },
      createTextNode(text) { return { textContent: String(text) }; },
      addEventListener() {}
    },
    window: { Pebble: pebble, addEventListener() {} },
    Pebble: pebble,
    setTimeout(fn) {
      const id = nextTimerId++;
      timers.push({ id, fn });
      return id;
    },
    clearTimeout(id) {
      timers = timers.filter((t) => t.id !== id);
    },
    Promise, Number, String, Boolean, Math, Array, Object, RegExp, Error, isFinite, parseInt
  };

  vm.runInNewContext(scriptMatch[1], sandbox);
  const dynMinEl = elements.get('dynamic-min');
  assert.equal(dynMinEl.disabled, true, 'dynamic-min must be disabled before hydration');

  // Change before hydration must not dispatch updateSettings
  dynMinEl.checked = true;
  dynMinEl.dispatch('change');
  assert.equal(sentMessages.filter((m) => m.type === 'updateSettings').length, 0);

  // Hydrate with plotDynamicMin: true
  resolveGetState({
    ok: true,
    settings: {
      glucoseUnit: 'mgdl',
      thresholdsCustomized: false,
      plotMin: 60,
      targetMin: 80,
      targetMax: 180,
      plotMax: 240,
      plotWindowHr: 2,
      plotDynamicMin: true,
      plotDynamicMax: false,
      themeMode: 0,
      themeDarkStart: 20,
      themeDarkEnd: 7,
      weatherUnit: 'auto'
    },
    dataSources: {
      pluginsSupported: true,
      dexcomPluginInstalled: true,
      glucoseProviders: [{ name: DEXCOM_PLUGIN_NAME }],
      weatherProviders: [{ name: 'Weather' }],
      glucoseProviderName: DEXCOM_PLUGIN_NAME,
      weatherProviderName: 'Weather',
      glucoseStatus: 'ok',
      weatherStatus: 'ok'
    }
  });
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(dynMinEl.disabled, false, 'dynamic-min must be enabled after hydration');
  assert.equal(dynMinEl.checked, true, 'dynamic-min must hydrate from plotDynamicMin=true');

  // Toggle off -> dispatches CGM_PLOT_DYNAMIC_MIN: false
  dynMinEl.checked = false;
  dynMinEl.dispatch('change');
  const timersCopy = timers.slice();
  timers = [];
  for (const t of timersCopy) t.fn();
  for (let i = 0; i < 6; i++) await Promise.resolve();
  const upd1 = sentMessages.filter((m) => m.type === 'updateSettings').pop();
  assert.ok(upd1);
  assert.equal(upd1.settings.CGM_PLOT_DYNAMIC_MIN, false);
  assert.equal(upd1.settings.CGM_PLOT_DYNAMIC_MAX, false);
});
