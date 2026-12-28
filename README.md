# Dexcom Time

A watchface for **Pebble Round 2 (`gabbro`)** and **Pebble Time 2 (`emery`)** showing time, date, local weather, battery, and a real-time blood glucose graph in mg/dL or mmol/L via Pebble plugins. Designed to be used with **[Pebble Dexcom Plugin](https://github.com/maximal-effort/pebble-dexcom-plugin)**.

| In-range flat (Light) | High rising (Dark) | Low falling (Light) |
| :---: | :---: | :---: |
| ![Mid-range flat - Light](assets/screenshots/mid_flat_light.png) | ![High rising - Dark](assets/screenshots/high_up_dark.png) | ![Low falling - Light](assets/screenshots/low_down_light.png) |

## Features

- **Color-Coded Time Band:** Horizontal stripe behind 12h/24h time reflects glucose level and trend relative to your target range
  - Green: in-range/stabilizing
  - Blue: rising/high
  - Orange: falling fast in-range
  - Red: very fast drop or low
  - Disappears when readings go stale or unavailable.
- **Glucose Watermark & Graph:** Large reading (mg/dL or mmol/L, LOW/HIGH) and trend arrow behind a configurable time window. Configurable glucose unit, target range, and graph range, dynamic min/max Y-axis scaling for easier reading, visual indicators for out-of-bounds glucose readings.
- **Freshness & Status:** Visual indicators and status for stale (>5m) or missing readings (e.g., bluetooth disconnected).
- **Date, Weather & Battery:** Calendar with weekday/date, day/night weather icon with daily low/high in °F or °C, and compact battery gauge with charging indicator.
- **Themes:** Light, Dark, or scheduled Auto dark hours.
- **Privacy:** Uses Pebble plugins for all data sources - the watchface doesn't require its own `Internet` permission or storing of CGM credentials.

## Setup (Users)

Requires a **Pebble Round 2 (`gabbro`)** or **Pebble Time 2 (`emery`)** running the **Pebble app 2.0+** (with plugin support).

1. Install **[Pebble Dexcom Plugin](https://github.com/maximal-effort/pebble-dexcom-plugin)** from the [Pebble app store](https://apps.repebble.com/pebble-dexcom-plugin_397ea2c271564bb8b4f70c01) and sign in through its settings (installing the plugin first is smoothest; installing **Dexcom Time** first shows `NO PLUGIN` / `OPEN SETUP` until the plugin is installed).
2. Install **Dexcom Time** and grant permission to read glucose when prompted.
3. Keep Pebble's built-in **Weather** plugin enabled and allow optional Location access for local weather.
4. Open **Dexcom Time** settings in the Pebble app for customizations.

## Architecture

```mermaid
flowchart LR
  C["Watch (src/c/)\nLayers & Poll Scheduler"] <-->|"BLE AppMessage"| JS["Phone PKJS (src/pkjs/)\nAdapters & config.html"]
  JS <-->|"health/glucose\nweather/location\npreferences/units"| BUS["Pebble Plugin Bus"]
```

- **`src/c/`** - Display layers (`aa_font`, `fb_band_cache`, plot math, theme/stripe logic), AppMessage bridge, and backoff/coalescing poll scheduler.
- **`src/pkjs/`** - Read-only `health/glucose` subscription (aligned to 5m CGM updates), one-shot `weather/location` and `preferences/units` reads, provider discovery, and live `config.html` settings page.
- **`scripts/`** - Offline Python generators for the pre-committed `.aaf` bitmap fonts (`freetype-py`) and `stripe_lut.h` dither table (`numpy`). Only needed if modifying fonts or stripe colors.

## Building & Testing

Requires the modern **Pebble SDK (`pebble-tool` + SDK 4.44+ with `gabbro`, `emery`, and `manifestVersion: 2` support)** - legacy Rebble SDK 4.5 will not build this project.

```bash
pebble build
pebble install --emulator gabbro   # or --emulator emery; install Pebble Dexcom Plugin (.pbw) too for live data
```

Unit tests require **Node.js 20+** and **`gcc`** (zero npm dependencies):

```bash
npm test
```

The live `gabbro` and `emery` emulator E2E scripts require a built Pebble Dexcom Plugin `.pbw` (defaults to `../pebble-dexcom-plugin/build/pebble-dexcom-plugin.pbw`):

```bash
DEXCOM_PLUGIN_PBW=/path/to/pebble-dexcom-plugin.pbw tests/e2e/verify_gabbro.sh /tmp/gabbro_e2e
DEXCOM_PLUGIN_PBW=/path/to/pebble-dexcom-plugin.pbw tests/e2e/verify_emery.sh /tmp/emery_e2e
```

PRs welcome.

## License

- Source code: [MIT License](LICENSE)
- Bundled **Rubik** fonts (`resources/fonts/`): [SIL Open Font License 1.1](resources/fonts/OFL.txt)
