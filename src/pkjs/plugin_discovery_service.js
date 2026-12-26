'use strict';

// Generic Pebble Plugin Discovery Service.
// Wraps Pebble.enumeratePlugins() (sync array, Promise, or unavailable/throwing)
// and returns sanitized provider lists with ZERO UUIDs or raw plugin objects.

var glucoseMod = require('./glucose_plugin_adapter');
var DEXCOM_PLUGIN_UUID = glucoseMod.DEXCOM_PLUGIN_UUID;
var DEXCOM_PLUGIN_NAME = glucoseMod.DEXCOM_PLUGIN_NAME;

function normalizeUuid(raw) {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.replace(/^\s+|\s+$/g, '').toLowerCase();
}

function sanitizeDisplayName(raw) {
  var cleaned = raw.replace(/[\x00-\x1F\x7F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
  cleaned = cleaned.replace(/^\s+|\s+$/g, '');
  if (cleaned.length > 64) {
    cleaned = cleaned.slice(0, 64);
  }
  return cleaned;
}

function extractDisplayName(plugin, fallbackName) {
  if (!plugin || typeof plugin !== 'object') {
    return fallbackName;
  }
  var candidates = [plugin.name, plugin.displayName, plugin.shortName, plugin.title];
  for (var i = 0; i < candidates.length; i++) {
    if (typeof candidates[i] === 'string') {
      var trimmed = sanitizeDisplayName(candidates[i]);
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return fallbackName;
}

function sourceMatches(source, targetCategory, targetItem) {
  if (typeof source === 'string') {
    var s = source.replace(/^\s+|\s+$/g, '').toLowerCase();
    return s === (targetCategory + '/' + targetItem) ||
      (targetCategory === 'weather' && s === 'weather');
  }
  if (!source || typeof source !== 'object') {
    return false;
  }
  var cat = (typeof source.category === 'string')
    ? source.category.replace(/^\s+|\s+$/g, '').toLowerCase()
    : '';
  if (cat !== targetCategory) {
    return false;
  }
  if (Array.isArray(source.items)) {
    for (var i = 0; i < source.items.length; i++) {
      if (typeof source.items[i] === 'string' &&
          source.items[i].replace(/^\s+|\s+$/g, '').toLowerCase() === targetItem) {
        return true;
      }
    }
    return false;
  }
  if (typeof source.item === 'string') {
    return source.item.replace(/^\s+|\s+$/g, '').toLowerCase() === targetItem;
  }
  // Allow weather source descriptors that specify only category: 'weather'
  return targetCategory === 'weather';
}

function classifyPlugins(plugins) {
  if (!Array.isArray(plugins)) {
    return {
      pluginsSupported: false,
      dexcomPluginInstalled: false,
      dexcomPluginName: DEXCOM_PLUGIN_NAME,
      glucoseProviders: [],
      weatherProviders: []
    };
  }
  var glucoseProviders = [];
  var weatherProviders = [];
  var dexcomPluginInstalled = false;
  var dexcomPluginName = DEXCOM_PLUGIN_NAME;

  for (var i = 0; i < plugins.length; i++) {
    var plugin = plugins[i];
    if (!plugin || typeof plugin !== 'object') {
      continue;
    }
    var sources = Array.isArray(plugin.sources) ? plugin.sources : [];
    var hasGlucose = false;
    var hasWeather = false;

    for (var j = 0; j < sources.length; j++) {
      if (!hasGlucose && sourceMatches(sources[j], 'health', 'glucose')) {
        hasGlucose = true;
      }
      if (!hasWeather && sourceMatches(sources[j], 'weather', 'location')) {
        hasWeather = true;
      }
    }

    if (hasGlucose && normalizeUuid(plugin.uuid) === DEXCOM_PLUGIN_UUID) {
      dexcomPluginInstalled = true;
      dexcomPluginName = extractDisplayName(plugin, DEXCOM_PLUGIN_NAME);
      glucoseProviders.push({
        name: dexcomPluginName,
        category: 'health/glucose'
      });
    }
    if (hasWeather) {
      weatherProviders.push({
        name: extractDisplayName(plugin, 'Weather Plugin'),
        category: 'weather/location'
      });
    }
  }

  return {
    pluginsSupported: true,
    dexcomPluginInstalled: dexcomPluginInstalled,
    dexcomPluginName: dexcomPluginName,
    glucoseProviders: glucoseProviders,
    weatherProviders: weatherProviders
  };
}

function pluginProvidesSource(plugin, targetCategory, targetItem) {
  if (!plugin || typeof plugin !== 'object' || !Array.isArray(plugin.sources)) {
    return false;
  }
  for (var i = 0; i < plugin.sources.length; i++) {
    if (sourceMatches(plugin.sources[i], targetCategory, targetItem)) {
      return true;
    }
  }
  return false;
}

function resolveProviderNameByUuid(plugins, targetUuid, targetCategory, targetItem) {
  if (!Array.isArray(plugins) || typeof targetUuid !== 'string') {
    return '';
  }
  var wanted = targetUuid.replace(/^\s+|\s+$/g, '').toLowerCase();
  if (!wanted) {
    return '';
  }
  for (var i = 0; i < plugins.length; i++) {
    var plugin = plugins[i];
    if (!plugin || typeof plugin !== 'object') {
      continue;
    }
    var uuid = (typeof plugin.uuid === 'string')
      ? plugin.uuid.replace(/^\s+|\s+$/g, '').toLowerCase()
      : '';
    if (uuid === wanted) {
      if (targetCategory && targetItem && !pluginProvidesSource(plugin, targetCategory, targetItem)) {
        continue;
      }
      return extractDisplayName(plugin, '');
    }
  }
  return '';
}

function pickActiveProviderName(plugins, providers, targetUuid, preferredName, preferBuiltInName) {
  if (targetUuid) {
    var byUuid = resolveProviderNameByUuid(plugins, targetUuid, 'weather', 'location');
    if (byUuid) {
      return byUuid;
    }
  }
  if (Array.isArray(providers) && providers.length === 1) {
    return providers[0].name;
  }
  if (typeof preferredName === 'string' && Array.isArray(providers) && providers.length > 1) {
    var wantedPreferred = preferredName.replace(/^\s+|\s+$/g, '').toLowerCase();
    if (wantedPreferred) {
      for (var p = 0; p < providers.length; p++) {
        if (providers[p] && typeof providers[p].name === 'string' &&
            providers[p].name.replace(/^\s+|\s+$/g, '').toLowerCase() === wantedPreferred) {
          return providers[p].name;
        }
      }
    }
  }
  if (preferBuiltInName && Array.isArray(providers) && providers.length > 1) {
    var wantedName = preferBuiltInName.toLowerCase();
    for (var i = 0; i < providers.length; i++) {
      if (providers[i] && typeof providers[i].name === 'string' &&
          providers[i].name.replace(/^\s+|\s+$/g, '').toLowerCase() === wantedName) {
        return providers[i].name;
      }
    }
  }
  return '';
}

function unsupportedResult() {
  return {
    pluginsSupported: false,
    dexcomPluginInstalled: false,
    dexcomPluginName: DEXCOM_PLUGIN_NAME,
    glucoseProviders: [],
    weatherProviders: [],
    activeGlucoseProvider: '',
    activeWeatherProvider: ''
  };
}

function PluginDiscoveryService(options) {
  var opts = options || {};
  this._pebble = opts.pebble || (typeof Pebble !== 'undefined' ? Pebble : null);
}

PluginDiscoveryService.prototype.discover = function (onDone, activeUuidsOptional) {
  var activeUuids = (activeUuidsOptional && typeof activeUuidsOptional === 'object')
    ? activeUuidsOptional
    : {};
  var settle = function (res) {
    if (typeof onDone === 'function') {
      onDone(res);
    }
    return res;
  };

  function buildResult(list) {
    var classified = classifyPlugins(list);
    return {
      pluginsSupported: classified.pluginsSupported,
      dexcomPluginInstalled: classified.dexcomPluginInstalled,
      dexcomPluginName: classified.dexcomPluginName,
      glucoseProviders: classified.glucoseProviders,
      weatherProviders: classified.weatherProviders,
      activeGlucoseProvider: classified.dexcomPluginInstalled ? classified.dexcomPluginName : '',
      activeWeatherProvider: pickActiveProviderName(
        list,
        classified.weatherProviders,
        activeUuids.weatherUuid,
        activeUuids.weatherProviderName,
        'Weather'
      )
    };
  }

  if (!this._pebble || typeof this._pebble.enumeratePlugins !== 'function') {
    return settle(unsupportedResult());
  }

  var raw;
  try {
    raw = this._pebble.enumeratePlugins();
  } catch (err) {
    return settle(unsupportedResult());
  }

  if (raw && typeof raw.then === 'function') {
    var promise = raw.then(
      function (list) {
        try {
          return settle(buildResult(list));
        } catch (err) {
          return settle(unsupportedResult());
        }
      },
      function () {
        return settle(unsupportedResult());
      }
    );
    return promise;
  }

  return settle(buildResult(raw));
};

function discoverPlugins(pebbleObj, onDone, activeUuidsOptional) {
  var svc = new PluginDiscoveryService({ pebble: pebbleObj });
  return svc.discover(onDone, activeUuidsOptional);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PluginDiscoveryService: PluginDiscoveryService,
    classifyPlugins: classifyPlugins,
    discoverPlugins: discoverPlugins
  };
}
