#include <pebble.h>
#include <string.h>
#include "dexcom_layer.h"
#include "cgm_plot_math.h"
#include "fonts.h"
#include "layout.h"
#include "theme.h"
#include "time_layer.h"
#include "fb_band_cache.h"

// Cache versioning, TTLs, and flash checkpoint interval
#define CGM_CONFIG_V2_MAGIC          0x54485232u
#define CGM_CONFIG_V3_MAGIC          0x54485233u
#define CGM_CONFIG_V4_MAGIC          0x54485234u
#define DEXCOM_CACHE_MAGIC           0x44584333u
#define DEXCOM_HERO_TTL_SEC          3600   // 1h hero reading & trend arrow TTL
#define DEXCOM_PLOT_TTL_SEC          21600  // 6h max plot window TTL
#define DEXCOM_PERSIST_CHECKPOINT_S  10800  // 3h background flash checkpoint (full flush on deinit)
#define DEXCOM_LAUNCH_REFRESH_TIMEOUT_MS 21000u

typedef enum {
  STATUS_TONE_MUTED = 0,
  STATUS_TONE_WARN  = 1,
  STATUS_TONE_ERROR = 2
} StatusTone;

typedef struct {
  const char *hero;
  const char *sub;
  uint8_t tone;
} DexcomStatusSpec;

static const DexcomStatusSpec s_status_specs[] = {
  [DEXCOM_STATUS_OK]        = { "SYNC",      "WAIT",       STATUS_TONE_MUTED },
  [DEXCOM_STATUS_SYNC]      = { "SYNC",      "WAIT",       STATUS_TONE_MUTED },
  [DEXCOM_STATUS_SETUP]     = { "PLUGIN ERR", "OPEN SETUP", STATUS_TONE_WARN  },
  [DEXCOM_STATUS_AUTH_ERR]  = { "AUTH",      "ERR",        STATUS_TONE_ERROR },
  [DEXCOM_STATUS_NET_ERR]   = { "NET",       "ERR",        STATUS_TONE_ERROR },
  [DEXCOM_STATUS_NONE]      = { "NONE",      "OLD",        STATUS_TONE_MUTED },
  [DEXCOM_STATUS_NO_PLUGIN] = { "NO PLUGIN", "OPEN SETUP", STATUS_TONE_WARN  },
};

typedef struct {
  uint32_t magic;
  CgmThresholds thresholds;
  int32_t window_min;
} CgmConfigV2;

typedef struct {
  uint32_t magic;
  CgmThresholds thresholds;
  int32_t window_min;
  uint8_t dynamic_max;
  uint8_t reserved[3];
} CgmConfigV3;

typedef struct {
  uint32_t magic;
  CgmThresholds thresholds;
  int32_t window_min;
  uint8_t dynamic_max;
  uint8_t glucose_unit;
  uint8_t reserved[2];
} CgmConfigV4;

_Static_assert(sizeof(CgmConfigV2) == 24, "Unexpected CgmConfigV2 size");
_Static_assert(sizeof(CgmConfigV3) == 28, "Unexpected CgmConfigV3 size");
_Static_assert(sizeof(CgmConfigV4) == 28, "Unexpected CgmConfigV4 size");
_Static_assert(sizeof(CgmConfigV4) <= 256, "CgmConfigV4 exceeds Pebble 256B persist limit");

typedef struct {
  uint32_t magic;
  int32_t value;
  int32_t trend;
  int32_t timestamp;
  int32_t history_anchor_ts;
  int32_t status;
  uint16_t history[CGM_MAX_HISTORY_LEN];
} DexcomCache;

_Static_assert(sizeof(DexcomCache) <= 256, "DexcomCache exceeds Pebble 256B persist limit");

static Layer *s_dexcom_layer = NULL;
static FbBandCache s_dexcom_cache;

// Const point tables used with zero-heap stack GPath inside draw_stocky_arrow
static GPoint s_arrow_single_pts[7] = {
  { -16,  -6 }, { -3,  -6 }, { -3, -17 },
  {  16,   0 },
  {  -3,  17 }, { -3,   6 }, { -16,  6 },
};
static GPoint s_arrow_dbl_up_pts[7] = {
  {  0, -16 }, { 10,   1 }, {  4,  1 },
  {  4,  16 }, { -4,  16 }, { -4,  1 },
  { -10,  1 },
};
static GPoint s_arrow_dbl_down_pts[7] = {
  { -4, -16 }, {  4, -16 }, {  4, -1 },
  { 10,  -1 }, {  0,  16 }, { -10, -1 },
  { -4,  -1 },
};

// State
static CgmThresholds s_thresholds = {
  CGM_DEFAULT_PLOT_MIN,
  CGM_DEFAULT_TARGET_MIN,
  CGM_DEFAULT_TARGET_MAX,
  CGM_DEFAULT_PLOT_MAX
};
static int s_window_min = CGM_DEFAULT_WINDOW_MIN;
static int s_window_bins = CGM_DEFAULT_WINDOW_MIN / 5;
static bool s_dynamic_max = false;
static uint8_t s_glucose_unit = CGM_UNIT_MGDL;
static int32_t s_effective_plot_max = CGM_DEFAULT_PLOT_MAX;
static int s_dexcom_y0 = 0;
static int s_plot_y0 = LAYOUT_PLOT_Y0;
static int s_plot_h = LAYOUT_PLOT_H;
static int s_plot_x0_centered = LAYOUT_PLOT_X0_CENTERED;
static int s_plot_w_centered = LAYOUT_PLOT_W_CENTERED;
static int s_plot_x0_outside = LAYOUT_PLOT_X0_OUTSIDE;
static int s_plot_w_outside = LAYOUT_PLOT_W_OUTSIDE;
static bool s_is_compact = false;
static int s_plot_x0 = LAYOUT_PLOT_X0_CENTERED;
static int s_plot_w = LAYOUT_PLOT_W_CENTERED;
static bool s_use_outside_y = false;

static int s_value = 0;
static int s_trend = 0;
static int s_timestamp = 0;
static int s_history_anchor_ts = 0;
static int s_last_shift_bins = 0;
static int s_last_persisted_ts = 0;
static bool s_cache_dirty = false;
static int s_status = DEXCOM_STATUS_SYNC;
static bool s_has_valid_reading = false;
static bool s_bt_connected = true;
static bool s_launch_refreshing = false;
static AppTimer *s_launch_refresh_timer = NULL;
static uint16_t s_history[CGM_MAX_HISTORY_LEN];

// Cached hero / watermark layout state
static char s_hero_text[16] = "SYNC";
static char s_sub_text[16] = "WAIT";
static char s_age_text[16] = "";
static bool s_hero_showing_reading = false;
static bool s_hide_curve_for_overlay = false;
static bool s_age_pill_muted = false;
static uint8_t s_status_tone = STATUS_TONE_MUTED;
static AaFont *s_wm_font = NULL;
static int s_wm_x = 0;
static int s_wm_y = 0;
static int s_wm_w = 0;
static bool s_wm_has_arrow = false;
static int s_wm_arrow_trend = 0;
static int s_wm_arrow_cx = 0;
static int s_wm_arrow_cy = 0;
static uint8_t s_wm_arrow_scale_pct = 100;

// Cached plot coordinates & labels (computed outside update_proc)
static int s_y_ideals[4];
static char s_thresh_labels[4][8];
static AaFont *s_y_label_font[4];
static bool s_y_label_show[4];
static bool s_show_tgt_max = true;
static bool s_show_tgt_min = true;
static bool s_share_max = false;
static int s_y_grid_top = LAYOUT_PLOT_Y0;
static int16_t s_y_label_x[4];
static int16_t s_y_label_y[4];
static int16_t s_y_label_w[4];
static int s_y_label_max_right = LAYOUT_PLOT_X0_CENTERED + 16;
static char s_x_left[8] = "-2h";
static char s_x_mid[8] = "-1h";
static int16_t s_x_left_w = 0;
static int16_t s_x_mid_w = 0;
static int16_t s_age_x = 0;
static int16_t s_age_y = 0;
static int16_t s_age_w = 0;
static uint8_t s_bin_x[CGM_MAX_HISTORY_LEN];
static int16_t s_cached_y[CGM_MAX_HISTORY_LEN];
static uint8_t s_cached_off_chart[CGM_MAX_HISTORY_LEN];
static bool s_cached_live_beacon = false;
static bool s_has_any_plot_point = false;

static bool is_hero_reading_fresh(int now) {
  if (!s_has_valid_reading || s_timestamp <= 0) {
    return false;
  }
  int64_t age64 = (int64_t)now - (int64_t)s_timestamp;
  return (age64 >= -60) && (age64 < DEXCOM_HERO_TTL_SEC);
}

static bool is_plot_cache_fresh(int now) {
  if (s_history_anchor_ts <= 0) {
    return false;
  }
  int64_t anchor_age64 = (int64_t)now - (int64_t)s_history_anchor_ts;
  return (anchor_age64 >= -60) && (anchor_age64 < DEXCOM_PLOT_TTL_SEC);
}

static void recompute_plot_points(int now);
static void update_hero_layout(int now);
static int clinical_state_at(int now);
static void sync_time_stripe(int now);

static bool clear_launch_refresh(void) {
  bool was = s_launch_refreshing;
  if (s_launch_refresh_timer) {
    app_timer_cancel(s_launch_refresh_timer);
    s_launch_refresh_timer = NULL;
  }
  s_launch_refreshing = false;
  return was;
}

static CgmLaunchRefreshMode active_launch_refresh_mode(int now) {
  if (!s_launch_refreshing) {
    return CGM_LAUNCH_REFRESH_NONE;
  }
  return cgm_launch_refresh_mode(s_status, s_has_valid_reading, s_timestamp, now, s_bt_connected);
}

static void launch_refresh_timer_cb(void *ctx) {
  (void)ctx;
  s_launch_refresh_timer = NULL;
  if (!s_launch_refreshing) {
    return;
  }
  s_launch_refreshing = false;
  int now = (int)time(NULL);
  recompute_plot_points(now);
  update_hero_layout(now);
  sync_time_stripe(now);
  dexcom_layer_mark_dirty();
}

static void persist_cgm_config(void) {
  CgmConfigV4 cfg = {
    .magic = CGM_CONFIG_V4_MAGIC,
    .thresholds = s_thresholds,
    .window_min = (int32_t)s_window_min,
    .dynamic_max = s_dynamic_max ? 1u : 0u,
    .glucose_unit = s_glucose_unit,
    .reserved = { 0, 0 }
  };
  persist_write_data(PERSIST_KEY_CGM_CONFIG_V2, &cfg, sizeof(cfg));
}

static void persist_dexcom_cache(int now) {
  DexcomCache cache;
  cache.magic = DEXCOM_CACHE_MAGIC;
  cache.value = (int32_t)s_value;
  cache.trend = (int32_t)s_trend;
  cache.timestamp = (int32_t)s_timestamp;
  cache.history_anchor_ts = (int32_t)s_history_anchor_ts;
  cache.status = (int32_t)s_status;
  memcpy(cache.history, s_history, sizeof(s_history));
  persist_write_data(PERSIST_KEY_DEXCOM_CACHE, &cache, sizeof(cache));
  s_last_persisted_ts = now;
  s_cache_dirty = false;
}

static void persist_dexcom_status_marker(int status) {
  DexcomCache cache;
  if (persist_read_data(PERSIST_KEY_DEXCOM_CACHE, &cache, sizeof(cache)) == (int)sizeof(cache) &&
      cache.magic == DEXCOM_CACHE_MAGIC &&
      cache.status == status &&
      cache.value == 0 && cache.timestamp == 0 && cache.history_anchor_ts == 0) {
    return;
  }
  cache.magic = DEXCOM_CACHE_MAGIC;
  cache.value = 0;
  cache.trend = 0;
  cache.timestamp = 0;
  cache.history_anchor_ts = 0;
  cache.status = status;
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    cache.history[i] = CGM_MISSING_VALUE;
  }
  persist_write_data(PERSIST_KEY_DEXCOM_CACHE, &cache, sizeof(cache));
  s_last_persisted_ts = 0;
  s_cache_dirty = false;
}

static void clear_history(void) {
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    s_history[i] = CGM_MISSING_VALUE;
    s_cached_y[i] = -1;
    s_cached_off_chart[i] = 0;
  }
  s_history_anchor_ts = 0;
  s_last_shift_bins = 0;
  s_cached_live_beacon = false;
  s_has_any_plot_point = false;
}

#if defined(PBL_ROUND)
static int isqrt_int(int n) {
  if (n <= 0) {
    return 0;
  }
  int x = n;
  int y = (x + 1) / 2;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2;
  }
  return x;
}
#endif

static void recompute_bin_x(void) {
  s_window_bins = s_window_min / 5;
  if (s_window_bins < 6) s_window_bins = 6;
  if (s_window_bins > CGM_MAX_HISTORY_LEN) s_window_bins = CGM_MAX_HISTORY_LEN;

  int denom = s_window_bins - 1;
  for (int i = 0; i < s_window_bins; i++) {
    s_bin_x[i] = (uint8_t)(s_plot_x0 + 2 + ((s_plot_w - 5) * i) / denom);
  }
  cgm_format_x_axis_labels(s_window_min, s_x_left, s_x_mid, NULL);
  AaFont *f16 = app_font_rubik_16();
  s_x_left_w = f16 ? (int16_t)aa_font_measure_width(f16, s_x_left) : 0;
  s_x_mid_w = f16 ? (int16_t)aa_font_measure_width(f16, s_x_mid) : 0;
}

static void recompute_plot_thresholds(void) {
  const int32_t vals[4] = {
    s_effective_plot_max,
    s_thresholds.target_max,
    s_thresholds.target_min,
    s_thresholds.plot_min
  };
  for (int i = 0; i < 4; i++) {
    s_y_ideals[i] = cgm_map_y((int)vals[i], s_thresholds.plot_min, s_effective_plot_max, s_plot_y0, s_plot_h);
    cgm_format_threshold_label(vals[i], s_glucose_unit, s_thresh_labels[i], sizeof(s_thresh_labels[i]));
  }

  AaFont *f16 = app_font_rubik_16();
  AaFont *f16_med = app_font_rubik_16_med();
  int asc16 = f16 ? aa_font_get_ascent(f16) : 12;
  int y_plot_max = s_y_ideals[0];
  int y_tgt_max  = s_y_ideals[1];
  int y_tgt_min  = s_y_ideals[2];
  int y_plot_min = s_y_ideals[3];
  s_show_tgt_max = (s_thresholds.target_max >= s_thresholds.plot_min) &&
                   (s_thresholds.target_max <= s_effective_plot_max);
  s_show_tgt_min = (s_thresholds.target_min >= s_thresholds.plot_min) &&
                   (s_thresholds.target_min <= s_effective_plot_max);
  bool share_max_tgt_max = s_show_tgt_max &&
                           ((s_effective_plot_max == s_thresholds.target_max) ||
                            ((y_tgt_max - y_plot_max) < 2) ||
                            (strcmp(s_thresh_labels[0], s_thresh_labels[1]) == 0));
  bool share_max_tgt_min = s_show_tgt_min &&
                           ((s_effective_plot_max == s_thresholds.target_min) ||
                            ((y_tgt_min - y_plot_max) < 2) ||
                            (strcmp(s_thresh_labels[0], s_thresh_labels[2]) == 0));
  s_share_max = share_max_tgt_max || share_max_tgt_min;
  s_y_grid_top = share_max_tgt_max ? y_tgt_max : (share_max_tgt_min ? y_tgt_min : y_plot_max);

  int x_label_y = y_plot_min - (asc16 / 2);
  int max_y_bottom = x_label_y - asc16 - 2;
  if (max_y_bottom < 0) max_y_bottom = 0;

  // Place visible target labels first with strict top-to-bottom ordering (never overlap or invert)
  int ly1 = y_tgt_max - (asc16 / 2);
  int ly2 = y_tgt_min - (asc16 / 2);
  if (ly1 < 0) ly1 = 0;
  if (ly1 > max_y_bottom) ly1 = max_y_bottom;
  if (ly2 < 0) ly2 = 0;
  if (ly2 > max_y_bottom) ly2 = max_y_bottom;
  bool dedup_tgt = s_show_tgt_max && s_show_tgt_min &&
                   (strcmp(s_thresh_labels[1], s_thresh_labels[2]) == 0);
  if (s_show_tgt_max && s_show_tgt_min && !dedup_tgt && (ly2 - ly1) < (asc16 + 2)) {
    ly1 = ly2 - (asc16 + 2);
    if (ly1 < 0) {
      ly1 = 0;
      ly2 = asc16 + 2;
      if (ly2 > max_y_bottom) ly2 = max_y_bottom;
    }
  }

  // Only show outer plot_max label when post-clamp position has clean gap above the highest visible target label
  int ly0 = y_plot_max - (asc16 / 2);
  if (ly0 < 0) ly0 = 0;
  int min_below_max = ly0 + asc16 + 2;
  if (!s_share_max) {
    if (s_show_tgt_max && (ly1 - ly0) < (asc16 + 2) && y_tgt_max >= (ly0 + asc16)) {
      bool room_for_tgt_min = !(s_show_tgt_min && !dedup_tgt) || ((ly2 - min_below_max) >= (asc16 + 2));
      if (min_below_max <= max_y_bottom && room_for_tgt_min) {
        ly1 = min_below_max;
      }
    } else if (!s_show_tgt_max && s_show_tgt_min && (ly2 - ly0) < (asc16 + 2) && y_tgt_min >= (ly0 + asc16)) {
      if (min_below_max <= max_y_bottom) {
        ly2 = min_below_max;
      }
    }
  }
  if (s_share_max) {
    s_y_label_show[0] = false;
  } else if (s_show_tgt_max) {
    s_y_label_show[0] = (ly1 - ly0) >= (asc16 + 2);
  } else if (s_show_tgt_min) {
    s_y_label_show[0] = (ly2 - ly0) >= (asc16 + 2);
  } else {
    s_y_label_show[0] = true;
  }
  s_y_label_show[1] = s_show_tgt_max;
  s_y_label_show[2] = s_show_tgt_min && !dedup_tgt;
  // Suppress plot_min label so it never collides with the left X-axis time label at the bottom-left corner
  s_y_label_show[3] = false;

  bool use_outside = (s_glucose_unit == CGM_UNIT_MMOL);
  if (use_outside) {
    for (int i = 0; i < 4; i++) {
      if (s_y_label_show[i] && strlen(s_thresh_labels[i]) > 2) {
        use_outside = false;
        break;
      }
    }
  }
  int next_x0 = use_outside ? s_plot_x0_outside : s_plot_x0_centered;
  int next_w = use_outside ? s_plot_w_outside : s_plot_w_centered;
  s_use_outside_y = use_outside;
  if (next_x0 != s_plot_x0 || next_w != s_plot_w) {
    s_plot_x0 = next_x0;
    s_plot_w = next_w;
    recompute_bin_x();
  }

  const int ys[4] = { ly0, ly1, ly2, 0 };
  int y_axis_cx = s_plot_x0 + 1;
  int max_right = s_plot_x0;
  for (int i = 0; i < 4; i++) {
    if (!s_y_label_show[i]) {
      s_y_label_w[i] = 0;
      s_y_label_font[i] = f16;
      continue;
    }
    AaFont *lf = (strchr(s_thresh_labels[i], '.') != NULL && f16_med) ? f16_med : f16;
    s_y_label_font[i] = lf;
    int tw = lf ? aa_font_measure_width(lf, s_thresh_labels[i]) : 32;
    int tx = s_use_outside_y ? (s_plot_x0 - 3 - tw) : (y_axis_cx - tw / 2);

#if defined(PBL_ROUND)
    int bottom_sy = s_dexcom_y0 + ys[i] + asc16;
    int dy = bottom_sy - 130;
    int sq = 126 * 126 - dy * dy;
    int dx = (sq > 0) ? isqrt_int(sq) : 0;
    int min_safe_x = 130 - dx;
    if (tx < min_safe_x) tx = min_safe_x;
#else
    if (tx < LAYOUT_Y_LABEL_MIN_X) tx = LAYOUT_Y_LABEL_MIN_X;
#endif

    s_y_label_x[i] = (int16_t)tx;
    s_y_label_y[i] = (int16_t)ys[i];
    s_y_label_w[i] = (int16_t)tw;
    if (tx + tw > max_right) {
      max_right = tx + tw;
    }
  }
  s_y_label_max_right = s_use_outside_y
    ? max_right
    : ((max_right > s_plot_x0) ? max_right : (s_plot_x0 + 16));
}

static void recompute_plot_points(int now) {
  if (!is_plot_cache_fresh(now)) {
    s_last_shift_bins = -1;
    s_effective_plot_max = cgm_compute_effective_plot_max_unit(
      NULL, s_window_bins, s_thresholds.plot_min, s_thresholds.target_max, s_thresholds.plot_max,
      s_dynamic_max, s_glucose_unit
    );
    recompute_plot_thresholds();
    for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
      s_cached_y[i] = -1;
      s_cached_off_chart[i] = 0;
    }
    s_has_any_plot_point = false;
    s_cached_live_beacon = false;
    return;
  }

  uint16_t shifted[CGM_MAX_HISTORY_LEN];
  s_last_shift_bins = cgm_shift_history_display(s_history, s_history_anchor_ts, s_timestamp, now, shifted);

  s_effective_plot_max = cgm_compute_effective_plot_max_unit(
    shifted, s_window_bins, s_thresholds.plot_min, s_thresholds.target_max, s_thresholds.plot_max,
    s_dynamic_max, s_glucose_unit
  );
  recompute_plot_thresholds();

  int start_idx = CGM_MAX_HISTORY_LEN - s_window_bins;
  bool any_pt = false;
  for (int i = 0; i < s_window_bins; i++) {
    uint16_t v = shifted[start_idx + i];
    if (cgm_is_valid_bin(v)) {
      int iv = (int)v;
      s_cached_y[i] = (int16_t)cgm_map_y(iv, s_thresholds.plot_min, s_effective_plot_max, s_plot_y0, s_plot_h);
      // Red strictly when off the configured Y-axis (< plot_min or > plot_max)
      s_cached_off_chart[i] = cgm_is_off_chart(iv, s_thresholds.plot_min, s_thresholds.plot_max, s_glucose_unit) ? 1 : 0;
      any_pt = true;
    } else {
      s_cached_y[i] = -1;
      s_cached_off_chart[i] = 0;
    }
  }
  s_has_any_plot_point = any_pt;

  s_cached_live_beacon = (s_status == DEXCOM_STATUS_OK) &&
                         s_bt_connected &&
                         !s_launch_refreshing &&
                         is_hero_reading_fresh(now) &&
                         (s_last_shift_bins == 0) &&
                         (s_cached_y[s_window_bins - 1] >= 0);
}

static int get_effective_trend(int now) {
  if (s_timestamp <= 0 || ((int64_t)now - (int64_t)s_timestamp) >= 600) {
    return 0;
  }
  return s_trend;
}

static void update_hero_layout(int now) {
  bool show_reading = false;
  uint8_t status_tone = STATUS_TONE_MUTED;
  s_age_text[0] = '\0';
  s_hide_curve_for_overlay = false;
  s_age_pill_muted = false;

  CgmLaunchRefreshMode lr_mode = active_launch_refresh_mode(now);
  if (!s_bt_connected) {
    if (s_status == DEXCOM_STATUS_OK && is_hero_reading_fresh(now)) {
      show_reading = true;
      char age_part[8];
      cgm_format_dexcom_age(s_timestamp, now, age_part, sizeof(age_part));
      if (age_part[0] != '\0') {
        snprintf(s_age_text, sizeof(s_age_text), "NO BT %s", age_part);
      } else {
        snprintf(s_age_text, sizeof(s_age_text), "NO BT");
      }
    } else {
      snprintf(s_hero_text, sizeof(s_hero_text), "NO BT");
      snprintf(s_sub_text, sizeof(s_sub_text), s_has_valid_reading ? "OLD" : "OFF");
      status_tone = STATUS_TONE_MUTED;
    }
  } else if (lr_mode == CGM_LAUNCH_REFRESH_OVERLAY) {
    show_reading = false;
    snprintf(s_hero_text, sizeof(s_hero_text), "UPDATING");
    snprintf(s_sub_text, sizeof(s_sub_text), "GLUCOSE...");
    s_hide_curve_for_overlay = true;
    status_tone = STATUS_TONE_MUTED;
  } else if (s_status == DEXCOM_STATUS_OK) {
    if (is_hero_reading_fresh(now)) {
      show_reading = true;
      if (lr_mode == CGM_LAUNCH_REFRESH_QUIET_PILL) {
        snprintf(s_age_text, sizeof(s_age_text), "SYNC...");
        s_age_pill_muted = true;
      } else {
        cgm_format_dexcom_age(s_timestamp, now, s_age_text, sizeof(s_age_text));
      }
    } else if (s_has_valid_reading && s_timestamp > 0 &&
               ((int64_t)now - (int64_t)s_timestamp) >= DEXCOM_HERO_TTL_SEC) {
      const DexcomStatusSpec *spec = &s_status_specs[DEXCOM_STATUS_NONE];
      snprintf(s_hero_text, sizeof(s_hero_text), "%s", spec->hero);
      snprintf(s_sub_text, sizeof(s_sub_text), "%s", spec->sub);
      status_tone = spec->tone;
    } else {
      const DexcomStatusSpec *spec = &s_status_specs[DEXCOM_STATUS_SYNC];
      snprintf(s_hero_text, sizeof(s_hero_text), "%s", spec->hero);
      snprintf(s_sub_text, sizeof(s_sub_text), "%s", spec->sub);
      status_tone = spec->tone;
    }
  } else {
    int idx = (s_status >= 0 && s_status <= DEXCOM_STATUS_NO_PLUGIN) ? s_status : DEXCOM_STATUS_NET_ERR;
    const DexcomStatusSpec *spec = &s_status_specs[idx];
    snprintf(s_hero_text, sizeof(s_hero_text), "%s", spec->hero);
    snprintf(s_sub_text, sizeof(s_sub_text), "%s", spec->sub);
    status_tone = spec->tone;
  }

  s_hero_showing_reading = show_reading;
  s_status_tone = status_tone;
  s_wm_has_arrow = false;
  s_wm_arrow_trend = 0;

  if (show_reading) {
    char val_buf[12];
    int eff_trend = get_effective_trend(now);
    cgm_format_dexcom_value_unit(s_value, s_glucose_unit, val_buf, sizeof(val_buf));
    if (eff_trend >= 1 && eff_trend <= 7) {
      snprintf(s_hero_text, sizeof(s_hero_text), "%s", val_buf);
      s_wm_has_arrow = true;
      s_wm_arrow_trend = eff_trend;
    } else {
      snprintf(s_hero_text, sizeof(s_hero_text), "%s?", val_buf);
    }

    AaFont *f_lg = app_font_hero_large();
    AaFont *f52 = app_font_rubik_52();
    AaFont *f16 = app_font_rubik_16();
    int asc16 = f16 ? aa_font_get_ascent(f16) : 12;
    int plot_y_max = s_plot_y0 + s_plot_h - 1;
    int x_label_y = plot_y_max - (asc16 / 2);

    bool is_double = (s_wm_arrow_trend == 1 || s_wm_arrow_trend == 7);
    int base_arrow_w = is_double ? LAYOUT_HERO_BASE_ARROW_DBL : LAYOUT_HERO_BASE_ARROW_SGL;

    int safe_wm_left = s_y_label_max_right + 3;
    int safe_wm_right = s_plot_x0 + s_plot_w - LAYOUT_SAFE_WM_RIGHT_PAD;
    int avail_wm_w = safe_wm_right - safe_wm_left;

    // 3-tier ladder (hero_large -> 52 -> 44) with proportional arrow scaling
    int max_wm_h = x_label_y - 2 - s_plot_y0;
    AaFont *chosen = NULL;
    uint8_t chosen_scale = LAYOUT_HERO_LG_SCALE;
    if (s_value > 39 && s_value < 401) {
      if (f_lg && aa_font_get_ascent(f_lg) <= max_wm_h) {
        int w = aa_font_measure_width(f_lg, s_hero_text);
        int aw = s_wm_has_arrow ? ((base_arrow_w * LAYOUT_HERO_LG_SCALE + 50) / 100) : 0;
        int gap = s_wm_has_arrow ? ((w + 6 + aw <= avail_wm_w) ? 6 : 4) : 0;
        if (w + gap + aw <= avail_wm_w) {
          chosen = f_lg;
          chosen_scale = LAYOUT_HERO_LG_SCALE;
        }
      }
      if (!chosen && f52 && aa_font_get_ascent(f52) <= max_wm_h) {
        int w = aa_font_measure_width(f52, s_hero_text);
        int aw = s_wm_has_arrow ? ((base_arrow_w * LAYOUT_HERO_MD_SCALE + 50) / 100) : 0;
        int gap = s_wm_has_arrow ? ((w + 6 + aw <= avail_wm_w) ? 6 : 4) : 0;
        if (w + gap + aw <= avail_wm_w) {
          chosen = f52;
          chosen_scale = LAYOUT_HERO_MD_SCALE;
        }
      }
      if (!chosen) {
        AaFont *f44 = app_font_rubik_44();
        if (f44) {
          chosen = f44;
          chosen_scale = LAYOUT_HERO_SM_SCALE;
        } else if (f52) {
          chosen = f52;
          chosen_scale = LAYOUT_HERO_MD_SCALE;
        } else {
          chosen = f_lg;
          chosen_scale = LAYOUT_HERO_LG_SCALE;
        }
      }
    } else {
      AaFont *f44 = app_font_rubik_44();
      if (f44) {
        chosen = f44;
        chosen_scale = LAYOUT_HERO_SM_SCALE;
      } else if (f52) {
        chosen = f52;
        chosen_scale = LAYOUT_HERO_MD_SCALE;
      } else {
        chosen = f_lg;
        chosen_scale = LAYOUT_HERO_LG_SCALE;
      }
    }
    s_wm_arrow_scale_pct = chosen_scale;
    int arrow_w = s_wm_has_arrow ? ((base_arrow_w * chosen_scale + 50) / 100) : 0;
    int arrow_half_h = (16 * chosen_scale + 50) / 100;
    if (chosen) {
      s_wm_font = chosen;
      int bw = aa_font_measure_width(chosen, s_hero_text);
      int asc = aa_font_get_ascent(chosen);
      int gap = s_wm_has_arrow ? ((bw + 6 + arrow_w <= avail_wm_w - 4) ? 6 : 4) : 0;
      int total_w = bw + gap + arrow_w;
      int wm_x = s_plot_x0 + (s_plot_w - total_w) / 2;
      if (wm_x < safe_wm_left) wm_x = safe_wm_left;
      if (wm_x + total_w > safe_wm_right) wm_x = safe_wm_right - total_w;
      if (wm_x < safe_wm_left) wm_x = safe_wm_left;
      int wm_y = s_plot_y0 + (s_plot_h - asc) / 2;
      if (wm_y + asc > x_label_y - 2) wm_y = x_label_y - 2 - asc;
      if (wm_y < 0) wm_y = 0;

      s_wm_w = bw;
      s_wm_x = wm_x;
      s_wm_y = wm_y;
      s_wm_arrow_cx = s_wm_x + bw + gap + arrow_w / 2;
      bool show_age_pill = (s_age_text[0] != '\0');
      s_wm_arrow_cy = s_wm_y + asc / 2;
      s_age_w = 0;

      if (show_age_pill && f16) {
        int aw = aa_font_measure_width(f16, s_age_text);
        int ax = s_plot_x0 + s_plot_w - aw - 7;
        int y_ref = s_show_tgt_min ? s_y_ideals[2] : plot_y_max;
        int ay = y_ref - asc16 - 4;
        int max_ay = x_label_y - 3 - asc16;
        if (ay > max_ay) ay = max_ay;
        if (ay < s_plot_y0 + 2) ay = s_plot_y0 + 2;

        // Pill rect including 2px/1px padding
        int p_l = ax - 2, p_r = ax + aw + 2;
        int p_t = ay - 1, p_b = ay + asc16 + 1;

        // First try shifting arrow up above preferred pill slot (classic 262 ↗ 8M look)
        if (s_wm_has_arrow) {
          int arrow_cy_up = s_wm_y + asc / 2 - 10;
          if (arrow_cy_up - arrow_half_h < s_plot_y0) arrow_cy_up = s_plot_y0 + arrow_half_h;
          s_wm_arrow_cy = arrow_cy_up;
        }

        // Check if preferred pill slot collides with watermark text or arrow
        bool hit_text = (p_l < s_wm_x + s_wm_w + 2) && (p_r > s_wm_x - 2) &&
                        (p_t < s_wm_y + asc + 1) && (p_b > s_wm_y - 1);
        int arr_half_w = arrow_w / 2;
        bool hit_arrow = s_wm_has_arrow &&
                         (p_l < s_wm_arrow_cx + arr_half_w) && (p_r > s_wm_arrow_cx - arr_half_w) &&
                         (p_t < s_wm_arrow_cy + arrow_half_h) && (p_b > s_wm_arrow_cy - arrow_half_h);

        if (hit_text || hit_arrow) {
          int min_shifted_wm_y =
#if defined(PBL_PLATFORM_EMERY)
            s_plot_y0 + 4;
#else
            s_is_compact ? (s_plot_y0 + 4) : s_plot_y0;
#endif
          // Option A: shift watermark text cleanly above pill (e.g. HIGH ↑↑ + NO BT at default bounds)
          int shifted_wm_y = p_t - 2 - asc;
          if (shifted_wm_y >= min_shifted_wm_y && !hit_arrow) {
            s_wm_y = shifted_wm_y;
            s_wm_arrow_cy = s_wm_y + asc / 2;
          } else {
            // Option B: tuck pill neatly below target_min line only if it stays clear of watermark/arrow
            int arrow_cy_center = s_wm_y + asc / 2;
            int ay_below = s_show_tgt_min ? (y_ref + 3) : (x_label_y + 1);
            bool below_fits = (ay_below + asc16 + 1 <= x_label_y - 2);
            bool below_hits_text = (p_l < s_wm_x + s_wm_w + 2) && (p_r > s_wm_x - 2) &&
                                   (ay_below - 1 < s_wm_y + asc + 1) && (ay_below + asc16 + 1 > s_wm_y - 1);
            bool below_hits_arrow = s_wm_has_arrow &&
                                    (p_l < s_wm_arrow_cx + arr_half_w) && (p_r > s_wm_arrow_cx - arr_half_w) &&
                                    (ay_below - 1 < arrow_cy_center + arrow_half_h) &&
                                    (ay_below + asc16 + 1 > arrow_cy_center - arrow_half_h);
            if (below_fits && !below_hits_text && !below_hits_arrow) {
              ay = ay_below;
              s_wm_arrow_cy = arrow_cy_center;
            } else {
              // Option C: bottom-right slot clear of X-axis labels; nudge watermark up if space allows
              int ay_bot = x_label_y - 3 - asc16;
#if defined(PBL_PLATFORM_EMERY)
              if (s_show_tgt_min && (y_ref - asc16 - 2) < ay_bot) {
                ay_bot = y_ref - asc16 - 2;
              }
#endif
              if (ay_bot < s_plot_y0 + 2) ay_bot = s_plot_y0 + 2;
              int shifted_bot_wm_y = (ay_bot - 1) - 2 - asc;
              ay = ay_bot;
              bool bot_hits_text = (p_l < s_wm_x + s_wm_w + 2) && (p_r > s_wm_x - 2) &&
                                   (ay_bot - 1 < s_wm_y + asc + 1) && (ay_bot + asc16 + 1 > s_wm_y - 1);
              bool bot_hits_arrow = s_wm_has_arrow &&
                                    (p_l < s_wm_arrow_cx + arr_half_w) && (p_r > s_wm_arrow_cx - arr_half_w) &&
                                    (ay_bot - 1 < arrow_cy_center + arrow_half_h) &&
                                    (ay_bot + asc16 + 1 > arrow_cy_center - arrow_half_h);
              if (bot_hits_text || bot_hits_arrow) {
                if (shifted_bot_wm_y >= min_shifted_wm_y) {
                  s_wm_y = shifted_bot_wm_y;
                  s_wm_arrow_cy = s_wm_y + asc / 2;
                } else {
#if defined(PBL_PLATFORM_EMERY)
                  bool allow_f44_fallback = true;
#else
                  bool allow_f44_fallback = s_is_compact;
#endif
                  if (allow_f44_fallback) {
                    // Fallback: step down to f44 so reading/arrow stay cleanly above age pill and top dots
                    AaFont *f44 = app_font_rubik_44();
                    if (f44 && s_wm_font != f44) {
                      s_wm_font = f44;
                      s_wm_arrow_scale_pct = LAYOUT_HERO_SM_SCALE;
                      int aw44 = s_wm_has_arrow ? ((base_arrow_w * LAYOUT_HERO_SM_SCALE + 50) / 100) : 0;
                      int bw44 = aa_font_measure_width(f44, s_hero_text);
                      int asc44 = aa_font_get_ascent(f44);
                      int gap44 = s_wm_has_arrow ? ((bw44 + 6 + aw44 <= avail_wm_w - 4) ? 6 : 4) : 0;
                      int total44 = bw44 + gap44 + aw44;
                      int wm_x44 = s_plot_x0 + (s_plot_w - total44) / 2;
                      if (wm_x44 < safe_wm_left) wm_x44 = safe_wm_left;
                      if (wm_x44 + total44 > safe_wm_right) wm_x44 = safe_wm_right - total44;
                      if (wm_x44 < safe_wm_left) wm_x44 = safe_wm_left;
                      int wm_y44 = (ay_bot - 1) - 2 - asc44;
                      if (wm_y44 < min_shifted_wm_y) {
                        wm_y44 = (s_plot_y0 + 3 <= (ay_bot - 1) - 2 - asc44) ? (s_plot_y0 + 3) : s_plot_y0;
                      }
                      s_wm_w = bw44;
                      s_wm_x = wm_x44;
                      s_wm_y = wm_y44;
                      s_wm_arrow_cx = wm_x44 + bw44 + gap44 + aw44 / 2;
                      s_wm_arrow_cy = wm_y44 + asc44 / 2;
                    } else {
                      s_wm_arrow_cy = s_wm_y + asc / 2;
                    }
                  } else {
                    s_wm_arrow_cy = s_wm_y + asc / 2;
                  }
                }
              } else {
                s_wm_arrow_cy = s_wm_y + asc / 2;
              }
            }
          }
        }

        s_age_x = (int16_t)ax;
        s_age_y = (int16_t)ay;
        s_age_w = (int16_t)aw;
      }
    }
  }
}

static void sync_time_stripe(int now) {
  time_layer_set_stripe_state(clinical_state_at(now));
}

static void fb_stamp_dot_2x2(GBitmap *fb, GRect fb_bounds, GRect clip, int x, int y, uint8_t color_argb) {
  int clip_x0 = clip.origin.x;
  int clip_x1 = clip.origin.x + clip.size.w - 1;
  int clip_y0 = (clip.origin.y > 0) ? clip.origin.y : 0;
  int clip_y1 = (clip.origin.y + clip.size.h - 1 < fb_bounds.size.h - 1)
                  ? (clip.origin.y + clip.size.h - 1)
                  : (fb_bounds.size.h - 1);
  for (int dy = 0; dy < 2; dy++) {
    int py = y + dy;
    if (py < clip_y0 || py > clip_y1) {
      continue;
    }
    GBitmapDataRowInfo rinfo = gbitmap_get_data_row_info(fb, py);
    int x_lo = (rinfo.min_x > clip_x0) ? rinfo.min_x : clip_x0;
    int x_hi = (rinfo.max_x < clip_x1) ? rinfo.max_x : clip_x1;
    if (x >= x_lo && x <= x_hi) {
      rinfo.data[x] = color_argb;
    }
    if (x + 1 >= x_lo && x + 1 <= x_hi) {
      rinfo.data[x + 1] = color_argb;
    }
  }
}

static void fb_stamp_hline_dots(GBitmap *fb, GRect fb_bounds, GRect clip, int ox, int oy,
                                int x_left, int x_right, int y, uint8_t color_argb,
                                bool has_f16, int lx, int lw, int mx, int mw) {
  int clip_x0 = clip.origin.x;
  int clip_x1 = clip.origin.x + clip.size.w - 1;
  int clip_y0 = (clip.origin.y > 0) ? clip.origin.y : 0;
  int clip_y1 = (clip.origin.y + clip.size.h - 1 < fb_bounds.size.h - 1)
                  ? (clip.origin.y + clip.size.h - 1)
                  : (fb_bounds.size.h - 1);
  for (int dy = 0; dy < 2; dy++) {
    int py = oy + y + dy;
    if (py < clip_y0 || py > clip_y1) {
      continue;
    }
    GBitmapDataRowInfo rinfo = gbitmap_get_data_row_info(fb, py);
    int x_lo = (rinfo.min_x > clip_x0) ? rinfo.min_x : clip_x0;
    int x_hi = (rinfo.max_x < clip_x1) ? rinfo.max_x : clip_x1;
    for (int x = x_left; x <= x_right; x += 4) {
      if (has_f16) {
        if ((x + 1 >= lx - 4) && (x <= lx + lw + 3)) continue;
        if ((x + 1 >= mx - 4) && (x <= mx + mw + 3)) continue;
      }
      int px = ox + x;
      if (px >= x_lo && px <= x_hi) {
        rinfo.data[px] = color_argb;
      }
      if (px + 1 >= x_lo && px + 1 <= x_hi) {
        rinfo.data[px + 1] = color_argb;
      }
    }
  }
}

static void draw_dotted_grid_fb(GContext *ctx, const Layer *layer, bool share_max,
                                int y_plot_max, int y_plot_min, int y_grid_top,
                                int x_left, int x_mid, int x_right,
                                int lx, int lw, int mx, int mw, int xy,
                                bool has_f16, GColor color) {
  GBitmap *fb = graphics_capture_frame_buffer(ctx);
  if (!fb) {
    return;
  }
  GRect fb_bounds = gbitmap_get_bounds(fb);
  GRect clip = layer ? layer_get_frame(layer) : fb_bounds;
  int ox = layer ? clip.origin.x : 0;
  int oy = layer ? clip.origin.y : 0;
  uint8_t col_argb = (uint8_t)(color.argb | 0xC0u);

  if (!share_max) {
    fb_stamp_hline_dots(fb, fb_bounds, clip, ox, oy, x_left, x_right, y_plot_max, col_argb, false, 0, 0, 0, 0);
  }
  fb_stamp_hline_dots(fb, fb_bounds, clip, ox, oy, x_left, x_right, y_plot_min, col_argb, has_f16, lx, lw, mx, mw);
  for (int y = y_grid_top; y <= xy - 2; y += 4) {
    fb_stamp_dot_2x2(fb, fb_bounds, clip, ox + x_left, oy + y, col_argb);
  }
  for (int y = y_grid_top; y <= y_plot_min; y += 4) {
    fb_stamp_dot_2x2(fb, fb_bounds, clip, ox + x_mid, oy + y, col_argb);
    fb_stamp_dot_2x2(fb, fb_bounds, clip, ox + x_right, oy + y, col_argb);
  }

  graphics_release_frame_buffer(ctx, fb);
}

static int16_t scale_coord(int p, uint8_t scale_pct) {
  if (p >= 0) {
    return (int16_t)((p * (int)scale_pct + 50) / 100);
  }
  return (int16_t)(-(((-p) * (int)scale_pct + 50) / 100));
}

static void draw_stocky_arrow(GContext *ctx, int cx, int cy, int trend, GColor color, uint8_t scale_pct) {
  graphics_context_set_fill_color(ctx, color);
  if (scale_pct == 0) {
    scale_pct = 100;
  }

  if (trend == 1 || trend == 7) {
    const GPoint *src = (trend == 1) ? s_arrow_dbl_up_pts : s_arrow_dbl_down_pts;
    GPoint scaled[7];
    for (int i = 0; i < 7; i++) {
      scaled[i].x = scale_coord(src[i].x, scale_pct);
      scaled[i].y = scale_coord(src[i].y, scale_pct);
    }
    int sep = (9 * (int)scale_pct + 50) / 100;
    GPath p_left = {
      .num_points = 7,
      .points = scaled,
      .rotation = 0,
      .offset = GPoint(cx - sep, cy),
    };
    gpath_draw_filled(ctx, &p_left);
    GPath p_right = {
      .num_points = 7,
      .points = scaled,
      .rotation = 0,
      .offset = GPoint(cx + sep, cy),
    };
    gpath_draw_filled(ctx, &p_right);
    return;
  }

  GPoint scaled[7];
  for (int i = 0; i < 7; i++) {
    scaled[i].x = scale_coord(s_arrow_single_pts[i].x, scale_pct);
    scaled[i].y = scale_coord(s_arrow_single_pts[i].y, scale_pct);
  }
  int32_t angle = 0;
  switch (trend) {
    case 4: angle = 0; break;                       // Flat
    case 3: angle = (TRIG_MAX_ANGLE * 7) / 8; break; // FortyFiveUp
    case 2: angle = (TRIG_MAX_ANGLE * 3) / 4; break; // SingleUp
    case 5: angle = TRIG_MAX_ANGLE / 8; break;       // FortyFiveDown
    case 6: angle = TRIG_MAX_ANGLE / 4; break;       // SingleDown
    default: angle = 0; break;
  }
  GPath path = {
    .num_points = 7,
    .points = scaled,
    .rotation = angle,
    .offset = GPoint(cx, cy),
  };
  gpath_draw_filled(ctx, &path);
}

static void dexcom_update_proc(Layer *layer, GContext *ctx) {
  const WatchTheme *t = theme_current();
  if (fb_band_cache_blit(&s_dexcom_cache, ctx, t->bg, t->is_dark)) {
    return;
  }
  graphics_context_set_antialiased(ctx, true);

  AaFont *f16 = app_font_rubik_16();
  int asc16 = f16 ? aa_font_get_ascent(f16) : 12;

  int y_plot_max = s_y_ideals[0];
  int y_tgt_max  = s_y_ideals[1];
  int y_tgt_min  = s_y_ideals[2];
  int y_plot_min = s_y_ideals[3];

  int x_left  = s_plot_x0;
  int x_mid   = s_plot_x0 + (s_plot_w - 1) / 2;
  int x_right = s_plot_x0 + s_plot_w - 1;
  int xy = y_plot_min - (asc16 / 2);
  int lw = (int)s_x_left_w;
  int mw = (int)s_x_mid_w;
  int lx = s_plot_x0 - 2;
  int mx = x_mid + 1 - mw / 2;

  // 1. True background: giant watermark BG + stocky arrow (behind all grid/target/curve elements)
  if (s_hero_showing_reading && s_wm_font) {
    int asc = aa_font_get_ascent(s_wm_font);
    aa_font_draw_text_solid(ctx, layer, s_wm_font, s_hero_text,
                            GRect(s_wm_x, s_wm_y, s_wm_w + 4, asc + 4),
                            GTextAlignmentLeft, t->wm_color, t->bg);
    if (s_wm_has_arrow) {
      draw_stocky_arrow(ctx, s_wm_arrow_cx, s_wm_arrow_cy, s_wm_arrow_trend, t->wm_color, s_wm_arrow_scale_pct);
    }
  }

  // 2. Uniform neutral gray 2x2 dotted gridlines on top of watermark (single FB capture)
  draw_dotted_grid_fb(ctx, layer, s_share_max, y_plot_max, y_plot_min, s_y_grid_top,
                      x_left, x_mid, x_right, lx, lw, mx, mw, xy, f16 != NULL, t->grid_color);

  // 3. Continuous solid 2px green target lines on top of watermark & grid (only when in view)
  graphics_context_set_fill_color(ctx, t->target_line);
  if (s_show_tgt_max) {
    graphics_fill_rect(ctx, GRect(s_plot_x0, y_tgt_max, s_plot_w, 2), 0, GCornerNone);
  }
  if (s_show_tgt_min) {
    graphics_fill_rect(ctx, GRect(s_plot_x0, y_tgt_min, s_plot_w, 2), 0, GCornerNone);
  }

  // 4. Thin 2px curve + r=2 dots; red strictly when outside configured Y-axis bounds
  if (!s_hide_curve_for_overlay) {
    GColor line_col = t->curve_ink;
    GColor dot_in   = t->curve_ink;
    GColor dot_off  = t->alert;

    graphics_context_set_stroke_width(ctx, 2);
    graphics_context_set_stroke_color(ctx, line_col);
    for (int i = 1; i < s_window_bins; i++) {
      if (s_cached_y[i - 1] >= 0 && s_cached_y[i] >= 0) {
        graphics_draw_line(ctx,
                           GPoint((int)s_bin_x[i - 1], (int)s_cached_y[i - 1]),
                           GPoint((int)s_bin_x[i], (int)s_cached_y[i]));
      }
    }

    for (int i = 0; i < s_window_bins; i++) {
      if (s_cached_y[i] < 0) continue;
      graphics_context_set_fill_color(ctx, s_cached_off_chart[i] ? dot_off : dot_in);
      graphics_fill_circle(ctx, GPoint((int)s_bin_x[i], (int)s_cached_y[i]), 2);
    }

    if (s_cached_live_beacon) {
      int last_i = s_window_bins - 1;
      int lx_b = (int)s_bin_x[last_i];
      int ly_b = (int)s_cached_y[last_i];
      graphics_context_set_fill_color(ctx, s_cached_off_chart[last_i] ? dot_off : dot_in);
      graphics_fill_circle(ctx, GPoint(lx_b, ly_b), 3);
      graphics_context_set_fill_color(ctx, t->bg);
      graphics_fill_circle(ctx, GPoint(lx_b, ly_b), 1);
    }
  }

  // 5 & 6. Y-axis & X-axis labels batched under a single FB capture/release
  if (f16) {
    graphics_context_set_fill_color(ctx, t->bg);
    for (int i = 0; i < 4; i++) {
      if (!s_y_label_show[i]) continue;
      graphics_fill_rect(ctx, GRect((int)s_y_label_x[i] - 1, (int)s_y_label_y[i] - 1,
                                    (int)s_y_label_w[i] + 2, asc16 + 2), 0, GCornerNone);
    }
    GBitmap *fb = graphics_capture_frame_buffer(ctx);
    if (fb) {
      GRect fb_bounds = gbitmap_get_bounds(fb);
      for (int i = 0; i < 4; i++) {
        if (!s_y_label_show[i]) continue;
        AaFont *lf = s_y_label_font[i] ? s_y_label_font[i] : f16;
        aa_font_draw_text_fb_solid(fb, fb_bounds, layer, lf, s_thresh_labels[i],
                                   GRect((int)s_y_label_x[i], (int)s_y_label_y[i], (int)s_y_label_w[i] + 2, asc16 + 2),
                                   GTextAlignmentLeft, t->ink_secondary, t->bg);
      }

      // X-axis labels vertically centered on bottom X-axis (-2h, -1h; NO "0")
      aa_font_draw_text_halo_fb(fb, fb_bounds, layer, f16, s_x_left,
                                GRect(lx, xy, lw + 2, asc16 + 2),
                                GTextAlignmentLeft, t->ink_secondary, t->bg);
      aa_font_draw_text_halo_fb(fb, fb_bounds, layer, f16, s_x_mid,
                                GRect(mx, xy, mw + 2, asc16 + 2),
                                GTextAlignmentLeft, t->ink_secondary, t->bg);
      graphics_release_frame_buffer(ctx, fb);
    }
  }

  // 7. Semantic status readout (SETUP/SYNC/AUTH/NET/NONE/NO BT) with tight per-line pills
  if (!s_hero_showing_reading) {
    AaFont *f22 = app_font_rubik_22();
    if (f22 && f16) {
      int asc22 = aa_font_get_ascent(f22);
      int hw = aa_font_measure_width(f22, s_hero_text);
      int sw = aa_font_measure_width(f16, s_sub_text);
      int total_h = asc22 + 5 + asc16;
      int hy = s_plot_y0 + (s_plot_h - total_h) / 2;
      int sy = hy + asc22 + 5;
      int area_l = s_y_label_max_right + 2;
      int area_r = s_plot_x0 + s_plot_w - 2;
      if (area_l > area_r) area_l = s_plot_x0;
      int area_w = area_r - area_l;
      int h_bx = area_l + (area_w - hw) / 2 - 4;
      int s_bx = area_l + (area_w - sw) / 2 - 3;
      if (h_bx < area_l) h_bx = area_l;
      if (s_bx < area_l) s_bx = area_l;
      int h_bw = hw + 8;
      int s_bw = sw + 6;
      if (h_bx + h_bw > area_r + 2) h_bw = (area_r + 2) - h_bx;
      if (s_bx + s_bw > area_r + 2) s_bw = (area_r + 2) - s_bx;

      graphics_context_set_fill_color(ctx, t->bg);
      graphics_fill_rect(ctx, GRect(h_bx, hy - 2, h_bw, asc22 + 6), 3, GCornersAll);
      graphics_fill_rect(ctx, GRect(s_bx, sy - 4, s_bw, asc16 + 6), 3, GCornersAll);

      GColor status_col = (s_status_tone == STATUS_TONE_WARN) ? t->status_warn
                        : (s_status_tone == STATUS_TONE_ERROR) ? t->status_error
                        : t->ink_secondary;
      GBitmap *fb = graphics_capture_frame_buffer(ctx);
      if (fb) {
        GRect fb_bounds = gbitmap_get_bounds(fb);
        aa_font_draw_text_fb_solid(fb, fb_bounds, layer, f22, s_hero_text,
                                   GRect(area_l, hy, area_w, asc22 + 2),
                                   GTextAlignmentCenter, status_col, t->bg);
        aa_font_draw_text_fb_solid(fb, fb_bounds, layer, f16, s_sub_text,
                                   GRect(area_l, sy, area_w, asc16 + 2),
                                   GTextAlignmentCenter, t->ink_secondary, t->bg);
        graphics_release_frame_buffer(ctx, fb);
      }
    }
  }

  // 8. Stale elapsed age (>= 6m) or NO BT red pill (or muted SYNC... during launch refresh)
  if (s_hero_showing_reading && s_age_text[0] != '\0' && s_age_w > 0 && f16) {
    int ax = (int)s_age_x;
    int ay = (int)s_age_y;
    int aw = (int)s_age_w;
    graphics_context_set_fill_color(ctx, t->bg);
    graphics_fill_rect(ctx, GRect(ax - 2, ay - 1, aw + 4, asc16 + 2), 2, GCornersAll);
    aa_font_draw_text_solid(ctx, layer, f16, s_age_text,
                            GRect(ax, ay, aw + 2, asc16 + 2),
                            GTextAlignmentLeft, s_age_pill_muted ? t->ink_secondary : t->alert, t->bg);
  }

  fb_band_cache_capture(&s_dexcom_cache, ctx, t->bg, t->is_dark);
}

static void restore_persisted_state(int now) {
  union {
    CgmConfigV4 v4;
    CgmConfigV3 v3;
    CgmConfigV2 v2;
  } cfg_buf;
  int cfg_bytes = persist_read_data(PERSIST_KEY_CGM_CONFIG_V2, &cfg_buf, sizeof(cfg_buf.v4));
  if (cfg_bytes == (int)sizeof(CgmConfigV4) && cfg_buf.v4.magic == CGM_CONFIG_V4_MAGIC) {
    cgm_thresholds_sanitize(&s_thresholds, cfg_buf.v4.thresholds.plot_min, cfg_buf.v4.thresholds.target_min,
                            cfg_buf.v4.thresholds.target_max, cfg_buf.v4.thresholds.plot_max);
    s_window_min = cgm_sanitize_window_min((int)cfg_buf.v4.window_min);
    s_dynamic_max = (cfg_buf.v4.dynamic_max != 0);
    s_glucose_unit = cgm_sanitize_glucose_unit((int)cfg_buf.v4.glucose_unit);
  } else if (cfg_bytes == (int)sizeof(CgmConfigV3) && cfg_buf.v3.magic == CGM_CONFIG_V3_MAGIC) {
    cgm_thresholds_sanitize(&s_thresholds, cfg_buf.v3.thresholds.plot_min, cfg_buf.v3.thresholds.target_min,
                            cfg_buf.v3.thresholds.target_max, cfg_buf.v3.thresholds.plot_max);
    s_window_min = cgm_sanitize_window_min((int)cfg_buf.v3.window_min);
    s_dynamic_max = (cfg_buf.v3.dynamic_max != 0);
    s_glucose_unit = CGM_UNIT_MGDL;
    persist_cgm_config();
  } else if (cfg_bytes == (int)sizeof(CgmConfigV2) && cfg_buf.v2.magic == CGM_CONFIG_V2_MAGIC) {
    cgm_thresholds_sanitize(&s_thresholds, cfg_buf.v2.thresholds.plot_min, cfg_buf.v2.thresholds.target_min,
                            cfg_buf.v2.thresholds.target_max, cfg_buf.v2.thresholds.plot_max);
    s_window_min = cgm_sanitize_window_min((int)cfg_buf.v2.window_min);
    s_dynamic_max = false;
    s_glucose_unit = CGM_UNIT_MGDL;
    persist_cgm_config();
  } else {
    CgmThresholds legacy;
    if (persist_read_data(PERSIST_KEY_CGM_THRESHOLDS, &legacy, sizeof(legacy)) == (int)sizeof(legacy)) {
      cgm_thresholds_sanitize(&s_thresholds, legacy.plot_min, legacy.target_min,
                              legacy.target_max, legacy.plot_max);
      // Smart one-time migration: unchanged legacy 300 -> 240; custom values preserved
      if (s_thresholds.plot_max == 300 && s_thresholds.plot_min < CGM_DEFAULT_PLOT_MAX && s_thresholds.target_max < 240) {
        s_thresholds.plot_max = CGM_DEFAULT_PLOT_MAX;
      }
    } else {
      cgm_thresholds_sanitize(&s_thresholds, CGM_DEFAULT_PLOT_MIN, CGM_DEFAULT_TARGET_MIN,
                              CGM_DEFAULT_TARGET_MAX, CGM_DEFAULT_PLOT_MAX);
    }
    s_window_min = CGM_DEFAULT_WINDOW_MIN;
    s_dynamic_max = false;
    s_glucose_unit = CGM_UNIT_MGDL;
    persist_cgm_config();
  }

  clear_history();

  DexcomCache cache;
  if (persist_read_data(PERSIST_KEY_DEXCOM_CACHE, &cache, sizeof(cache)) == (int)sizeof(cache) &&
      cache.magic == DEXCOM_CACHE_MAGIC) {
    if (cache.status == DEXCOM_STATUS_SETUP ||
        cache.status == DEXCOM_STATUS_AUTH_ERR ||
        cache.status == DEXCOM_STATUS_NO_PLUGIN) {
      s_status = (int)cache.status;
      return;
    }
    if (cache.status == DEXCOM_STATUS_OK || cache.status == DEXCOM_STATUS_NET_ERR) {
      bool restored_any = false;
      if (cache.timestamp > 0 && cache.value >= 1) {
        int64_t age64 = (int64_t)now - (int64_t)cache.timestamp;
        if (age64 >= -60 && age64 < DEXCOM_PLOT_TTL_SEC) {
          s_value = (cache.value > 1000) ? 1000 : (int)cache.value;
          s_trend = (int)cache.trend;
          s_timestamp = (int)cache.timestamp;
          s_has_valid_reading = true;
          restored_any = true;
        }
      }
      int32_t anchor_src = (cache.history_anchor_ts > 0) ? cache.history_anchor_ts : cache.timestamp;
      if (anchor_src > 0 && (cache.history_anchor_ts > 0 || (cache.timestamp > 0 && cache.value >= 1))) {
        int64_t anchor_age64 = (int64_t)now - (int64_t)anchor_src;
        if (anchor_age64 >= -60 && anchor_age64 < DEXCOM_PLOT_TTL_SEC) {
          s_history_anchor_ts = (int)anchor_src;
          memcpy(s_history, cache.history, sizeof(s_history));
          restored_any = true;
        }
      }
      if (restored_any) {
        s_status = (int)cache.status;
        s_last_persisted_ts = (cache.status == DEXCOM_STATUS_OK && s_has_valid_reading) ? (int)cache.timestamp : 0;
      }
    }
  }
}

void dexcom_layer_init(Layer *window_layer) {
  clear_launch_refresh();
  s_value = 0;
  s_trend = 0;
  s_timestamp = 0;
  s_status = DEXCOM_STATUS_SYNC;
  s_has_valid_reading = false;
  s_bt_connected = connection_service_peek_pebble_app_connection();
  s_cache_dirty = false;
  s_last_persisted_ts = 0;
  s_hero_showing_reading = false;
  s_hide_curve_for_overlay = false;
  s_age_pill_muted = false;
  s_wm_font = NULL;
  s_dynamic_max = false;
  s_glucose_unit = CGM_UNIT_MGDL;
  s_dexcom_y0 = LAYOUT_DEXCOM_FRAME.origin.y;
  s_plot_y0 = LAYOUT_PLOT_Y0;
  s_plot_h = LAYOUT_PLOT_H;
  s_plot_x0_centered = LAYOUT_PLOT_X0_CENTERED;
  s_plot_w_centered = LAYOUT_PLOT_W_CENTERED;
  s_plot_x0_outside = LAYOUT_PLOT_X0_OUTSIDE;
  s_plot_w_outside = LAYOUT_PLOT_W_OUTSIDE;
  s_is_compact = false;
  s_plot_x0 = s_plot_x0_centered;
  s_plot_w = s_plot_w_centered;
  s_use_outside_y = false;
  s_wm_arrow_scale_pct = LAYOUT_HERO_LG_SCALE;
  for (int i = 0; i < 4; i++) {
    s_y_label_font[i] = NULL;
  }
  s_effective_plot_max = CGM_DEFAULT_PLOT_MAX;

  int now = (int)time(NULL);
  fb_band_cache_init(&s_dexcom_cache, LAYOUT_DEXCOM_FRAME.origin.y, LAYOUT_DEXCOM_FRAME.size.h);
  restore_persisted_state(now);
  if (cgm_launch_refresh_mode(s_status, s_has_valid_reading, s_timestamp, now, s_bt_connected) !=
      CGM_LAUNCH_REFRESH_NONE) {
    s_launch_refresh_timer = app_timer_register(DEXCOM_LAUNCH_REFRESH_TIMEOUT_MS, launch_refresh_timer_cb, NULL);
    s_launch_refreshing = (s_launch_refresh_timer != NULL);
  }
  recompute_bin_x();
  recompute_plot_points(now);
  update_hero_layout(now);

  s_dexcom_layer = layer_create(LAYOUT_DEXCOM_FRAME);
  layer_set_update_proc(s_dexcom_layer, dexcom_update_proc);
  layer_add_child(window_layer, s_dexcom_layer);
  sync_time_stripe(now);
}

void dexcom_layer_deinit(void) {
  clear_launch_refresh();
  int now = (int)time(NULL);
  if (s_cache_dirty &&
      (s_status == DEXCOM_STATUS_OK || s_status == DEXCOM_STATUS_NET_ERR)) {
    if (is_hero_reading_fresh(now) || is_plot_cache_fresh(now)) {
      persist_dexcom_cache(now);
    } else if (s_status == DEXCOM_STATUS_NET_ERR && persist_exists(PERSIST_KEY_DEXCOM_CACHE)) {
      persist_delete(PERSIST_KEY_DEXCOM_CACHE);
      s_cache_dirty = false;
      s_last_persisted_ts = 0;
    }
  }
  fb_band_cache_deinit(&s_dexcom_cache);
  if (s_dexcom_layer) {
    layer_destroy(s_dexcom_layer);
    s_dexcom_layer = NULL;
  }
  s_wm_font = NULL;
}

bool dexcom_layer_update_data(int value, int trend, int timestamp, const uint16_t *history, size_t len) {
  return dexcom_layer_update_data_ex(value, trend, timestamp, history, len, false);
}

bool dexcom_layer_update_data_ex(int value, int trend, int timestamp, const uint16_t *history, size_t len, bool is_delta_history) {
  if (value < 1 || timestamp <= 0) {
    return false;
  }
  if (value > 1000) {
    value = 1000;
  }

  int now = (int)time(NULL);
  bool has_full_history = (history != NULL && len > 0 && !is_delta_history);
  bool has_delta_history = (history != NULL && len > 0 && is_delta_history);

  int next_anchor = 0;
  if (!cgm_compute_next_anchor(timestamp, now, &next_anchor)) {
    return false;
  }
  uint16_t next_history[CGM_MAX_HISTORY_LEN];

  if (has_full_history) {
    for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
      next_history[i] = CGM_MISSING_VALUE;
    }
    size_t count = (len > CGM_MAX_HISTORY_LEN) ? CGM_MAX_HISTORY_LEN : len;
    memcpy(next_history + (CGM_MAX_HISTORY_LEN - count),
           history,
           count * sizeof(uint16_t));
  } else {
    if (s_has_valid_reading && s_timestamp > 0 &&
        ((int64_t)s_timestamp - (int64_t)now) <= 60 &&
        timestamp < s_timestamp) {
      return false;
    }
    if (s_has_valid_reading && s_timestamp == timestamp && s_history_anchor_ts > 0) {
      memcpy(next_history, s_history, sizeof(next_history));
      next_anchor = s_history_anchor_ts;
    } else if (has_delta_history) {
      memcpy(next_history, s_history, sizeof(next_history));
      cgm_apply_delta_history(next_history, s_history_anchor_ts, next_anchor, timestamp, history, len);
    } else {
      memcpy(next_history, s_history, sizeof(next_history));
      cgm_append_delta_reading(next_history, s_history_anchor_ts, next_anchor, timestamp, value);
    }
  }

  bool was_launch = clear_launch_refresh();
  bool unchanged = s_has_valid_reading &&
                   s_status == DEXCOM_STATUS_OK &&
                   s_value == value &&
                   s_trend == trend &&
                   s_timestamp == timestamp &&
                   s_history_anchor_ts == next_anchor &&
                   memcmp(s_history, next_history, sizeof(s_history)) == 0;
  if (unchanged) {
    if (was_launch) {
      recompute_plot_points(now);
      update_hero_layout(now);
      sync_time_stripe(now);
      dexcom_layer_mark_dirty();
    }
    return true;
  }

  s_value = value;
  s_trend = trend;
  s_timestamp = timestamp;
  s_history_anchor_ts = next_anchor;
  s_status = DEXCOM_STATUS_OK;
  s_has_valid_reading = true;
  memcpy(s_history, next_history, sizeof(s_history));
  s_cache_dirty = true;

  if (now < s_last_persisted_ts) {
    s_last_persisted_ts = now;
  }
  if (s_last_persisted_ts == 0 || (now - s_last_persisted_ts) >= DEXCOM_PERSIST_CHECKPOINT_S) {
    persist_dexcom_cache(now);
  }

  recompute_plot_points(now);
  update_hero_layout(now);
  sync_time_stripe(now);
  dexcom_layer_mark_dirty();
  return true;
}

void dexcom_layer_apply_config(bool has_thresh, int32_t plot_min, int32_t target_min, int32_t target_max, int32_t plot_max,
                               bool has_win, int window_min, bool has_dyn, bool dynamic_max,
                               bool has_unit, uint8_t glucose_unit) {
  bool changed_thresh = false;
  bool changed_win = false;
  bool changed_dyn = false;
  bool changed_unit = false;

  if (has_thresh && cgm_thresholds_valid(plot_min, target_min, target_max, plot_max)) {
    if (s_thresholds.plot_min != plot_min ||
        s_thresholds.target_min != target_min ||
        s_thresholds.target_max != target_max ||
        s_thresholds.plot_max != plot_max) {
      s_thresholds.plot_min = plot_min;
      s_thresholds.target_min = target_min;
      s_thresholds.target_max = target_max;
      s_thresholds.plot_max = plot_max;
      changed_thresh = true;
    }
  }
  if (has_win) {
    int sanitized = cgm_sanitize_window_min(window_min);
    if (s_window_min != sanitized) {
      s_window_min = sanitized;
      changed_win = true;
    }
  }
  if (has_dyn && s_dynamic_max != dynamic_max) {
    s_dynamic_max = dynamic_max;
    changed_dyn = true;
  }
  if (has_unit) {
    uint8_t sanitized_unit = cgm_sanitize_glucose_unit((int)glucose_unit);
    if (s_glucose_unit != sanitized_unit) {
      s_glucose_unit = sanitized_unit;
      changed_unit = true;
    }
  }

  if (!changed_thresh && !changed_win && !changed_dyn && !changed_unit) {
    return;
  }

  int now = (int)time(NULL);
  persist_cgm_config();
  if (changed_win) {
    recompute_bin_x();
  }
  recompute_plot_points(now);
  update_hero_layout(now);
  sync_time_stripe(now);
  dexcom_layer_mark_dirty();
}

void dexcom_layer_set_thresholds(int32_t plot_min, int32_t target_min, int32_t target_max, int32_t plot_max) {
  dexcom_layer_apply_config(true, plot_min, target_min, target_max, plot_max, false, 0, false, false, false, 0);
}

void dexcom_layer_set_window_min(int window_min) {
  dexcom_layer_apply_config(false, 0, 0, 0, 0, true, window_min, false, false, false, 0);
}

void dexcom_layer_set_dynamic_max(bool enabled) {
  dexcom_layer_apply_config(false, 0, 0, 0, 0, false, 0, true, enabled, false, 0);
}

void dexcom_layer_set_glucose_unit(uint8_t unit) {
  dexcom_layer_apply_config(false, 0, 0, 0, 0, false, 0, false, false, true, unit);
}

void dexcom_layer_set_status(int status) {
  bool was_launch = clear_launch_refresh();
  int prev_status = s_status;
  bool cleared = false;
  if (status == DEXCOM_STATUS_SETUP ||
      status == DEXCOM_STATUS_AUTH_ERR ||
      status == DEXCOM_STATUS_NO_PLUGIN) {
    if (s_has_valid_reading || s_history_anchor_ts > 0) {
      s_has_valid_reading = false;
      s_timestamp = 0;
      s_value = 0;
      s_trend = 0;
      clear_history();
      cleared = true;
    }
    s_cache_dirty = false;
    persist_dexcom_status_marker(status);
  } else if (status == DEXCOM_STATUS_NONE) {
    if (s_has_valid_reading || s_history_anchor_ts > 0) {
      s_has_valid_reading = false;
      s_timestamp = 0;
      s_value = 0;
      s_trend = 0;
      clear_history();
      cleared = true;
    }
    s_cache_dirty = false;
    if (persist_exists(PERSIST_KEY_DEXCOM_CACHE)) {
      persist_delete(PERSIST_KEY_DEXCOM_CACHE);
    }
    s_last_persisted_ts = 0;
  } else if (status == DEXCOM_STATUS_NET_ERR) {
    if (s_has_valid_reading || s_history_anchor_ts > 0) {
      if (prev_status != status) {
        s_cache_dirty = true;
      }
    } else {
      s_cache_dirty = false;
      if (persist_exists(PERSIST_KEY_DEXCOM_CACHE)) {
        persist_delete(PERSIST_KEY_DEXCOM_CACHE);
      }
      s_last_persisted_ts = 0;
    }
  }

  if (prev_status == status && !cleared && !was_launch) {
    return;
  }
  int now = (int)time(NULL);
  s_status = status;
  if (status == DEXCOM_STATUS_NET_ERR &&
      (prev_status != status) &&
      (s_has_valid_reading || s_history_anchor_ts > 0) &&
      (prev_status != DEXCOM_STATUS_OK || s_last_persisted_ts == 0)) {
    if (is_hero_reading_fresh(now) || is_plot_cache_fresh(now)) {
      persist_dexcom_cache(now);
    } else {
      s_cache_dirty = false;
      if (persist_exists(PERSIST_KEY_DEXCOM_CACHE)) {
        persist_delete(PERSIST_KEY_DEXCOM_CACHE);
      }
      s_last_persisted_ts = 0;
    }
  }
  recompute_plot_points(now);
  update_hero_layout(now);
  sync_time_stripe(now);
  dexcom_layer_mark_dirty();
}

void dexcom_layer_set_bt_connected(bool connected) {
  bool was_launch = (!connected) ? clear_launch_refresh() : false;
  if (s_bt_connected == connected && !was_launch) {
    return;
  }
  int now = (int)time(NULL);
  s_bt_connected = connected;
  recompute_plot_points(now);
  update_hero_layout(now);
  sync_time_stripe(now);
  dexcom_layer_mark_dirty();
}

void dexcom_layer_update_age(int now) {
  bool dirty = false;
  bool recomputed = false;
  bool was_showing = s_hero_showing_reading;
  bool had_arrow = s_wm_has_arrow;
  char next_age[16];
  next_age[0] = '\0';

  if (s_history_anchor_ts > 0) {
    bool plot_fresh = is_plot_cache_fresh(now);
    int next_shift = plot_fresh ? cgm_compute_display_shift(s_history_anchor_ts, s_timestamp, now) : -1;
    if (next_shift != s_last_shift_bins || (s_has_any_plot_point && !plot_fresh)) {
      recompute_plot_points(now);
      update_hero_layout(now);
      recomputed = true;
      dirty = true;
    }
  }

  if (was_showing &&
      (!is_hero_reading_fresh(now) ||
       active_launch_refresh_mode(now) == CGM_LAUNCH_REFRESH_OVERLAY)) {
    if (!recomputed) {
      recompute_plot_points(now);
      update_hero_layout(now);
    }
    sync_time_stripe(now);
    dirty = true;
  } else if (s_hero_showing_reading) {
    bool trend_expired = had_arrow && (get_effective_trend(now) == 0);
    if (trend_expired) {
      if (!recomputed) {
        recompute_plot_points(now);
        update_hero_layout(now);
      }
      sync_time_stripe(now);
      dirty = true;
    } else if (s_bt_connected) {
      if (active_launch_refresh_mode(now) != CGM_LAUNCH_REFRESH_QUIET_PILL) {
        cgm_format_dexcom_age(s_timestamp, now, next_age, sizeof(next_age));
        if (strcmp(s_age_text, next_age) != 0) {
          update_hero_layout(now);
          dirty = true;
        }
      }
    } else {
      char age_part[8];
      cgm_format_dexcom_age(s_timestamp, now, age_part, sizeof(age_part));
      if (age_part[0] != '\0') {
        snprintf(next_age, sizeof(next_age), "NO BT %s", age_part);
      } else {
        snprintf(next_age, sizeof(next_age), "NO BT");
      }
      if (strcmp(s_age_text, next_age) != 0) {
        update_hero_layout(now);
        dirty = true;
      }
    }
  }

  if (dirty) {
    dexcom_layer_mark_dirty();
  }
}

void dexcom_layer_set_compact_layout(GRect frame, int plot_x0_c, int plot_w_c, int plot_x0_o, int plot_w_o,
                                     int plot_y0, int plot_h, bool compact) {
  bool frame_changed = false;
  bool metrics_changed = (s_dexcom_y0 != frame.origin.y) ||
                         (s_plot_x0_centered != plot_x0_c) ||
                         (s_plot_w_centered != plot_w_c) ||
                         (s_plot_x0_outside != plot_x0_o) ||
                         (s_plot_w_outside != plot_w_o) ||
                         (s_plot_y0 != plot_y0) ||
                         (s_plot_h != plot_h) ||
                         (s_is_compact != compact);

  fb_band_cache_set_bypass(&s_dexcom_cache, compact);

  if (s_dexcom_layer) {
    GRect cur = layer_get_frame(s_dexcom_layer);
    if (!grect_equal(&cur, &frame)) {
      layer_set_frame(s_dexcom_layer, frame);
      frame_changed = true;
    }
  }

  if (metrics_changed) {
    s_dexcom_y0 = frame.origin.y;
    s_plot_x0_centered = plot_x0_c;
    s_plot_w_centered = plot_w_c;
    s_plot_x0_outside = plot_x0_o;
    s_plot_w_outside = plot_w_o;
    s_plot_y0 = plot_y0;
    s_plot_h = plot_h;
    s_is_compact = compact;
    s_plot_x0 = s_use_outside_y ? s_plot_x0_outside : s_plot_x0_centered;
    s_plot_w = s_use_outside_y ? s_plot_w_outside : s_plot_w_centered;

    int now = (int)time(NULL);
    recompute_bin_x();
    recompute_plot_points(now);
    update_hero_layout(now);
    sync_time_stripe(now);
  }

  if (frame_changed || metrics_changed) {
    dexcom_layer_mark_dirty();
  }
}

void dexcom_layer_mark_dirty(void) {
  fb_band_cache_invalidate(&s_dexcom_cache);
  if (s_dexcom_layer) {
    layer_mark_dirty(s_dexcom_layer);
  }
}

int dexcom_layer_get_last_timestamp(void) {
  return s_timestamp;
}

int dexcom_layer_get_delta_timestamp(void) {
  bool status_ok = (s_status == DEXCOM_STATUS_OK || s_status == DEXCOM_STATUS_NET_ERR);
  if (!s_has_valid_reading || s_history_anchor_ts <= 0 || !status_ok || s_timestamp <= 0) {
    return 0;
  }
  int64_t now = (int64_t)time(NULL);
  if (((int64_t)s_timestamp - now) > 60 || ((int64_t)s_history_anchor_ts - now) > 60) {
    return 0;
  }
  return s_timestamp;
}

int dexcom_layer_get_status(void) {
  return s_status;
}

static int clinical_state_at(int now) {
  if (active_launch_refresh_mode(now) == CGM_LAUNCH_REFRESH_OVERLAY) {
    return CLINICAL_STRIPE_NONE;
  }
  if (s_status != DEXCOM_STATUS_OK || !is_hero_reading_fresh(now)) {
    return CLINICAL_STRIPE_NONE;
  }
  return cgm_clinical_state_unit(s_value, get_effective_trend(now), s_thresholds.target_min, s_thresholds.target_max,
                                 s_glucose_unit);
}

int dexcom_layer_get_clinical_state(void) {
  return clinical_state_at((int)time(NULL));
}
