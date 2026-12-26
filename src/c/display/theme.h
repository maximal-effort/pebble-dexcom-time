#pragma once
#include <pebble.h>
#include <stdbool.h>
#include "theme_logic.h"

typedef struct {
  bool is_dark;
  GColor bg;
  GColor ink_primary;
  GColor ink_secondary;
  GColor stripe_colors[5];
  GColor grid_color;
  GColor target_line;
  GColor wm_color;
  GColor alert;
  GColor status_warn;
  GColor status_error;
  GColor batt_fill;
  GColor batt_border;
  GColor cloud_outline;
  GColor cloud_fill;
  GColor sun_fill;
  GColor rain_color;
  GColor curve_ink;
} WatchTheme;

// Single-source strictly non-overlapping 260x260 gabbro layer frames
#define LAYOUT_DATE_FRAME            GRect(34, 20, 92, 39)
#define LAYOUT_WEATHER_FRAME         GRect(126, 20, 106, 39)
#define LAYOUT_STRIPE_TOP_FRAME      GRect(0, 59, 260, 17)
#define LAYOUT_TIME_FRAME            GRect(0, 76, 260, 41)
#define LAYOUT_STRIPE_BOT_FRAME      GRect(0, 117, 260, 17)
#define LAYOUT_DEXCOM_FRAME          GRect(0, 134, 260, 96)
#define LAYOUT_BATTERY_FRAME         GRect(60, 234, 140, 24)

// Persistent storage keys
#define PERSIST_KEY_CGM_THRESHOLDS   1
#define PERSIST_KEY_DEXCOM_CACHE     2
#define PERSIST_KEY_WEATHER_CACHE    3
#define PERSIST_KEY_CGM_CONFIG_V2    4
#define PERSIST_KEY_THEME_CONFIG     5

void theme_init(int local_hour);
bool theme_set_config(int mode, int dark_start_hr, int dark_end_hr, int local_hour);
bool theme_update_for_hour(int local_hour);
const WatchTheme *theme_current(void);
