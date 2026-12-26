#include <pebble.h>
#include <string.h>
#include "dexcom_layer.h"
#include "cgm_plot_math.h"
#include "fonts.h"
#include "theme.h"
#include "time_layer.h"
#include "fb_band_cache.h"

// Plot geometry local to LAYOUT_DEXCOM_FRAME = GRect(0, 134, 260, 96)
#define PLOT_X0                      38
#define PLOT_W                       184
#define PLOT_Y0                      CGM_PLOT_Y0  // 4 local (138 screen)
#define PLOT_H                       CGM_PLOT_H   // 73px (138..210 screen)
#define PLOT_Y_MAX                   CGM_PLOT_Y_MAX

// Cache versioning, TTLs, and flash checkpoint interval
#define CGM_CONFIG_V2_MAGIC          0x54485232u
#define CGM_CONFIG_V3_MAGIC          0x54485233u
#define DEXCOM_CACHE_MAGIC           0x44584333u
#define DEXCOM_HERO_TTL_SEC          3600   // 1h hero reading & trend arrow TTL
#define DEXCOM_PLOT_TTL_SEC          21600  // 6h max plot window TTL
#define DEXCOM_PERSIST_CHECKPOINT_S  10800  // 3h background flash checkpoint (full flush on deinit)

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

_Static_assert(sizeof(CgmConfigV2) == 24, "Unexpected CgmConfigV2 size");
_Static_assert(sizeof(CgmConfigV3) == 28, "Unexpected CgmConfigV3 size");
_Static_assert(sizeof(CgmConfigV3) <= 256, "CgmConfigV3 exceeds Pebble 256B persist limit");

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
static int32_t s_effective_plot_max = CGM_DEFAULT_PLOT_MAX;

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
static uint16_t s_history[CGM_MAX_HISTORY_LEN];

// Cached hero / watermark layout state
static char s_hero_text[16] = "SYNC";
static char s_sub_text[16] = "WAIT";
static char s_age_text[16] = "";
static bool s_hero_showing_reading = false;
static uint8_t s_status_tone = STATUS_TONE_MUTED;
static AaFont *s_wm_font = NULL;
static int s_wm_x = 0;
static int s_wm_y = 0;
static int s_wm_w = 0;
static bool s_wm_has_arrow = false;
static int s_wm_arrow_trend = 0;
static int s_wm_arrow_cx = 0;
static int s_wm_arrow_cy = 0;

// Cached plot coordinates & labels (computed outside update_proc)
static int s_y_ideals[4];
static char s_thresh_labels[4][8];
static bool s_y_label_show[4];
static bool s_show_tgt_max = true;
static bool s_show_tgt_min = true;
static bool s_share_max = false;
static int s_y_grid_top = PLOT_Y0;
static int16_t s_y_label_x[4];
static int16_t s_y_label_y[4];
static int16_t s_y_label_w[4];
static int s_y_label_max_right = PLOT_X0 + 16;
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

static void persist_cgm_config(void) {
  CgmConfigV3 cfg = {
    .magic = CGM_CONFIG_V3_MAGIC,
    .thresholds = s_thresholds,
    .window_min = (int32_t)s_window_min,
    .dynamic_max = s_dynamic_max ? 1u : 0u,
    .reserved = { 0, 0, 0 }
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

static void recompute_bin_x(void) {
  s_window_bins = s_window_min / 5;
  if (s_window_bins < 6) s_window_bins = 6;
  if (s_window_bins > CGM_MAX_HISTORY_LEN) s_window_bins = CGM_MAX_HISTORY_LEN;

  int denom = s_window_bins - 1;
  for (int i = 0; i < s_window_bins; i++) {
    s_bin_x[i] = (uint8_t)(PLOT_X0 + 2 + ((PLOT_W - 5) * i) / denom);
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
    s_y_ideals[i] = cgm_map_y((int)vals[i], s_thresholds.plot_min, s_effective_plot_max, PLOT_Y0, PLOT_H);
    snprintf(s_thresh_labels[i], sizeof(s_thresh_labels[i]), "%d", (int)vals[i]);
  }

  AaFont *f16 = app_font_rubik_16();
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
                           ((s_effective_plot_max == s_thresholds.target_max) || ((y_tgt_max - y_plot_max) < 2));
  bool share_max_tgt_min = s_show_tgt_min &&
                           ((s_effective_plot_max == s_thresholds.target_min) || ((y_tgt_min - y_plot_max) < 2));
  s_share_max = share_max_tgt_max || share_max_tgt_min;
  s_y_grid_top = share_max_tgt_max ? y_tgt_max : (share_max_tgt_min ? y_tgt_min : y_plot_max);

  int x_label_y = y_plot_min - (asc16 / 2);
  int max_y_bottom = x_label_y - asc16;
  if (max_y_bottom < 0) max_y_bottom = 0;

  // Place visible target labels first with strict top-to-bottom ordering (never overlap or invert)
  int ly1 = y_tgt_max - (asc16 / 2);
  int ly2 = y_tgt_min - (asc16 / 2);
  if (ly1 < 0) ly1 = 0;
  if (ly1 > max_y_bottom) ly1 = max_y_bottom;
  if (ly2 < 0) ly2 = 0;
  if (ly2 > max_y_bottom) ly2 = max_y_bottom;
  if (s_show_tgt_max && s_show_tgt_min && (ly2 - ly1) < (asc16 + 2)) {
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
  s_y_label_show[2] = s_show_tgt_min;
  // Suppress plot_min label so it never collides with the left X-axis time label at the bottom-left corner
  s_y_label_show[3] = false;

  const int ys[4] = { ly0, ly1, ly2, 0 };
  int y_axis_cx = PLOT_X0 + 1;
  int max_right = PLOT_X0;
  for (int i = 0; i < 4; i++) {
    if (!s_y_label_show[i]) {
      s_y_label_w[i] = 0;
      continue;
    }
    int tw = f16 ? aa_font_measure_width(f16, s_thresh_labels[i]) : 32;
    int tx = y_axis_cx - tw / 2;
    s_y_label_x[i] = (int16_t)tx;
    s_y_label_y[i] = (int16_t)ys[i];
    s_y_label_w[i] = (int16_t)tw;
    if (tx + tw > max_right) {
      max_right = tx + tw;
    }
  }
  s_y_label_max_right = (max_right > PLOT_X0) ? max_right : (PLOT_X0 + 16);
}

static void recompute_plot_points(int now) {
  if (!is_plot_cache_fresh(now)) {
    s_last_shift_bins = -1;
    s_effective_plot_max = cgm_compute_effective_plot_max(
      NULL, s_window_bins, s_thresholds.plot_min, s_thresholds.target_max, s_thresholds.plot_max, s_dynamic_max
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

  s_effective_plot_max = cgm_compute_effective_plot_max(
    shifted, s_window_bins, s_thresholds.plot_min, s_thresholds.target_max, s_thresholds.plot_max, s_dynamic_max
  );
  recompute_plot_thresholds();

  int start_idx = CGM_MAX_HISTORY_LEN - s_window_bins;
  bool any_pt = false;
  for (int i = 0; i < s_window_bins; i++) {
    uint16_t v = shifted[start_idx + i];
    if (cgm_is_valid_bin(v)) {
      int iv = (int)v;
      s_cached_y[i] = (int16_t)cgm_map_y(iv, s_thresholds.plot_min, s_effective_plot_max, PLOT_Y0, PLOT_H);
      // Red strictly when off the configured Y-axis (< plot_min or > plot_max)
      s_cached_off_chart[i] = ((int32_t)iv > s_thresholds.plot_max || (int32_t)iv < s_thresholds.plot_min) ? 1 : 0;
      any_pt = true;
    } else {
      s_cached_y[i] = -1;
      s_cached_off_chart[i] = 0;
    }
  }
  s_has_any_plot_point = any_pt;

  s_cached_live_beacon = (s_status == DEXCOM_STATUS_OK) &&
                         s_bt_connected &&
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
  } else if (s_status == DEXCOM_STATUS_OK) {
    if (is_hero_reading_fresh(now)) {
      show_reading = true;
      cgm_format_dexcom_age(s_timestamp, now, s_age_text, sizeof(s_age_text));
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
    cgm_format_dexcom_value(s_value, val_buf, sizeof(val_buf));
    if (eff_trend >= 1 && eff_trend <= 7) {
      snprintf(s_hero_text, sizeof(s_hero_text), "%s", val_buf);
      s_wm_has_arrow = true;
      s_wm_arrow_trend = eff_trend;
    } else {
      snprintf(s_hero_text, sizeof(s_hero_text), "%s?", val_buf);
    }

    AaFont *f62 = app_font_rubik_62();
    AaFont *f16 = app_font_rubik_16();
    int asc16 = f16 ? aa_font_get_ascent(f16) : 12;
    int x_label_y = PLOT_Y_MAX - (asc16 / 2);

    bool is_double = (s_wm_arrow_trend == 1 || s_wm_arrow_trend == 7);
    int arrow_w = s_wm_has_arrow ? (is_double ? 36 : 32) : 0;

    int safe_wm_left = s_y_label_max_right + 3;
    int safe_wm_right = PLOT_X0 + PLOT_W - 3;
    int avail_wm_w = safe_wm_right - safe_wm_left;

    // Use giant 62px when all digits exist and fit clear of Y-axis labels; lazily load 44px for LOW/HIGH or wide combos
    bool can_use_62 = (f62 != NULL) && (s_value > 39 && s_value < 401);
    AaFont *chosen = NULL;
    if (can_use_62) {
      int w62 = aa_font_measure_width(f62, s_hero_text);
      int gap62 = s_wm_has_arrow ? ((w62 + 6 + arrow_w <= avail_wm_w) ? 6 : 4) : 0;
      if (w62 + gap62 + arrow_w <= avail_wm_w) {
        chosen = f62;
      }
    }
    if (!chosen) {
      AaFont *f44 = app_font_rubik_44();
      chosen = f44 ? f44 : f62;
    }
    if (chosen) {
      s_wm_font = chosen;
      int bw = aa_font_measure_width(chosen, s_hero_text);
      int asc = aa_font_get_ascent(chosen);
      int gap = s_wm_has_arrow ? ((bw + 6 + arrow_w <= avail_wm_w - 4) ? 6 : 4) : 0;
      int total_w = bw + gap + arrow_w;
      int wm_x = PLOT_X0 + (PLOT_W - total_w) / 2;
      if (wm_x < safe_wm_left) wm_x = safe_wm_left;
      if (wm_x + total_w > safe_wm_right) wm_x = safe_wm_right - total_w;
      if (wm_x < safe_wm_left) wm_x = safe_wm_left;
      int wm_y = PLOT_Y0 + (PLOT_H - asc) / 2;
      if (wm_y + asc > x_label_y - 2) wm_y = x_label_y - 2 - asc;

      s_wm_w = bw;
      s_wm_x = wm_x;
      s_wm_y = wm_y;
      s_wm_arrow_cx = s_wm_x + bw + gap + arrow_w / 2;
      bool show_age_pill = (s_age_text[0] != '\0');
      s_wm_arrow_cy = s_wm_y + asc / 2;
      s_age_w = 0;

      if (show_age_pill && f16) {
        int aw = aa_font_measure_width(f16, s_age_text);
        int ax = PLOT_X0 + PLOT_W - aw - 7;
        int y_ref = s_show_tgt_min ? s_y_ideals[2] : PLOT_Y_MAX;
        int ay = y_ref - asc16 - 4;
        if (ay < PLOT_Y0 + 2) ay = PLOT_Y0 + 2;

        // Pill rect including 2px/1px padding
        int p_l = ax - 2, p_r = ax + aw + 2;
        int p_t = ay - 1, p_b = ay + asc16 + 1;

        // First try shifting arrow up above preferred pill slot (classic 262 ↗ 8M look)
        if (s_wm_has_arrow) {
          int arrow_cy_up = s_wm_y + asc / 2 - 10;
          if (arrow_cy_up - 16 < PLOT_Y0) arrow_cy_up = PLOT_Y0 + 16;
          s_wm_arrow_cy = arrow_cy_up;
        }

        // Check if preferred pill slot collides with watermark text or arrow
        bool hit_text = (p_l < s_wm_x + s_wm_w + 2) && (p_r > s_wm_x - 2) &&
                        (p_t < s_wm_y + asc + 1) && (p_b > s_wm_y - 1);
        int arr_half_w = arrow_w / 2;
        bool hit_arrow = s_wm_has_arrow &&
                         (p_l < s_wm_arrow_cx + arr_half_w) && (p_r > s_wm_arrow_cx - arr_half_w) &&
                         (p_t < s_wm_arrow_cy + 16) && (p_b > s_wm_arrow_cy - 16);

        if (hit_text || hit_arrow) {
          // Option A: shift watermark text cleanly above pill (e.g. HIGH ↑↑ + NO BT at default bounds)
          int shifted_wm_y = p_t - 2 - asc;
          if (shifted_wm_y >= PLOT_Y0 && !hit_arrow) {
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
                                    (ay_below - 1 < arrow_cy_center + 16) && (ay_below + asc16 + 1 > arrow_cy_center - 16);
            if (below_fits && !below_hits_text && !below_hits_arrow) {
              ay = ay_below;
              s_wm_arrow_cy = arrow_cy_center;
            } else {
              // Option C: bottom-right slot clear of X-axis labels; nudge watermark up if space allows
              int ay_bot = x_label_y - 3 - asc16;
              if (ay_bot < PLOT_Y0 + 2) ay_bot = PLOT_Y0 + 2;
              int shifted_bot_wm_y = (ay_bot - 1) - 2 - asc;
              ay = ay_bot;
              if (shifted_bot_wm_y >= PLOT_Y0) {
                bool bot_hits_text = (p_l < s_wm_x + s_wm_w + 2) && (p_r > s_wm_x - 2) &&
                                     (ay_bot - 1 < s_wm_y + asc + 1) && (ay_bot + asc16 + 1 > s_wm_y - 1);
                bool bot_hits_arrow = s_wm_has_arrow &&
                                      (p_l < s_wm_arrow_cx + arr_half_w) && (p_r > s_wm_arrow_cx - arr_half_w) &&
                                      (ay_bot - 1 < arrow_cy_center + 16) && (ay_bot + asc16 + 1 > arrow_cy_center - 16);
                if (bot_hits_text || bot_hits_arrow) {
                  s_wm_y = shifted_bot_wm_y;
                }
              }
              s_wm_arrow_cy = s_wm_y + asc / 2;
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

static void sync_time_stripe(void) {
  time_layer_set_stripe_state(dexcom_layer_get_clinical_state());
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

static void draw_stocky_arrow(GContext *ctx, int cx, int cy, int trend, GColor color) {
  graphics_context_set_fill_color(ctx, color);

  if (trend == 1 || trend == 7) {
    GPoint *pts = (trend == 1) ? s_arrow_dbl_up_pts : s_arrow_dbl_down_pts;
    GPath p_left = {
      .num_points = 7,
      .points = pts,
      .rotation = 0,
      .offset = GPoint(cx - 9, cy),
    };
    gpath_draw_filled(ctx, &p_left);
    GPath p_right = {
      .num_points = 7,
      .points = pts,
      .rotation = 0,
      .offset = GPoint(cx + 9, cy),
    };
    gpath_draw_filled(ctx, &p_right);
    return;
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
    .points = s_arrow_single_pts,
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

  int x_left  = PLOT_X0;
  int x_mid   = PLOT_X0 + (PLOT_W - 1) / 2;
  int x_right = PLOT_X0 + PLOT_W - 1;
  int xy = y_plot_min - (asc16 / 2);
  int lw = (int)s_x_left_w;
  int mw = (int)s_x_mid_w;
  int lx = PLOT_X0 - 2;
  int mx = x_mid + 1 - mw / 2;

  // 1. True background: giant watermark BG + stocky arrow (behind all grid/target/curve elements)
  if (s_hero_showing_reading && s_wm_font) {
    int asc = aa_font_get_ascent(s_wm_font);
    aa_font_draw_text_solid(ctx, layer, s_wm_font, s_hero_text,
                            GRect(s_wm_x, s_wm_y, s_wm_w + 4, asc + 4),
                            GTextAlignmentLeft, t->wm_color, t->bg);
    if (s_wm_has_arrow) {
      draw_stocky_arrow(ctx, s_wm_arrow_cx, s_wm_arrow_cy, s_wm_arrow_trend, t->wm_color);
    }
  }

  // 2. Uniform neutral gray 2x2 dotted gridlines on top of watermark (single FB capture)
  draw_dotted_grid_fb(ctx, layer, s_share_max, y_plot_max, y_plot_min, s_y_grid_top,
                      x_left, x_mid, x_right, lx, lw, mx, mw, xy, f16 != NULL, t->grid_color);

  // 3. Continuous solid 2px green target lines on top of watermark & grid (only when in view)
  graphics_context_set_fill_color(ctx, t->target_line);
  if (s_show_tgt_max) {
    graphics_fill_rect(ctx, GRect(PLOT_X0, y_tgt_max, PLOT_W, 2), 0, GCornerNone);
  }
  if (s_show_tgt_min) {
    graphics_fill_rect(ctx, GRect(PLOT_X0, y_tgt_min, PLOT_W, 2), 0, GCornerNone);
  }

  // 4. Thin 2px curve + r=2 dots; red strictly when outside configured Y-axis bounds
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

  // 5 & 6. Y-axis & X-axis labels batched under a single FB capture/release
  if (f16) {
    GBitmap *fb = graphics_capture_frame_buffer(ctx);
    if (fb) {
      GRect fb_bounds = gbitmap_get_bounds(fb);
      for (int i = 0; i < 4; i++) {
        if (!s_y_label_show[i]) continue;
        aa_font_draw_text_halo_fb(fb, fb_bounds, layer, f16, s_thresh_labels[i],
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
      int hy = PLOT_Y0 + (PLOT_H - total_h) / 2;
      int sy = hy + asc22 + 5;
      int h_bx = PLOT_X0 + (PLOT_W - hw) / 2 - 4;
      int s_bx = PLOT_X0 + (PLOT_W - sw) / 2 - 3;

      graphics_context_set_fill_color(ctx, t->bg);
      graphics_fill_rect(ctx, GRect(h_bx, hy - 2, hw + 8, asc22 + 6), 3, GCornersAll);
      graphics_fill_rect(ctx, GRect(s_bx, sy - 4, sw + 6, asc16 + 6), 3, GCornersAll);

      GColor status_col = (s_status_tone == STATUS_TONE_WARN) ? t->status_warn
                        : (s_status_tone == STATUS_TONE_ERROR) ? t->status_error
                        : t->ink_secondary;
      GBitmap *fb = graphics_capture_frame_buffer(ctx);
      if (fb) {
        GRect fb_bounds = gbitmap_get_bounds(fb);
        aa_font_draw_text_fb_solid(fb, fb_bounds, layer, f22, s_hero_text,
                                   GRect(PLOT_X0, hy, PLOT_W, asc22 + 2),
                                   GTextAlignmentCenter, status_col, t->bg);
        aa_font_draw_text_fb_solid(fb, fb_bounds, layer, f16, s_sub_text,
                                   GRect(PLOT_X0, sy, PLOT_W, asc16 + 2),
                                   GTextAlignmentCenter, t->ink_secondary, t->bg);
        graphics_release_frame_buffer(ctx, fb);
      }
    }
  }

  // 8. Stale elapsed age (>= 6m) or NO BT red pill (cached position avoids watermark/arrow collisions)
  if (s_hero_showing_reading && s_age_text[0] != '\0' && s_age_w > 0 && f16) {
    int ax = (int)s_age_x;
    int ay = (int)s_age_y;
    int aw = (int)s_age_w;
    graphics_context_set_fill_color(ctx, t->bg);
    graphics_fill_rect(ctx, GRect(ax - 2, ay - 1, aw + 4, asc16 + 2), 2, GCornersAll);
    aa_font_draw_text_solid(ctx, layer, f16, s_age_text,
                            GRect(ax, ay, aw + 2, asc16 + 2),
                            GTextAlignmentLeft, t->alert, t->bg);
  }

  fb_band_cache_capture(&s_dexcom_cache, ctx, t->bg, t->is_dark);
}

static void restore_persisted_state(int now) {
  union {
    CgmConfigV3 v3;
    CgmConfigV2 v2;
  } cfg_buf;
  int cfg_bytes = persist_read_data(PERSIST_KEY_CGM_CONFIG_V2, &cfg_buf, sizeof(cfg_buf.v3));
  if (cfg_bytes == (int)sizeof(CgmConfigV3) && cfg_buf.v3.magic == CGM_CONFIG_V3_MAGIC) {
    cgm_thresholds_sanitize(&s_thresholds, cfg_buf.v3.thresholds.plot_min, cfg_buf.v3.thresholds.target_min,
                            cfg_buf.v3.thresholds.target_max, cfg_buf.v3.thresholds.plot_max);
    s_window_min = cgm_sanitize_window_min((int)cfg_buf.v3.window_min);
    s_dynamic_max = (cfg_buf.v3.dynamic_max != 0);
  } else if (cfg_bytes == (int)sizeof(CgmConfigV2) && cfg_buf.v2.magic == CGM_CONFIG_V2_MAGIC) {
    cgm_thresholds_sanitize(&s_thresholds, cfg_buf.v2.thresholds.plot_min, cfg_buf.v2.thresholds.target_min,
                            cfg_buf.v2.thresholds.target_max, cfg_buf.v2.thresholds.plot_max);
    s_window_min = cgm_sanitize_window_min((int)cfg_buf.v2.window_min);
    s_dynamic_max = false;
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
  s_value = 0;
  s_trend = 0;
  s_timestamp = 0;
  s_status = DEXCOM_STATUS_SYNC;
  s_has_valid_reading = false;
  s_bt_connected = true;
  s_cache_dirty = false;
  s_last_persisted_ts = 0;
  s_hero_showing_reading = false;
  s_wm_font = NULL;
  s_dynamic_max = false;
  s_effective_plot_max = CGM_DEFAULT_PLOT_MAX;

  int now = (int)time(NULL);
  fb_band_cache_init(&s_dexcom_cache, LAYOUT_DEXCOM_FRAME.origin.y, LAYOUT_DEXCOM_FRAME.size.h);
  restore_persisted_state(now);
  recompute_bin_x();
  recompute_plot_points(now);
  update_hero_layout(now);

  s_dexcom_layer = layer_create(LAYOUT_DEXCOM_FRAME);
  layer_set_update_proc(s_dexcom_layer, dexcom_update_proc);
  layer_add_child(window_layer, s_dexcom_layer);
  sync_time_stripe();
}

void dexcom_layer_deinit(void) {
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

  bool unchanged = s_has_valid_reading &&
                   s_status == DEXCOM_STATUS_OK &&
                   s_value == value &&
                   s_trend == trend &&
                   s_timestamp == timestamp &&
                   s_history_anchor_ts == next_anchor &&
                   memcmp(s_history, next_history, sizeof(s_history)) == 0;
  if (unchanged) {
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
  sync_time_stripe();
  dexcom_layer_mark_dirty();
  return true;
}

void dexcom_layer_apply_config(bool has_thresh, int32_t plot_min, int32_t target_min, int32_t target_max, int32_t plot_max,
                               bool has_win, int window_min, bool has_dyn, bool dynamic_max) {
  bool changed_thresh = false;
  bool changed_win = false;
  bool changed_dyn = false;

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

  if (!changed_thresh && !changed_win && !changed_dyn) {
    return;
  }

  int now = (int)time(NULL);
  persist_cgm_config();
  if (changed_win) {
    recompute_bin_x();
  }
  recompute_plot_points(now);
  update_hero_layout(now);
  if (changed_thresh) {
    sync_time_stripe();
  }
  dexcom_layer_mark_dirty();
}

void dexcom_layer_set_thresholds(int32_t plot_min, int32_t target_min, int32_t target_max, int32_t plot_max) {
  dexcom_layer_apply_config(true, plot_min, target_min, target_max, plot_max, false, 0, false, false);
}

void dexcom_layer_set_window_min(int window_min) {
  dexcom_layer_apply_config(false, 0, 0, 0, 0, true, window_min, false, false);
}

void dexcom_layer_set_dynamic_max(bool enabled) {
  dexcom_layer_apply_config(false, 0, 0, 0, 0, false, 0, true, enabled);
}

void dexcom_layer_set_status(int status) {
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

  if (prev_status == status && !cleared) {
    return;
  }
  int now = (int)time(NULL);
  s_status = status;
  if (status == DEXCOM_STATUS_NET_ERR &&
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
  sync_time_stripe();
  dexcom_layer_mark_dirty();
}

void dexcom_layer_set_bt_connected(bool connected) {
  if (s_bt_connected == connected) {
    return;
  }
  int now = (int)time(NULL);
  s_bt_connected = connected;
  recompute_plot_points(now);
  update_hero_layout(now);
  sync_time_stripe();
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

  if (was_showing && !is_hero_reading_fresh(now)) {
    if (!recomputed) {
      recompute_plot_points(now);
      update_hero_layout(now);
    }
    sync_time_stripe();
    dirty = true;
  } else if (s_hero_showing_reading) {
    bool trend_expired = had_arrow && (get_effective_trend(now) == 0);
    if (trend_expired) {
      if (!recomputed) {
        update_hero_layout(now);
      }
      sync_time_stripe();
      dirty = true;
    } else if (s_bt_connected) {
      cgm_format_dexcom_age(s_timestamp, now, next_age, sizeof(next_age));
      if (strcmp(s_age_text, next_age) != 0) {
        update_hero_layout(now);
        dirty = true;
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

int dexcom_layer_get_clinical_state(void) {
  int now = (int)time(NULL);
  if (s_status != DEXCOM_STATUS_OK || !is_hero_reading_fresh(now)) {
    return CLINICAL_STRIPE_NONE;
  }
  return cgm_clinical_state(s_value, get_effective_trend(now), s_thresholds.target_min, s_thresholds.target_max);
}
