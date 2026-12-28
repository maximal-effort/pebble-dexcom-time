'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const INDEX_PATH = path.resolve(__dirname, '../../src/pkjs/index.js');
const {
  GlucosePluginAdapter,
  DEXCOM_PLUGIN_UUID,
  DEXCOM_PLUGIN_NAME,
  DEXCOM_STATUS,
  PLUGIN_REINSTALL_POLL_MS,
  PLUGIN_REINSTALL_MAX_ATTEMPTS,
  parseGlucosePluginEnvelope,
  enforceInt32Payload
} = require(path.resolve(__dirname, '../../src/pkjs/glucose_plugin_adapter.js'));
const {
  WeatherPluginAdapter,
  WEATHER_STATUS,
  WEATHER_TIMEOUT_MS
} = require(path.resolve(__dirname, '../../src/pkjs/weather_plugin_adapter.js'));

const NOW_MS = new Date(2026, 5, 15, 15, 0, 0).getTime();
const NOW_SEC = Math.floor(NOW_MS / 1000);

function createStorage(initial = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [String(k), String(v)]));
  return {
    getItem(k) { return store.has(String(k)) ? store.get(String(k)) : null; },
    setItem(k, v) { store.set(String(k), String(v)); },
    removeItem(k) { store.delete(String(k)); },
    clear() { store.clear(); }
  };
}

function createVirtualClock(startMs = NOW_MS) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map();
  const origNow = Date.now;
  const origSet = global.setTimeout;
  const origClear = global.clearTimeout;

  return {
    nowMs: () => nowMs,
    install() {
      Date.now = () => nowMs;
      global.setTimeout = (fn, delay = 0, ...args) => {
        const id = nextId++;
        timers.set(id, { id, fn, args, due: nowMs + Math.max(0, Number(delay) || 0) });
        return { id, unref() { return this; } };
      };
      global.clearTimeout = (h) => timers.delete(h && h.id !== undefined ? h.id : h);
    },
    advanceBy(ms) {
      const target = nowMs + ms;
      while (true) {
        let next = null;
        for (const t of timers.values()) {
          if (t.due <= target && (!next || t.due < next.due || (t.due === next.due && t.id < next.id))) next = t;
        }
        if (!next) break;
        timers.delete(next.id);
        nowMs = next.due;
        next.fn(...next.args);
      }
      nowMs = target;
    },
    restore() {
      timers.clear();
      Date.now = origNow;
      global.setTimeout = origSet;
      global.clearTimeout = origClear;
    }
  };
}

function createGuards() {
  const counts = { xhr: 0, fetch: 0, geo: 0, invokeAction: 0 };
  const origXHR = global.XMLHttpRequest;
  const origFetch = global.fetch;
  const origNav = Object.getOwnPropertyDescriptor(global, 'navigator');

  global.XMLHttpRequest = class { constructor() { counts.xhr += 1; throw new Error('XHR forbidden'); } };
  global.fetch = () => { counts.fetch += 1; throw new Error('fetch forbidden'); };
  Object.defineProperty(global, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      geolocation: {
        getCurrentPosition() { counts.geo += 1; throw new Error('geo forbidden'); }
      }
    }
  });

  return {
    counts,
    assertZero() {
      assert.deepEqual(counts, { xhr: 0, fetch: 0, geo: 0, invokeAction: 0 });
    },
    restore() {
      if (origXHR === undefined) delete global.XMLHttpRequest; else global.XMLHttpRequest = origXHR;
      if (origFetch === undefined) delete global.fetch; else global.fetch = origFetch;
      if (origNav) Object.defineProperty(global, 'navigator', origNav); else delete global.navigator;
    }
  };
}

function createHarness(initialStorage = {}, extraPebble = {}) {
  const clock = createVirtualClock(NOW_MS);
  const guards = createGuards();
  const storage = createStorage(initialStorage);
  const listeners = new Map();
  const sentMessages = [];
  const subs = [];

  const pebble = {
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    subscribeToSource(spec) {
      if (spec.category === 'health' && spec.item === 'glucose') {
        assert.equal(spec.plugin, DEXCOM_PLUGIN_UUID, 'health/glucose MUST specify DEXCOM_PLUGIN_UUID');
      } else {
        assert.equal('plugin' in spec, false, 'non-glucose plugin UUID must never be passed');
      }
      const rec = { ...spec, unsubscribed: false, unsubscribeCalls: 0 };
      const handle = {
        unsubscribe() { rec.unsubscribed = true; rec.unsubscribeCalls += 1; }
      };
      subs.push(rec);
      if (typeof extraPebble.onSubscribe === 'function') extraPebble.onSubscribe(rec);
      return handle;
    },
    enumeratePlugins: extraPebble.enumeratePlugins || (() => [
      { name: DEXCOM_PLUGIN_NAME, uuid: DEXCOM_PLUGIN_UUID, sources: [{ category: 'health', items: ['glucose'] }] }
    ]),
    sendAppMessage(dict, ack, nack) {
      sentMessages.push(dict);
      if (typeof extraPebble.sendAppMessage === 'function') {
        extraPebble.sendAppMessage(dict, ack, nack);
      } else if (typeof ack === 'function') {
        ack({});
      }
    },
    invokeAction() {
      guards.counts.invokeAction += 1;
      throw new Error('invokeAction forbidden');
    }
  };

  const origLS = global.localStorage;
  const origPebble = global.Pebble;
  clock.install();
  global.localStorage = storage;
  global.Pebble = pebble;

  delete require.cache[INDEX_PATH];
  const exportsObj = require(INDEX_PATH);

  return {
    exports: exportsObj,
    clock,
    guards,
    storage,
    pebble,
    subs,
    sentMessages,
    emit(ev, payload) {
      for (const fn of (listeners.get(ev) || [])) fn(payload);
    },
    sendConfigMessage(data) {
      return new Promise((resolve) => {
        for (const fn of (listeners.get('configmessage') || [])) fn({ data, respond: resolve });
      });
    },
    cleanup() {
      guards.assertZero();
      clock.restore();
      guards.restore();
      if (origLS === undefined) delete global.localStorage; else global.localStorage = origLS;
      if (origPebble === undefined) delete global.Pebble; else global.Pebble = origPebble;
    }
  };
}

test('Regression: malformed configmessage payloads never throw or overwrite stored settings', async (t) => {
  const h = createHarness({
    CGM_PLOT_MIN: '55',
    CGM_TARGET_MIN: '70',
    CGM_TARGET_MAX: '140',
    CGM_PLOT_MAX: '220',
    WEATHER_UNIT: 'c'
  });
  t.after(h.cleanup);

  for (const bad of [null, undefined, 'str', 42, {}, { type: 'unknownOp' }]) {
    const res = await h.sendConfigMessage(bad);
    assert.equal(res.ok, false);
  }

  assert.equal(h.storage.getItem('CGM_PLOT_MIN'), '55');
  assert.equal(h.storage.getItem('CGM_TARGET_MIN'), '70');
  assert.equal(h.storage.getItem('CGM_TARGET_MAX'), '140');
  assert.equal(h.storage.getItem('CGM_PLOT_MAX'), '220');
  assert.equal(h.storage.getItem('WEATHER_UNIT'), 'c');
});

test('Regression: hostile glucose plugin envelopes fail safely to NET_ERR/SETUP/NONE without NaN or Int32 overflow', () => {
  for (const hostile of [null, undefined, 42, 'bad', { instances: [null] }, { instances: [{}] }]) {
    const res = parseGlucosePluginEnvelope(hostile, NOW_SEC);
    assert.equal(res.status, DEXCOM_STATUS.NET_ERR);
  }
  const nonArrayInstances = parseGlucosePluginEnvelope({ instances: 'not-array' }, NOW_SEC);
  assert.ok([DEXCOM_STATUS.NET_ERR, DEXCOM_STATUS.NONE].includes(nonArrayInstances.status));
  assert.equal(parseGlucosePluginEnvelope({ instances: [] }, NOW_SEC).status, DEXCOM_STATUS.SETUP);

  const nanVal = parseGlucosePluginEnvelope({
    instances: [{ properties: { value: { numericValue: { value: NaN, unit: 'mg/dl' } }, time: { timestamp: { value: NOW_SEC - 10 } } } }]
  }, NOW_SEC);
  assert.equal(nanVal.status, DEXCOM_STATUS.NET_ERR);

  const infVal = parseGlucosePluginEnvelope({
    instances: [{ properties: { value: { numericValue: { value: Infinity, unit: 'mg/dl' } }, time: { timestamp: { value: NOW_SEC - 10 } } } }]
  }, NOW_SEC);
  assert.equal(infVal.status, DEXCOM_STATUS.NET_ERR);

  assert.deepEqual(enforceInt32Payload({ DEXCOM_VALUE: 2147483648 }), { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
  assert.deepEqual(enforceInt32Payload({ DEXCOM_VALUE: -2147483649 }), { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
});

test('Regression: synchronous onData/onError inside subscribeToSource still unsubscribes one-shot weather cleanly', (t) => {
  const clock = createVirtualClock(NOW_MS);
  const guards = createGuards();
  clock.install();
  t.after(() => { guards.assertZero(); clock.restore(); guards.restore(); });

  const handles = [];
  const syncPebble = {
    subscribeToSource(spec) {
      assert.equal('plugin' in spec, false);
      const h = { unsubscribed: false, unsubscribe() { this.unsubscribed = true; } };
      handles.push(h);
      spec.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 72, unit: 'F' } } } }]
      });
      return h;
    }
  };
  const adapter = new WeatherPluginAdapter({ pebble: syncPebble, storage: createStorage(), nowFn: clock.nowMs });
  let out = null;
  adapter.fetchWeatherOneShot('f', (p) => { out = p; });
  assert.equal(out.WEATHER_STATUS, WEATHER_STATUS.OK);
  assert.equal(out.WEATHER_TEMP, 72);
  assert.equal(handles.length, 1);
  assert.equal(handles[0].unsubscribed, true, 'pendingUnsub must clean up synchronous callback handle');
  adapter.dispose();
});

test('Regression: stale glucose subscription callbacks are ignored after resubscribe/dispose', (t) => {
  const clock = createVirtualClock(NOW_MS);
  const guards = createGuards();
  clock.install();
  t.after(() => { guards.assertZero(); clock.restore(); guards.restore(); });

  const pushed = [];
  const subs = [];
  const pebble = {
    subscribeToSource(spec) {
      subs.push(spec);
      return { unsubscribe() {} };
    }
  };
  const adapter = new GlucosePluginAdapter({
    pebble,
    nowFn: clock.nowMs,
    onUnsolicitedPayload: (p) => pushed.push(p)
  });

  adapter.attachSilent(0);
  adapter.requestSnapshot(0, () => {}, true);
  assert.equal(subs.length, 2);

  // Stale sub #0 fires after being superseded by sub #1
  subs[0].onData({
    instances: [{ properties: { value: { numericValue: { value: 99, unit: 'mg/dl' } }, time: { timestamp: { value: NOW_SEC - 10 } } } }]
  });
  assert.equal(pushed.length, 0);

  adapter.dispose();
  subs[1].onData({
    instances: [{ properties: { value: { numericValue: { value: 111, unit: 'mg/dl' } }, time: { timestamp: { value: NOW_SEC - 10 } } } }]
  });
  assert.equal(pushed.length, 0);
});

test('Regression: mergeAppMessageDicts prevents Franken-packets & canCoalesceAppMessage preserves full-before-delta ordering', (t) => {
  const h = createHarness();
  t.after(h.cleanup);

  const merged = { DEXCOM_VALUE: 120, DEXCOM_HISTORY: [1, 2, 3, 4], WEATHER_TEMP: 70 };
  h.exports.mergeAppMessageDicts(merged, { DEXCOM_STATUS: DEXCOM_STATUS.NET_ERR });
  assert.equal('DEXCOM_VALUE' in merged, false);
  assert.equal('DEXCOM_HISTORY' in merged, false);
  assert.equal(merged.DEXCOM_STATUS, DEXCOM_STATUS.NET_ERR);
  assert.equal(merged.WEATHER_TEMP, 70);

  assert.equal(
    h.exports.canCoalesceAppMessage({ DEXCOM_VALUE: 120, DEXCOM_HISTORY: [1, 2] }, { DEXCOM_VALUE: 125 }),
    false,
    'must never squash a compact delta onto a queued full history packet'
  );
  assert.equal(
    h.exports.canCoalesceAppMessage({ DEXCOM_VALUE: 120, DEXCOM_HISTORY: [1, 2] }, { WEATHER_TEMP: 65 }),
    true
  );
});

test('Regression: slow weather never aborts glucose delivery in coalesced fetch', (t) => {
  const h = createHarness({ LAST_WEATHER_FETCH_MS: '0', WEATHER_UNIT: 'f' });
  t.after(h.cleanup);

  h.emit('appmessage', { payload: { REQUEST_DATA: 3, DEXCOM_TIMESTAMP: 0 } });
  const wSub = h.subs.find((s) => s.category === 'weather');
  const gSub = h.subs.find((s) => s.category === 'health');

  gSub.onData({
    pluginUuid: DEXCOM_PLUGIN_UUID,
    instances: [{
      properties: {
        status: { shortText: { text: 'ok' } },
        value: { numericValue: { value: 152, unit: 'mg/dl' } },
        trend: { shortText: { text: 'Flat' } },
        time: { timestamp: { value: NOW_SEC - 10 } }
      }
    }]
  });

  // Weather never replies; times out at 1500ms
  h.clock.advanceBy(WEATHER_TIMEOUT_MS);
  assert.equal(wSub.unsubscribed, true);
  assert.equal(h.sentMessages.length, 1);
  assert.equal(h.sentMessages[0].DEXCOM_VALUE, 152);
  assert.equal(h.sentMessages[0].WEATHER_STATUS, WEATHER_STATUS.NET_ERR);
});

test('Regression: SETUP/NONE resets watchAckedTs so recovery sends full DEXCOM_HISTORY', (t) => {
  const clock = createVirtualClock(NOW_MS);
  const guards = createGuards();
  clock.install();
  t.after(() => { guards.assertZero(); clock.restore(); guards.restore(); });

  const pushed = [];
  const subs = [];
  const pebble = {
    subscribeToSource(spec) {
      subs.push(spec);
      return { unsubscribe() {} };
    }
  };
  const adapter = new GlucosePluginAdapter({
    pebble,
    nowFn: clock.nowMs,
    getPlotWindowMin: () => 120,
    onUnsolicitedPayload: (p) => pushed.push(p)
  });
  t.after(() => adapter.dispose());

  const t1 = NOW_SEC - 20;
  const makeOkEnv = (ts, val) => ({
    pluginUuid: DEXCOM_PLUGIN_UUID,
    instances: [{
      properties: {
        status: { shortText: { text: 'ok' } },
        value: { numericValue: { value: val, unit: 'mg/dl' } },
        trend: { shortText: { text: 'Flat' } },
        time: { timestamp: { value: ts } },
        history: {
          series: {
            start: ts - 23 * 300,
            stepSec: 300,
            numericValue: { unit: 'mg/dl', values: Array.from({ length: 24 }, (_, i) => 100 + i) }
          }
        }
      }
    }]
  });

  adapter.attachSilent(0);
  subs[0].onData(makeOkEnv(t1, 123));
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].DEXCOM_HISTORY.length, 48);

  // SETUP wipes watch history; adapter must clear watchAckedTs
  subs[0].onData({ pluginUuid: DEXCOM_PLUGIN_UUID, instances: [] });
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1].DEXCOM_STATUS, DEXCOM_STATUS.SETUP);
  assert.equal(adapter.watchAckedTs, 0);

  // Recover at same T1 -> must send full 48B DEXCOM_HISTORY
  subs[0].onData(makeOkEnv(t1, 123));
  assert.equal(pushed.length, 3);
  assert.equal(pushed[2].DEXCOM_STATUS, DEXCOM_STATUS.OK);
  assert.equal(pushed[2].DEXCOM_HISTORY.length, 48);

  // NONE wipes watch history; markWatchAcked also clears watchAckedTs
  adapter.markWatchAcked(0, DEXCOM_STATUS.NONE);
  assert.equal(adapter.watchAckedTs, 0);
  subs[0].onData(makeOkEnv(t1 + 300, 128));
  assert.equal(pushed.length, 4);
  assert.equal(pushed[3].DEXCOM_HISTORY.length, 48, 'recovery after NONE must send full history even at T1+300');
});

test('Regression: ready seeding persists LAST_DEXCOM_STATUS for silent errors and immediate recovery', (t) => {
  const t1 = NOW_SEC - 20;

  // 1) Persistent AUTH_ERR stays silent (0 BLE packets) on respawn; recovery at T1 emits tiny scalar OK
  const hAuth = createHarness({
    LAST_DEXCOM_TS: String(t1),
    LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.AUTH_ERR),
    LAST_WEATHER_FETCH_MS: String(NOW_MS),
    LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
  });
  hAuth.emit('ready', {});
  hAuth.clock.advanceBy(hAuth.exports.READY_DEFER_MS);
  const gSubAuth = hAuth.subs.find((s) => s.category === 'health');
  assert.ok(gSubAuth);

  // Still AUTH_ERR -> 0 BLE packets
  gSubAuth.onData({ pluginUuid: DEXCOM_PLUGIN_UUID, instances: [{ properties: { status: { shortText: { text: 'auth' } } } }] });
  assert.equal(hAuth.sentMessages.length, 0);

  // Recovers to OK at same T1 -> AUTH_ERR wiped watch history, so recovery emits full 48B DEXCOM_HISTORY
  gSubAuth.onData({
    pluginUuid: DEXCOM_PLUGIN_UUID,
    instances: [{
      properties: {
        status: { shortText: { text: 'ok' } },
        value: { numericValue: { value: 118, unit: 'mg/dl' } },
        trend: { shortText: { text: 'Flat' } },
        time: { timestamp: { value: t1 } },
        history: {
          series: {
            start: t1 - 23 * 300,
            stepSec: 300,
            numericValue: { unit: 'mg/dl', values: Array.from({ length: 24 }, () => 118) }
          }
        }
      }
    }]
  });
  assert.equal(hAuth.sentMessages.length, 1);
  assert.equal(hAuth.sentMessages[0].DEXCOM_STATUS, DEXCOM_STATUS.OK);
  assert.equal(hAuth.sentMessages[0].DEXCOM_VALUE, 118);
  assert.equal(hAuth.sentMessages[0].DEXCOM_HISTORY.length, 48);
  assert.equal(hAuth.storage.getItem('LAST_DEXCOM_STATUS'), String(DEXCOM_STATUS.OK));
  hAuth.cleanup();

  // 2) Persistent SETUP stays silent on respawn; recovery emits full 48B DEXCOM_HISTORY
  const hSetup = createHarness({
    LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.SETUP),
    LAST_WEATHER_FETCH_MS: String(NOW_MS),
    LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
  });
  hSetup.emit('ready', {});
  hSetup.clock.advanceBy(hSetup.exports.READY_DEFER_MS);
  const gSubSetup = hSetup.subs.find((s) => s.category === 'health');
  assert.ok(gSubSetup);

  gSubSetup.onData({ pluginUuid: DEXCOM_PLUGIN_UUID, instances: [] });
  assert.equal(hSetup.sentMessages.length, 0);

  gSubSetup.onData({
    pluginUuid: DEXCOM_PLUGIN_UUID,
    instances: [{
      properties: {
        status: { shortText: { text: 'ok' } },
        value: { numericValue: { value: 121, unit: 'mg/dl' } },
        trend: { shortText: { text: 'Flat' } },
        time: { timestamp: { value: t1 } },
        history: {
          series: {
            start: t1 - 23 * 300,
            stepSec: 300,
            numericValue: { unit: 'mg/dl', values: Array.from({ length: 24 }, () => 121) }
          }
        }
      }
    }]
  });
  assert.equal(hSetup.sentMessages.length, 1);
  assert.equal(hSetup.sentMessages[0].DEXCOM_STATUS, DEXCOM_STATUS.OK);
  assert.equal(hSetup.sentMessages[0].DEXCOM_HISTORY.length, 48);
  hSetup.cleanup();
});

test('Regression: unitless text, sensor-error strings, malformed envelopes, and >=6h scalars are rejected or yield NONE', () => {
  const recentHist = {
    series: {
      start: NOW_SEC - 300,
      stepSec: 300,
      numericValue: { unit: 'mg/dl', values: [110, 112] }
    }
  };

  // Unitless numeric text / sensor error with status 'ok' must be NET_ERR (never fabricate OK from history)
  for (const badText of ['5.5', '120', '?SN', '???']) {
    const res = parseGlucosePluginEnvelope({
      instances: [{
        properties: {
          status: { shortText: { text: 'ok' } },
          value: { shortText: { text: badText } },
          time: { timestamp: { value: NOW_SEC - 10 } },
          history: recentHist
        }
      }]
    }, NOW_SEC);
    assert.equal(res.status, DEXCOM_STATUS.NET_ERR, `expected NET_ERR for value text "${badText}"`);
  }

  // Malformed value shapes (non-object, array, unitless numeric value field)
  for (const badVal of ['LOW', '120', [], { value: 120 }, { numericValue: [] }]) {
    const res = parseGlucosePluginEnvelope({
      instances: [{
        properties: {
          status: { shortText: { text: 'ok' } },
          value: badVal,
          time: { timestamp: { value: NOW_SEC - 10 } }
        }
      }]
    }, NOW_SEC);
    assert.equal(res.status, DEXCOM_STATUS.NET_ERR);
  }

  // Malformed envelopes must be NET_ERR (never wipe flash via NONE)
  for (const badEnv of [[], { instances: 'bad' }, { properties: [] }, {}, { status: { shortText: { text: 'ok' } } }]) {
    const res = parseGlucosePluginEnvelope(badEnv, NOW_SEC);
    assert.equal(res.status, DEXCOM_STATUS.NET_ERR);
  }

  // >=6h scalar without recent <6h history must yield NONE (not OK)
  const expiredScalar = parseGlucosePluginEnvelope({
    instances: [{
      properties: {
        status: { shortText: { text: 'ok' } },
        value: { numericValue: { value: 125, unit: 'mg/dl' } },
        time: { timestamp: { value: NOW_SEC - 21600 } }
      }
    }]
  }, NOW_SEC);
  assert.equal(expiredScalar.status, DEXCOM_STATUS.NONE);
});

test('Regression: minor negative clock skew (-5s) still arms passive lagFallbackTimer', (t) => {
  const clock = createVirtualClock(NOW_MS);
  const guards = createGuards();
  clock.install();
  t.after(() => { guards.assertZero(); clock.restore(); guards.restore(); });

  const subs = [];
  const adapter = new GlucosePluginAdapter({
    pebble: { subscribeToSource(spec) { subs.push(spec); return { unsubscribe() {} }; } },
    nowFn: clock.nowMs
  });
  t.after(() => adapter.dispose());

  adapter.attachSilent(0);
  subs[0].onData({
    pluginUuid: DEXCOM_PLUGIN_UUID,
    instances: [{
      properties: {
        status: { shortText: { text: 'ok' } },
        value: { numericValue: { value: 115, unit: 'mg/dl' } },
        trend: { shortText: { text: 'Flat' } },
        time: { timestamp: { value: NOW_SEC + 5 } }
      }
    }]
  });
  assert.notEqual(adapter.lagFallbackTimer, null, 'ageSec = -5 must still arm lagFallbackTimer');
});

test('Regression: stripped settings batch ACK does not overwrite SETTINGS_SYNC_KEY and concurrent preferences/units callers queue', async (t) => {
  // 1) Stripped settings batch ACK must not overwrite SETTINGS_SYNC_KEY
  const h = createHarness({
    WEATHER_UNIT: 'f',
    LAST_WEATHER_FETCH_MS: String(NOW_MS)
  });
  t.after(h.cleanup);

  // Batch A: changes WEATHER_UNIT to 'c' + theme DARK (waits for weather/location)
  const batchAPromise = h.sendConfigMessage({
    type: 'updateSettings',
    settings: { WEATHER_UNIT: 'c', THEME_MODE: 1 }
  });
  const wSub = h.subs.find((s) => s.category === 'weather');
  assert.ok(wSub);

  // Batch B: changes theme to AUTO (strips settings from in-flight Batch A and syncs immediately)
  const batchBRes = await h.sendConfigMessage({
    type: 'updateSettings',
    settings: { THEME_MODE: 2 }
  });
  assert.equal(batchBRes.ok, true);
  const expectedSig = '60,80,180,240|120|2,20,7|0|0|0';
  assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), expectedSig);

  // Batch A weather completes after its settings were stripped -> must keep Batch B's SETTINGS_SYNC_KEY
  wSub.onData({
    instances: [{ properties: { temperature: { numericValue: { value: 68, unit: 'F' } } } }]
  });
  await batchAPromise;
  assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), expectedSig);

  // 2) Concurrent refreshPreferredTempUnit callers queue onto the in-flight read
  const clock = createVirtualClock(NOW_MS);
  const guards = createGuards();
  clock.install();
  t.after(() => { guards.assertZero(); clock.restore(); guards.restore(); });

  const prefSubs = [];
  const weatherAdapter = new WeatherPluginAdapter({
    pebble: {
      subscribeToSource(spec) {
        prefSubs.push(spec);
        return { unsubscribe() {} };
      }
    },
    storage: createStorage(),
    nowFn: clock.nowMs
  });
  t.after(() => weatherAdapter.dispose());

  const results = [];
  weatherAdapter.refreshPreferredTempUnit(true, (u) => results.push(u));
  weatherAdapter.refreshPreferredTempUnit(false, (u) => results.push(u));
  assert.equal(prefSubs.length, 1, 'concurrent callers must share one preferences/units read');
  assert.equal(results.length, 0, 'second caller must wait instead of early-falling back to f');

  prefSubs[0].onData({
    instances: [{ properties: { temperature: { shortText: { text: 'C' } } } }]
  });
  assert.deepEqual(results, ['c', 'c']);
});

test('Regression: active provider resolution picks single weather provider without UUID leakage and preserves granular statuses', async (t) => {
  const { PluginDiscoveryService } = require(path.resolve(__dirname, '../../src/pkjs/plugin_discovery_service.js'));
  const plugins = [
    {
      name: DEXCOM_PLUGIN_NAME,
      uuid: DEXCOM_PLUGIN_UUID,
      sources: [{ category: 'health', items: ['glucose'] }]
    },
    {
      name: 'Weather',
      uuid: '00000000-0000-0000-0001-000000000002',
      sources: [{ category: 'weather', items: ['location'] }]
    },
    {
      name: 'Home Assistant WS',
      uuid: 'cccc1111-2222-3333-4444-555566667777',
      sources: [{ category: 'weather', items: ['location'] }]
    }
  ];

  // Before first weather onData: prefers built-in Weather instead of joining both names
  const discDefault = new PluginDiscoveryService({ pebble: { enumeratePlugins: () => plugins } }).discover();
  assert.equal(discDefault.activeWeatherProvider, 'Weather');
  assert.equal(discDefault.activeGlucoseProvider, 'Pebble Dexcom Plugin');
  assert.equal(JSON.stringify(discDefault).includes('cccc1111-2222'), false);
  assert.equal(JSON.stringify(discDefault).includes('00000000-0000'), false);

  // When runtime reports Home Assistant WS UUID as active provider: resolves strictly to Home Assistant WS
  const discHa = new PluginDiscoveryService({ pebble: { enumeratePlugins: () => plugins } }).discover(null, {
    weatherUuid: 'CCCC1111-2222-3333-4444-555566667777',
    glucoseUuid: DEXCOM_PLUGIN_UUID
  });
  assert.equal(discHa.activeWeatherProvider, 'Home Assistant WS');
  assert.equal(discHa.activeGlucoseProvider, 'Pebble Dexcom Plugin');
  assert.equal(JSON.stringify(discHa).includes('cccc1111-2222'), false);

  // WeatherPluginAdapter.getStatusSummary() tracks ok, permission_denied, plugin_unavailable, net_err, and pluginUuid
  const clock = createVirtualClock(NOW_MS);
  const guards = createGuards();
  clock.install();
  t.after(() => { guards.assertZero(); clock.restore(); guards.restore(); });

  const wSubs = [];
  const wAdapter = new WeatherPluginAdapter({
    pebble: {
      subscribeToSource(spec) {
        wSubs.push(spec);
        return { unsubscribe() {} };
      }
    },
    storage: createStorage(),
    nowFn: clock.nowMs
  });
  t.after(() => wAdapter.dispose());

  assert.equal(wAdapter.getStatusSummary().status, 'sync');
  wAdapter.fetchWeatherOneShot('f', () => {});
  wSubs[0].onData({
    pluginUuid: '00000000-0000-0000-0001-000000000002',
    instances: [{ properties: { temperature: { numericValue: { value: 70, unit: 'F' } } } }]
  });
  assert.deepEqual(wAdapter.getStatusSummary(), {
    status: 'ok',
    pluginUuid: '00000000-0000-0000-0001-000000000002'
  });

  wAdapter.fetchWeatherOneShot('f', () => {});
  wSubs[1].onError({ code: 'TIMEOUT' });
  assert.equal(wAdapter.getStatusSummary().status, 'net_err');

  wAdapter.fetchWeatherOneShot('f', () => {});
  wSubs[2].onError({ code: 'PERMISSION_DENIED' });
  assert.equal(wAdapter.getStatusSummary().status, 'permission_denied');

  // Cached cooldown preserves permission_denied
  wAdapter.fetchWeatherOneShot('f', () => {});
  assert.equal(wAdapter.getStatusSummary().status, 'permission_denied');

  const wUnavail = new WeatherPluginAdapter({ pebble: {}, storage: createStorage(), nowFn: clock.nowMs });
  wUnavail.fetchWeatherOneShot('f', () => {});
  assert.equal(wUnavail.getStatusSummary().status, 'plugin_unavailable');

  // GlucosePluginAdapter.getStatusSummary() tracks granular reasons and pluginUuid
  const gSubs = [];
  const gAdapter = new GlucosePluginAdapter({
    pebble: {
      subscribeToSource(spec) {
        gSubs.push(spec);
        return { unsubscribe() {} };
      }
    },
    nowFn: clock.nowMs
  });
  t.after(() => gAdapter.dispose());

  gAdapter.attachSilent(0);
  gSubs[0].onError({ code: 'PERMISSION_DENIED' });
  assert.equal(gAdapter.getStatusSummary().statusReason, 'permission_denied');
  gAdapter.attachSilent(0);
  gSubs[1].onError({ code: 'PLUGIN_UNAVAILABLE' });
  assert.equal(gAdapter.getStatusSummary().statusReason, 'plugin_unavailable');
  gAdapter.attachSilent(0);
  gSubs[2].onData({ pluginUuid: DEXCOM_PLUGIN_UUID, instances: [] });
  assert.equal(gAdapter.getStatusSummary().statusReason, 'setup');
  assert.equal(gAdapter.getStatusSummary().pluginUuid, DEXCOM_PLUGIN_UUID);
  gSubs[2].onData({ pluginUuid: DEXCOM_PLUGIN_UUID, instances: [{ properties: { status: { shortText: { text: 'auth' } } } }] });
  assert.equal(gAdapter.getStatusSummary().statusReason, 'auth_err');
  gSubs[2].onData({ pluginUuid: DEXCOM_PLUGIN_UUID, instances: [{ properties: { status: { shortText: { text: 'nodata' } } } }] });
  assert.equal(gAdapter.getStatusSummary().statusReason, 'none');
  gSubs[2].onData({ pluginUuid: DEXCOM_PLUGIN_UUID, instances: [{ properties: { status: { shortText: { text: 'net' } } } }] });
  assert.equal(gAdapter.getStatusSummary().statusReason, 'net_err');
  gSubs[2].onData({
    pluginUuid: DEXCOM_PLUGIN_UUID,
    instances: [{
      properties: {
        status: { shortText: { text: 'ok' } },
        value: { numericValue: { value: 112, unit: 'mg/dl' } },
        time: { timestamp: { value: NOW_SEC - 10 } }
      }
    }]
  });
  assert.equal(gAdapter.getStatusSummary().statusReason, 'ok');

  // index.js getState falls back to persisted LAST_DEXCOM_STATUS_REASON / LAST_WEATHER_STATUS before READY_DEFER_MS
  const h = createHarness(
    {
      LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.SETUP),
      LAST_DEXCOM_STATUS_REASON: 'permission_denied',
      LAST_WEATHER_STATUS: 'permission_denied'
    },
    {
      enumeratePlugins: () => plugins,
      onSubscribe: (rec) => {
        if (rec.category === 'preferences') {
          rec.onData({ instances: [{ properties: { temperature: { shortText: { text: 'F' } } } }] });
        } else if (rec.category === 'weather') {
          rec.onError({ code: 'PERMISSION_DENIED' });
        }
      }
    }
  );
  t.after(h.cleanup);
  const state = await h.sendConfigMessage({ type: 'getState' });
  assert.equal(state.ok, true);
  assert.equal(state.dataSources.glucoseStatus, 'permission_denied');
  assert.equal(state.dataSources.weatherStatus, 'permission_denied');
  assert.equal(state.dataSources.glucoseProviderName, 'Pebble Dexcom Plugin');
  assert.equal(state.dataSources.weatherProviderName, 'Weather');
  assert.equal(JSON.stringify(state).includes('cccc1111-2222'), false);
  assert.equal(JSON.stringify(state).includes('aaaa1111-2222'), false);
});

test('Regression (Items 3, 4, 6, 7, 10): fail cooldown bypass, getState coalesced/late recovery, weather recovery, offline sync, queue coalescing', async (t) => {
  const plugins = [
    { name: DEXCOM_PLUGIN_NAME, uuid: DEXCOM_PLUGIN_UUID, sources: [{ category: 'health', items: ['glucose'] }] },
    { name: 'Weather', uuid: '00000000-0000-0000-0001-000000000002', sources: [{ category: 'weather', items: ['location'] }] }
  ];

  // Item 3: SETUP/AUTH_ERR clear LAST_DEXCOM_FAIL_MS and runReadyFetch does not skip attachSilent
  {
    const h = createHarness(
      {
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.AUTH_ERR),
        LAST_DEXCOM_FAIL_MS: String(NOW_MS - 10000),
        LAST_WEATHER_FETCH_MS: String(NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      },
      { enumeratePlugins: () => plugins }
    );
    try {
      h.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.subs.find((s) => s.category === 'health');
      assert.ok(gSub, 'runReadyFetch must attachSilent on AUTH_ERR even if LAST_DEXCOM_FAIL_MS is recent');
      gSub.onData({ pluginUuid: DEXCOM_PLUGIN_UUID, instances: [] });
      assert.equal(h.storage.getItem('LAST_DEXCOM_FAIL_MS'), null, 'SETUP must clear LAST_DEXCOM_FAIL_MS');
    } finally {
      h.cleanup();
    }
  }

  // Item 4: cold-start NO_PLUGIN recovery coalesces concurrent getState calls, populates weatherProviderName, returns 'sync' at >3s, and pushes late update
  {
    const configPushes = [];
    const h = createHarness(
      {
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NO_PLUGIN),
        LAST_DEXCOM_STATUS_REASON: 'plugin_unavailable',
        LAST_WEATHER_FETCH_MS: String(NOW_MS)
      },
      { enumeratePlugins: () => plugins }
    );
    h.pebble.sendConfigMessage = (payload) => configPushes.push(payload);
    try {
      h.emit('ready', {});
      const p1 = h.sendConfigMessage({ type: 'getState' });
      const p2 = h.sendConfigMessage({ type: 'getState' });

      const gSubs = h.subs.filter((s) => s.category === 'health');
      assert.equal(gSubs.length, 1, 'concurrent getState calls must coalesce onto one recovery snapshot');

      // Advance past READY_DEFER_MS + 3000ms recovery timeout without plugin response
      h.clock.advanceBy(3000);
      const [s1, s2] = await Promise.all([p1, p2]);
      assert.equal(s1.dataSources.glucoseStatus, 'sync', '>3s recovery must report sync instead of stale plugin_unavailable');
      assert.equal(s2.dataSources.glucoseStatus, 'sync');
      assert.equal(s1.dataSources.weatherProviderName, 'Weather');
      assert.equal(s2.dataSources.weatherProviderName, 'Weather');

      // Late snapshot arrives -> pushes dataSourcesUpdated via Pebble.sendConfigMessage
      gSubs[0].onData({ pluginUuid: DEXCOM_PLUGIN_UUID, instances: [] });
      assert.equal(configPushes.length, 1);
      assert.equal(configPushes[0].type, 'dataSourcesUpdated');
      assert.equal(configPushes[0].dataSources.glucoseStatus, 'setup');
    } finally {
      h.cleanup();
    }
  }

  // Item 6: getState recovers latched weather permission_denied and REQUEST_DATA=1 piggybacks after cooldown expires
  {
    const h = createHarness(
      {
        WEATHER_UNIT: 'f',
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_DEXCOM_TS: String(NOW_SEC - 20),
        LAST_WEATHER_STATUS: 'permission_denied',
        WEATHER_PERMISSION_DENIED_UNTIL_MS: String(NOW_MS + 600000)
      },
      { enumeratePlugins: () => plugins }
    );
    try {
      const statePromise = h.sendConfigMessage({ type: 'getState' });
      const wSub = h.subs.find((s) => s.category === 'weather');
      assert.ok(wSub, 'getState must clear cooldown and probe weather when permission_denied');
      wSub.onData({
        pluginUuid: '00000000-0000-0000-0001-000000000002',
        instances: [{ properties: { temperature: { numericValue: { value: 73, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      const state = await statePromise;
      assert.equal(state.dataSources.weatherStatus, 'ok');
      assert.equal(h.sentMessages[h.sentMessages.length - 1].WEATHER_STATUS, WEATHER_STATUS.OK);
      assert.equal(h.sentMessages[h.sentMessages.length - 1].WEATHER_TEMP, 73);
    } finally {
      h.cleanup();
    }

    // REQUEST_DATA=1 piggybacks weather after cooldown expires when LAST_WEATHER_STATUS was permission_denied
    const hPiggy = createHarness(
      {
        WEATHER_UNIT: 'f',
        LAST_DEXCOM_TS: String(NOW_SEC - 300),
        LAST_WEATHER_STATUS: 'permission_denied',
        WEATHER_PERMISSION_DENIED_UNTIL_MS: String(NOW_MS - 1000),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      },
      { enumeratePlugins: () => plugins }
    );
    try {
      hPiggy.emit('appmessage', { payload: { REQUEST_DATA: 1, DEXCOM_TIMESTAMP: NOW_SEC - 300 } });
      const gSub = hPiggy.subs.find((s) => s.category === 'health');
      const wSub = hPiggy.subs.find((s) => s.category === 'weather');
      assert.ok(gSub && wSub, 'REQUEST_DATA=1 must piggyback due weather after permission_denied cooldown expires');
      gSub.onData({
        pluginUuid: DEXCOM_PLUGIN_UUID,
        instances: [{ properties: { status: { shortText: { text: 'ok' } }, value: { numericValue: { value: 115, unit: 'mg/dl' } }, trend: { shortText: { text: 'Flat' } }, time: { timestamp: { value: NOW_SEC - 10 } } } }]
      });
      wSub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 69, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      assert.equal(hPiggy.sentMessages.length, 1);
      assert.equal(hPiggy.sentMessages[0].DEXCOM_VALUE, 115);
      assert.equal(hPiggy.sentMessages[0].WEATHER_STATUS, WEATHER_STATUS.OK);
      assert.equal(hPiggy.sentMessages[0].WEATHER_TEMP, 69);
    } finally {
      hPiggy.cleanup();
    }
  }

  // Item 7: offline plot window widening syncs settings + full 6h history on reconnect REQUEST_DATA=1
  {
    let failSend = false;
    const h = createHarness(
      {
        WEATHER_UNIT: 'f',
        LAST_WEATHER_FETCH_MS: String(NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      },
      {
        enumeratePlugins: () => plugins,
        sendAppMessage(dict, ack, nack) {
          if (failSend) {
            if (typeof nack === 'function') nack({ error: 'disconnected' });
          } else if (typeof ack === 'function') {
            ack({});
          }
        }
      }
    );
    try {
      const t1 = NOW_SEC - 20;
      const makeEnv = (ts) => ({
        pluginUuid: DEXCOM_PLUGIN_UUID,
        instances: [{
          properties: {
            status: { shortText: { text: 'ok' } },
            value: { numericValue: { value: 130, unit: 'mg/dl' } },
            trend: { shortText: { text: 'Flat' } },
            time: { timestamp: { value: ts } },
            history: {
              series: {
                start: ts - 71 * 300,
                stepSec: 300,
                numericValue: { unit: 'mg/dl', values: Array.from({ length: 72 }, (_, i) => 100 + (i % 15)) }
              }
            }
          }
        }]
      });

      // Seed glucose while connected
      h.emit('appmessage', { payload: { REQUEST_DATA: 1, DEXCOM_TIMESTAMP: 0 } });
      h.subs.find((s) => s.category === 'health').onData(makeEnv(t1));

      // Watch disconnects; user widens plot window 2h -> 6h
      failSend = true;
      const updPromise = h.sendConfigMessage({ type: 'updateSettings', settings: { CGM_PLOT_WINDOW_HR: 6 } });
      h.clock.advanceBy(100);
      const updRes = await updPromise;
      assert.equal(updRes.synced, false);

      // Watch reconnects and sends REQUEST_DATA=1 with its old timestamp (no pending readyTimer)
      failSend = false;
      const beforeReconnect = h.sentMessages.length;
      h.emit('appmessage', { payload: { REQUEST_DATA: 1, DEXCOM_TIMESTAMP: t1 } });
      const reSub = h.subs.filter((s) => s.category === 'health').pop();
      reSub.onData(makeEnv(t1));
      assert.equal(h.sentMessages.length, beforeReconnect + 1);
      const syncMsg = h.sentMessages[h.sentMessages.length - 1];
      assert.equal(syncMsg.CGM_PLOT_WINDOW_MIN, 360);
      assert.equal(syncMsg.DEXCOM_HISTORY.length, 144, 'reconnect must sync full 6h window history');

      // Also verify REQUEST_DATA=2 (weather only) after offline window change injects cached window history
      failSend = true;
      const updPromise2 = h.sendConfigMessage({ type: 'updateSettings', settings: { CGM_PLOT_WINDOW_HR: 3 } });
      h.clock.advanceBy(100);
      const updRes2 = await updPromise2;
      assert.equal(updRes2.synced, false);

      failSend = false;
      const beforeWxReconnect = h.sentMessages.length;
      h.emit('appmessage', { payload: { REQUEST_DATA: 2, DEXCOM_TIMESTAMP: t1 } });
      const wxSub = h.subs.filter((s) => s.category === 'weather').pop();
      wxSub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 71, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      assert.equal(h.sentMessages.length, beforeWxReconnect + 1);
      const wxSyncMsg = h.sentMessages[h.sentMessages.length - 1];
      assert.equal(wxSyncMsg.CGM_PLOT_WINDOW_MIN, 180);
      assert.equal(wxSyncMsg.DEXCOM_HISTORY.length, 72, 'weather-only reconnect must inject cached 3h window history');
      assert.equal(wxSyncMsg.WEATHER_TEMP, 71);
    } finally {
      h.cleanup();
    }
  }

  // Item 10: canCoalesceAppMessage rejects scalar-onto-scalar delta, and queue drops overwritten tail's onSuccess
  {
    const h = createHarness();
    try {
      assert.equal(
        h.exports.canCoalesceAppMessage({ DEXCOM_VALUE: 120, DEXCOM_TIMESTAMP: NOW_SEC - 300 }, { DEXCOM_VALUE: 125, DEXCOM_TIMESTAMP: NOW_SEC }),
        false,
        'must not squash incremental scalar delta onto queued scalar reading'
      );

      const pending = [];
      const q = h.exports.createAppMessageQueue((dict, ack, nack) => {
        pending.push({ dict, ack, nack });
      }, { maxRetries: 0 });

      const calls = [];
      q.enqueue({ WEATHER_TEMP: 70 }, () => calls.push('inFlight'));
      q.enqueue({ DEXCOM_VALUE: 120, DEXCOM_HISTORY: [1, 2, 3, 4], DEXCOM_STATUS: DEXCOM_STATUS.OK }, () => calls.push('staleOk'));
      q.enqueue({ DEXCOM_STATUS: DEXCOM_STATUS.NO_PLUGIN }, () => calls.push('noPlugin'));

      pending[0].ack();
      assert.equal(pending.length, 2);
      assert.equal(pending[1].dict.DEXCOM_STATUS, DEXCOM_STATUS.NO_PLUGIN);
      assert.equal('DEXCOM_VALUE' in pending[1].dict, false);
      pending[1].ack();
      assert.deepEqual(calls, ['inFlight', 'noPlugin'], 'overwritten tail onSuccess must not fire');
    } finally {
      h.cleanup();
    }
  }
});

test('Regression (Post-fix Audit 1): preempted attachSilent/fetchWeather/getState recovery never leaks or stalls', async (t) => {
  const plugins = [
    { name: DEXCOM_PLUGIN_NAME, uuid: DEXCOM_PLUGIN_UUID, sources: [{ category: 'health', items: ['glucose'] }] },
    { name: 'Weather', uuid: '00000000-0000-0000-0001-000000000002', sources: [{ category: 'weather', items: ['location'] }] }
  ];

  // 1a) GlucosePluginAdapter.attachSilent invokes pending pull callback with null
  {
    const clock = createVirtualClock(NOW_MS);
    const guards = createGuards();
    clock.install();
    try {
      const adapter = new GlucosePluginAdapter({
        pebble: { subscribeToSource() { return { unsubscribe() {} }; } },
        nowFn: clock.nowMs
      });
      const pullResults = [];
      adapter.requestSnapshot(0, (p) => pullResults.push(p), true);
      adapter.attachSilent(NOW_SEC - 60);
      assert.deepEqual(pullResults, [null], 'attachSilent must invoke pending pull callback with null');
      adapter.dispose();
    } finally {
      guards.assertZero();
      clock.restore();
      guards.restore();
    }
  }

  // 1b) Preempting in-flight weather during coalesced CGM push flushes CGM immediately (no 3.5s stall)
  {
    const h = createHarness(
      {
        WEATHER_UNIT: 'f',
        LAST_DEXCOM_TS: String(NOW_SEC - 300),
        LAST_WEATHER_FETCH_MS: String(NOW_MS),
        LAST_WEATHER_STATUS: 'permission_denied',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      },
      { enumeratePlugins: () => plugins }
    );
    try {
      h.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.subs.find((s) => s.category === 'health');
      assert.ok(gSub);
      assert.equal(h.sentMessages.length, 0);

      // Make weather due so unsolicited CGM push piggybacks one-shot weather
      h.storage.setItem('LAST_WEATHER_FETCH_MS', '0');

      gSub.onData({
        pluginUuid: DEXCOM_PLUGIN_UUID,
        instances: [{
          properties: {
            status: { shortText: { text: 'ok' } },
            value: { numericValue: { value: 132, unit: 'mg/dl' } },
            trend: { shortText: { text: 'Flat' } },
            time: { timestamp: { value: NOW_SEC - 10 } }
          }
        }]
      });
      // Coalesced CGM+Weather batch is waiting on weather
      assert.equal(h.sentMessages.length, 0);

      // getState preempts in-flight weather via fetchWeather(true, ...)
      const statePromise = h.sendConfigMessage({ type: 'getState' });
      assert.equal(h.sentMessages.length, 1, 'preempted weather must flush coalesced CGM push immediately');
      assert.equal(h.sentMessages[0].DEXCOM_VALUE, 132);

      // Complete getState weather probe
      const wSub2 = h.subs.filter((s) => s.category === 'weather').pop();
      wSub2.onData({
        pluginUuid: '00000000-0000-0000-0001-000000000002',
        instances: [{ properties: { temperature: { numericValue: { value: 70, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      const st = await statePromise;
      assert.equal(st.dataSources.weatherStatus, 'ok');
    } finally {
      h.cleanup();
    }
  }

  // 1c) Preempted getState glucose recovery (by REQUEST_DATA) resolves cleanly from preempting fetchGlucose,
  //     and if gTimer expires while preempted it does not hang and sends late dataSourcesUpdated on completion
  {
    const configPushes = [];
    const h = createHarness(
      {
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NO_PLUGIN),
        LAST_DEXCOM_STATUS_REASON: 'plugin_unavailable',
        LAST_WEATHER_FETCH_MS: String(NOW_MS)
      },
      { enumeratePlugins: () => plugins }
    );
    h.pebble.sendConfigMessage = (payload) => configPushes.push(payload);
    try {
      const p1 = h.sendConfigMessage({ type: 'getState' });

      // REQUEST_DATA=1 preempts getState glucose recovery before plugin replies
      h.emit('appmessage', { payload: { REQUEST_DATA: 1, DEXCOM_TIMESTAMP: 0 } });
      const reqSub = h.subs.filter((s) => s.category === 'health').pop();

      // Preempting fetchGlucose finishes before 3000ms -> getState resolves with 'ok' (never stale 'sync')
      reqSub.onData({
        pluginUuid: DEXCOM_PLUGIN_UUID,
        instances: [{
          properties: {
            status: { shortText: { text: 'ok' } },
            value: { numericValue: { value: 118, unit: 'mg/dl' } },
            trend: { shortText: { text: 'Flat' } },
            time: { timestamp: { value: NOW_SEC - 10 } }
          }
        }]
      });
      const s1 = await p1;
      assert.equal(s1.dataSources.glucoseStatus, 'ok');
      assert.equal(configPushes.length, 0);
    } finally {
      h.cleanup();
    }

    // Timeout while preempted: resolves at 3000ms without hanging, then pushes late dataSourcesUpdated
    const configPushesLate = [];
    const hLate = createHarness(
      {
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NO_PLUGIN),
        LAST_DEXCOM_STATUS_REASON: 'plugin_unavailable',
        LAST_WEATHER_FETCH_MS: String(NOW_MS)
      },
      { enumeratePlugins: () => plugins }
    );
    hLate.pebble.sendConfigMessage = (payload) => configPushesLate.push(payload);
    try {
      const p1 = hLate.sendConfigMessage({ type: 'getState' });
      hLate.emit('appmessage', { payload: { REQUEST_DATA: 1, DEXCOM_TIMESTAMP: 0 } });
      const reqSub = hLate.subs.filter((s) => s.category === 'health').pop();

      hLate.clock.advanceBy(3000);
      const s1 = await p1;
      assert.equal(s1.dataSources.glucoseStatus, 'sync');
      assert.equal(configPushesLate.length, 0);

      reqSub.onData({
        pluginUuid: DEXCOM_PLUGIN_UUID,
        instances: [{ properties: { status: { shortText: { text: 'ok' } }, value: { numericValue: { value: 125, unit: 'mg/dl' } }, trend: { shortText: { text: 'Flat' } }, time: { timestamp: { value: NOW_SEC - 5 } } } }]
      });
      assert.equal(configPushesLate.length, 1);
      assert.equal(configPushesLate[0].type, 'dataSourcesUpdated');
      assert.equal(configPushesLate[0].dataSources.glucoseStatus, 'ok');
    } finally {
      hLate.cleanup();
    }
  }

  // 1d) Preempted getState weather recovery (by updateSettings WEATHER_UNIT) resolves from preempting fetchWeather
  {
    const h = createHarness(
      {
        WEATHER_UNIT: 'f',
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_DEXCOM_TS: String(NOW_SEC - 20),
        LAST_WEATHER_STATUS: 'permission_denied',
        WEATHER_PERMISSION_DENIED_UNTIL_MS: String(NOW_MS + 600000)
      },
      { enumeratePlugins: () => plugins }
    );
    try {
      const statePromise = h.sendConfigMessage({ type: 'getState' });

      // updateSettings preempts weather recovery with fetchWeather(true, ...)
      const updPromise = h.sendConfigMessage({ type: 'updateSettings', settings: { WEATHER_UNIT: 'c' } });
      const wSub2 = h.subs.filter((s) => s.category === 'weather').pop();
      assert.ok(wSub2);

      // Respond on preempting fetchWeather -> both updateSettings and getState resolve with 'ok'
      wSub2.onData({
        pluginUuid: '00000000-0000-0000-0001-000000000002',
        instances: [{ properties: { temperature: { numericValue: { value: 21, unit: 'C' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      const [st, upd] = await Promise.all([statePromise, updPromise]);
      assert.equal(upd.ok, true);
      assert.equal(st.dataSources.weatherStatus, 'ok', 'getState must not resolve early with stale permission_denied');
    } finally {
      h.cleanup();
    }
  }
});

test('Regression (Post-fix Audit 2): combined getState recovery re-reads fresh status after branch timeout instead of clobbering dataSourcesUpdated', async (t) => {
  const plugins = [
    { name: DEXCOM_PLUGIN_NAME, uuid: DEXCOM_PLUGIN_UUID, sources: [{ category: 'health', items: ['glucose'] }] },
    { name: 'Weather', uuid: '00000000-0000-0000-0001-000000000002', sources: [{ category: 'weather', items: ['location'] }] }
  ];

  const configPushes = [];
  const h = createHarness(
    {
      WEATHER_UNIT: 'auto',
      LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.NO_PLUGIN),
      LAST_DEXCOM_STATUS_REASON: 'plugin_unavailable',
      LAST_WEATHER_STATUS: 'permission_denied',
      WEATHER_PERMISSION_DENIED_UNTIL_MS: String(NOW_MS + 600000)
    },
    { enumeratePlugins: () => plugins }
  );
  h.pebble.sendConfigMessage = (payload) => configPushes.push(payload);
  t.after(h.cleanup);

  const statePromise = h.sendConfigMessage({ type: 'getState' });
  const gSub = h.subs.find((s) => s.category === 'health');
  const prefSub = h.subs.find((s) => s.category === 'preferences');
  assert.ok(gSub && prefSub);

  // preferences/units replies at 1000ms, then weather/location starts and stays pending past wTimer (1500ms)
  h.clock.advanceBy(1000);
  prefSub.onData({ instances: [{ properties: { temperature: { shortText: { text: 'F' } } } }] });
  const wSub = h.subs.find((s) => s.category === 'weather');
  assert.ok(wSub);

  // Advance 500ms -> wTimer expires at 1500ms while glucose is still pending
  h.clock.advanceBy(500);

  // Weather completes at 1700ms (pushes dataSourcesUpdated with weatherStatus: 'ok')
  h.clock.advanceBy(200);
  wSub.onData({
    pluginUuid: '00000000-0000-0000-0001-000000000002',
    instances: [{ properties: { temperature: { numericValue: { value: 74, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
  });
  assert.equal(configPushes.length, 1);
  assert.equal(configPushes[0].dataSources.weatherStatus, 'ok');

  // Glucose completes at 2000ms -> getState response must carry fresh weatherStatus: 'ok' (not stale permission_denied)
  h.clock.advanceBy(300);
  gSub.onData({
    pluginUuid: DEXCOM_PLUGIN_UUID,
    instances: [{ properties: { status: { shortText: { text: 'ok' } }, value: { numericValue: { value: 112, unit: 'mg/dl' } }, trend: { shortText: { text: 'Flat' } }, time: { timestamp: { value: NOW_SEC - 10 } } } }]
  });
  const st = await statePromise;
  assert.equal(st.dataSources.glucoseStatus, 'ok');
  assert.equal(st.dataSources.weatherStatus, 'ok');
});

test('Regression (Post-fix Audit 3): offline plot-window widening backfills DEXCOM_HISTORY on ready, fail-cooldown, REQUEST_DATA, and unsolicited push', async (t) => {
  const plugins = [
    { name: DEXCOM_PLUGIN_NAME, uuid: DEXCOM_PLUGIN_UUID, sources: [{ category: 'health', items: ['glucose'] }] },
    { name: 'Weather', uuid: '00000000-0000-0000-0001-000000000002', sources: [{ category: 'weather', items: ['location'] }] }
  ];
  const t1 = NOW_SEC - 20;
  const makeFullEnv = (ts) => ({
    pluginUuid: DEXCOM_PLUGIN_UUID,
    instances: [{
      properties: {
        status: { shortText: { text: 'ok' } },
        value: { numericValue: { value: 128, unit: 'mg/dl' } },
        trend: { shortText: { text: 'Flat' } },
        time: { timestamp: { value: ts } },
        history: {
          series: {
            start: ts - 71 * 300,
            stepSec: 300,
            numericValue: { unit: 'mg/dl', values: Array.from({ length: 72 }, (_, i) => 100 + (i % 15)) }
          }
        }
      }
    }]
  });

  // 3a) Cold-start ready reconnect (uncached, !inDexcomFailCooldown) fetches full 6h history + settings
  {
    const h = createHarness(
      {
        LAST_DEXCOM_TS: String(t1),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: String(NOW_MS),
        CGM_PLOT_WINDOW_MIN: '360',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      },
      { enumeratePlugins: () => plugins }
    );
    try {
      h.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.subs.find((s) => s.category === 'health');
      assert.ok(gSub, 'cold ready with unsynced window must run full glucose fetch');
      assert.equal(h.sentMessages.length, 0, 'must not send bare settings without DEXCOM_HISTORY');
      gSub.onData(makeFullEnv(t1));
      assert.equal(h.sentMessages.length, 1);
      assert.equal(h.sentMessages[0].CGM_PLOT_WINDOW_MIN, 360);
      assert.equal(h.sentMessages[0].DEXCOM_HISTORY.length, 144);
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '60,80,180,240|360|0,20,7|0|0|0');
    } finally {
      h.cleanup();
    }
  }

  // 3b) Fail-cooldown ready reconnect (uncached) does NOT advance synced window in SETTINGS_SYNC_KEY,
  //     and subsequent REQUEST_DATA=2 (weather only, uncached) promotes to full Dexcom + Weather fetch
  {
    const h = createHarness(
      {
        WEATHER_UNIT: 'f',
        LAST_DEXCOM_TS: String(t1),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_DEXCOM_FAIL_MS: String(NOW_MS - 10000),
        LAST_WEATHER_FETCH_MS: String(NOW_MS),
        CGM_PLOT_WINDOW_MIN: '360',
        THEME_MODE: '1',
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      },
      { enumeratePlugins: () => plugins }
    );
    try {
      h.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      assert.equal(h.subs.filter((s) => s.category === 'health').length, 0, 'must respect fail cooldown');
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2').split('|')[1], '120', 'must not advance synced window while uncached in fail cooldown');

      // Watch sends REQUEST_DATA=2 (weather only) -> promoted to Dexcom full resync + weather
      h.emit('appmessage', { payload: { REQUEST_DATA: 2, DEXCOM_TIMESTAMP: t1 } });
      const gSub = h.subs.find((s) => s.category === 'health');
      const wSub = h.subs.find((s) => s.category === 'weather');
      assert.ok(gSub && wSub, 'REQUEST_DATA=2 with unsynced window and no cache must also fetch full Dexcom history');
      gSub.onData(makeFullEnv(t1));
      wSub.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 68, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      const msg = h.sentMessages[h.sentMessages.length - 1];
      assert.equal(msg.CGM_PLOT_WINDOW_MIN, 360);
      assert.equal(msg.DEXCOM_HISTORY.length, 144);
      assert.equal(msg.WEATHER_TEMP, 68);
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '60,80,180,240|360|1,20,7|0|0|0');
    } finally {
      h.cleanup();
    }
  }

  // 3c) Unsolicited push when windowUnsynced: holds settingsSync if uncached scalar, merges full history if cached
  {
    const h = createHarness(
      {
        LAST_DEXCOM_TS: String(t1 - 300),
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_WEATHER_FETCH_MS: String(NOW_MS),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      },
      { enumeratePlugins: () => plugins }
    );
    try {
      // Seed normal ready subscription at t1 - 300
      h.emit('ready', {});
      h.clock.advanceBy(h.exports.READY_DEFER_MS);
      const gSub = h.subs.find((s) => s.category === 'health');

      // Simulate offline window widening (storage updated, watch not synced, no cache yet)
      h.storage.setItem('CGM_PLOT_WINDOW_MIN', '360');

      // Core-only 1-bin scalar arrives at t1 (no history -> uncached) -> must hold settingsSync
      gSub.onData({
        pluginUuid: DEXCOM_PLUGIN_UUID,
        instances: [{
          properties: {
            status: { shortText: { text: 'ok' } },
            value: { numericValue: { value: 120, unit: 'mg/dl' } },
            trend: { shortText: { text: 'Flat' } },
            time: { timestamp: { value: t1 } }
          }
        }]
      });
      assert.equal(h.sentMessages.length, 1);
      assert.equal(h.sentMessages[0].DEXCOM_VALUE, 120);
      assert.equal('CGM_PLOT_WINDOW_MIN' in h.sentMessages[0], false, 'uncached scalar push must hold unsynced window settings');
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '60,80,180,240|120|0,20,7|0|0|0');

      // Next unsolicited push arrives at t1 + 300 with history -> adapter builds 1-bin scalar,
      // onUnsolicitedPayload merges buildPayloadForWindow(360) -> full 144B DEXCOM_HISTORY + settings
      h.clock.advanceBy(300 * 1000);
      gSub.onData(makeFullEnv(t1 + 300));
      assert.equal(h.sentMessages.length, 2);
      assert.equal(h.sentMessages[1].CGM_PLOT_WINDOW_MIN, 360);
      assert.equal(h.sentMessages[1].DEXCOM_HISTORY.length, 144);
      assert.equal(h.storage.getItem('LAST_SYNCED_SETTINGS_V2'), '60,80,180,240|360|0,20,7|0|0|0');
    } finally {
      h.cleanup();
    }
  }
});

test('Regression (Post-fix Audit 4): weather permission_denied -> net_err unblocks watch and tracks LAST_WATCH_WEATHER_STATUS on commit', async (t) => {
  const plugins = [
    { name: DEXCOM_PLUGIN_NAME, uuid: DEXCOM_PLUGIN_UUID, sources: [{ category: 'health', items: ['glucose'] }] },
    { name: 'Weather', uuid: '00000000-0000-0000-0001-000000000002', sources: [{ category: 'weather', items: ['location'] }] }
  ];

  // 4a) Connected watch: permission_denied -> net_err enqueues NET_ERR to watch and updates LAST_WATCH_WEATHER_STATUS
  {
    const h = createHarness(
      {
        WEATHER_UNIT: 'f',
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_DEXCOM_TS: String(NOW_SEC - 20),
        LAST_WEATHER_STATUS: 'permission_denied',
        LAST_WATCH_WEATHER_STATUS: String(WEATHER_STATUS.DISABLED),
        WEATHER_PERMISSION_DENIED_UNTIL_MS: String(NOW_MS + 600000)
      },
      { enumeratePlugins: () => plugins }
    );
    try {
      const p = h.sendConfigMessage({ type: 'getState' });
      const wSub = h.subs.find((s) => s.category === 'weather');
      assert.ok(wSub);
      wSub.onError({ code: 'TIMEOUT' });
      const st = await p;
      assert.equal(st.dataSources.weatherStatus, 'net_err');
      assert.equal(h.sentMessages.length, 1, 'permission_denied -> net_err must enqueue NET_ERR to move watch off OFF');
      assert.equal(h.sentMessages[0].WEATHER_STATUS, WEATHER_STATUS.NET_ERR);
      assert.equal(h.storage.getItem('LAST_WATCH_WEATHER_STATUS'), String(WEATHER_STATUS.NET_ERR));
    } finally {
      h.cleanup();
    }
  }

  // 4b) Still permission_denied -> 0 BLE packets
  {
    const h = createHarness(
      {
        WEATHER_UNIT: 'f',
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_DEXCOM_TS: String(NOW_SEC - 20),
        LAST_WEATHER_STATUS: 'permission_denied',
        LAST_WATCH_WEATHER_STATUS: String(WEATHER_STATUS.DISABLED),
        WEATHER_PERMISSION_DENIED_UNTIL_MS: String(NOW_MS + 600000)
      },
      { enumeratePlugins: () => plugins }
    );
    try {
      const p = h.sendConfigMessage({ type: 'getState' });
      const wSub = h.subs.find((s) => s.category === 'weather');
      wSub.onError({ code: 'PERMISSION_DENIED' });
      const st = await p;
      assert.equal(st.dataSources.weatherStatus, 'permission_denied');
      assert.equal(h.sentMessages.length, 0, 'still permission_denied must send 0 BLE packets');
    } finally {
      h.cleanup();
    }
  }

  // 4c) Watch offline (NACK) during getState net_err preserves LAST_WATCH_WEATHER_STATUS=DISABLED
  //     so later REQUEST_DATA=1 piggybacks weather once watch reconnects and backoff expires
  {
    let failSend = true;
    const h = createHarness(
      {
        WEATHER_UNIT: 'f',
        LAST_DEXCOM_STATUS: String(DEXCOM_STATUS.OK),
        LAST_DEXCOM_TS: String(NOW_SEC - 200),
        LAST_WEATHER_STATUS: 'permission_denied',
        LAST_WATCH_WEATHER_STATUS: String(WEATHER_STATUS.DISABLED),
        WEATHER_PERMISSION_DENIED_UNTIL_MS: String(NOW_MS + 600000),
        LAST_SYNCED_SETTINGS_V2: '60,80,180,240|120|0,20,7|0|0|0'
      },
      {
        enumeratePlugins: () => plugins,
        sendAppMessage(dict, ack, nack) {
          if (failSend) {
            if (typeof nack === 'function') nack({ error: 'disconnected' });
          } else if (typeof ack === 'function') {
            ack({});
          }
        }
      }
    );
    try {
      const p = h.sendConfigMessage({ type: 'getState' });
      const wSub = h.subs.find((s) => s.category === 'weather');
      wSub.onError({ code: 'TIMEOUT' });
      h.clock.advanceBy(100);
      await p;
      assert.equal(h.storage.getItem('LAST_WEATHER_STATUS'), 'net_err');
      assert.equal(h.storage.getItem('LAST_WATCH_WEATHER_STATUS'), String(WEATHER_STATUS.DISABLED));

      // Backoff expires and watch reconnects with REQUEST_DATA=1
      failSend = false;
      h.clock.advanceBy(121000);
      const beforeMsgs = h.sentMessages.length;
      h.emit('appmessage', { payload: { REQUEST_DATA: 1, DEXCOM_TIMESTAMP: NOW_SEC - 200 } });
      const gSub = h.subs.filter((s) => s.category === 'health').pop();
      const wSub2 = h.subs.filter((s) => s.category === 'weather').pop();
      assert.ok(gSub && wSub2, 'REQUEST_DATA=1 must piggyback weather when LAST_WATCH_WEATHER_STATUS is DISABLED');
      gSub.onData({
        pluginUuid: DEXCOM_PLUGIN_UUID,
        instances: [{ properties: { status: { shortText: { text: 'ok' } }, value: { numericValue: { value: 114, unit: 'mg/dl' } }, trend: { shortText: { text: 'Flat' } }, time: { timestamp: { value: NOW_SEC + 100 } } } }]
      });
      wSub2.onData({
        instances: [{ properties: { temperature: { numericValue: { value: 72, unit: 'F' } }, condition: { shortText: { text: 'Clear' } } } }]
      });
      assert.equal(h.sentMessages.length, beforeMsgs + 1);
      assert.equal(h.sentMessages[h.sentMessages.length - 1].WEATHER_STATUS, WEATHER_STATUS.OK);
      assert.equal(h.storage.getItem('LAST_WATCH_WEATHER_STATUS'), String(WEATHER_STATUS.OK));
    } finally {
      h.cleanup();
    }
  }
});

test('Regression (Option A): bounded local enumeratePlugins watch auto-recovers live reinstall and stops after 3m', (t) => {
  const clock = createVirtualClock(NOW_MS);
  clock.install();
  t.after(() => clock.restore());

  const targetPlugin = {
    name: DEXCOM_PLUGIN_NAME,
    uuid: DEXCOM_PLUGIN_UUID,
    sources: [{ category: 'health', items: ['glucose'] }]
  };
  let installed = true;
  let enumCalls = 0;
  const subs = [];
  const pushed = [];

  const pebble = {
    enumeratePlugins() {
      enumCalls += 1;
      return installed ? [targetPlugin] : [];
    },
    subscribeToSource(opts) {
      const sub = { opts, unsubscribed: false, unsubscribe() { this.unsubscribed = true; } };
      subs.push(sub);
      return sub;
    }
  };

  const adapter = new GlucosePluginAdapter({
    pebble,
    nowFn: clock.nowMs,
    getPlotWindowMin: () => 120,
    onUnsolicitedPayload: (p) => pushed.push(p)
  });

  // 1) Active OK -> live plugin removal -> NO_PLUGIN -> reinstall after 1 tick -> auto-recovers full history!
  adapter.attachSilent(0);
  const ts1 = Math.floor(clock.nowMs() / 1000) - 20;
  subs[0].opts.onData({
    pluginUuid: DEXCOM_PLUGIN_UUID,
    instances: [{
      instanceId: 'primary-1',
      properties: {
        status: { shortText: { text: 'ok' } },
        value: { numericValue: { value: 112, unit: 'mg/dL' } },
        trend: { numericValue: { value: 4 }, shortText: { text: 'Flat' } },
        time: { timestamp: { value: ts1 } },
        history: { series: { start: ts1 - 2 * 300, stepSec: 300, numericValue: { values: [108, 110, 112], unit: 'mg/dL' } } }
      }
    }]
  });
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].DEXCOM_STATUS, DEXCOM_STATUS.OK);

  installed = false;
  subs[0].opts.onError({ code: 'UNKNOWN', message: 'removed' });
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1].DEXCOM_STATUS, DEXCOM_STATUS.NO_PLUGIN);
  assert.equal(adapter.isAttached(), false);

  // Tick 1 (15s): still absent -> 0 subscribeToSource, 0 BLE
  const subsBefore = subs.length;
  clock.advanceBy(PLUGIN_REINSTALL_POLL_MS);
  assert.equal(subs.length, subsBefore);
  assert.equal(pushed.length, 2);

  // Reinstall plugin -> tick 2 (15s): auto-subscribes with full history and delivers live OK!
  installed = true;
  clock.advanceBy(PLUGIN_REINSTALL_POLL_MS);
  assert.equal(subs.length, subsBefore + 1);
  assert.ok(subs[subs.length - 1].opts.properties.includes('history'));
  const ts2 = Math.floor(clock.nowMs() / 1000) - 10;
  subs[subs.length - 1].opts.onData({
    pluginUuid: DEXCOM_PLUGIN_UUID,
    instances: [{
      instanceId: 'primary-1',
      properties: {
        status: { shortText: { text: 'ok' } },
        value: { numericValue: { value: 118, unit: 'mg/dL' } },
        trend: { numericValue: { value: 4 }, shortText: { text: 'Flat' } },
        time: { timestamp: { value: ts2 } },
        history: { series: { start: ts2 - 2 * 300, stepSec: 300, numericValue: { values: [110, 114, 118], unit: 'mg/dL' } } }
      }
    }]
  });
  assert.equal(pushed.length, 3);
  assert.equal(pushed[2].DEXCOM_STATUS, DEXCOM_STATUS.OK);
  assert.equal(pushed[2].DEXCOM_VALUE, 118);
  assert.ok(Array.isArray(pushed[2].DEXCOM_HISTORY));
  adapter.dispose();

  // 2) Staying absent stops strictly after PLUGIN_REINSTALL_MAX_ATTEMPTS (12 x 15s = 3m),
  //    and routine attachSilent(0, NO_PLUGIN) checks once without re-arming 12 new timers.
  installed = false;
  enumCalls = 0;
  const adapter2 = new GlucosePluginAdapter({
    pebble,
    nowFn: clock.nowMs,
    getPlotWindowMin: () => 120,
    onUnsolicitedPayload: () => {}
  });
  adapter2.attachSilent(0);
  const initialCalls = enumCalls;
  for (let i = 0; i < PLUGIN_REINSTALL_MAX_ATTEMPTS; i++) {
    clock.advanceBy(PLUGIN_REINSTALL_POLL_MS);
  }
  assert.equal(enumCalls, initialCalls + PLUGIN_REINSTALL_MAX_ATTEMPTS);
  clock.advanceBy(600000);
  assert.equal(enumCalls, initialCalls + PLUGIN_REINSTALL_MAX_ATTEMPTS, 'must stop cleanly after 3m window');

  const beforeRoutine = enumCalls;
  adapter2.attachSilent(0, DEXCOM_STATUS.NO_PLUGIN);
  assert.equal(enumCalls, beforeRoutine + 1);
  clock.advanceBy(600000);
  assert.equal(enumCalls, beforeRoutine + 1, 'repeated NO_PLUGIN attachSilent must not re-arm 3m watch');
  adapter2.dispose();

  // 3) dispose() cancels an active watch timer
  enumCalls = 0;
  const adapter3 = new GlucosePluginAdapter({
    pebble,
    nowFn: clock.nowMs,
    getPlotWindowMin: () => 120,
    onUnsolicitedPayload: () => {}
  });
  adapter3.attachSilent(0);
  const cBeforeDispose = enumCalls;
  adapter3.dispose();
  clock.advanceBy(600000);
  assert.equal(enumCalls, cBeforeDispose);
});
