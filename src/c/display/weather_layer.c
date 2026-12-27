#include <pebble.h>
#include "weather_layer.h"
#include "weather_icons.h"
#include "fonts.h"
#include "layout.h"
#include "theme.h"

// 3h TTL strictly exceeds 2h low-power overnight/charging cadence + 5m30s coalescing deferral
#define WEATHER_CACHE_TTL_SEC         10800
#define WEATHER_PERSIST_CHECKPOINT_S  10800
#define WEATHER_CACHE_MAGIC           0x57544832u

#define WEATHER_ROW1_MAX_X            LAYOUT_WEATHER_ROW1_MAX_X
#define WEATHER_ROW2_MIN_X            LAYOUT_WEATHER_ROW2_MIN_X
#define WEATHER_ROW2_MAX_X            LAYOUT_WEATHER_ROW2_MAX_X

typedef struct {
  uint32_t magic;
  int32_t temp;
  int32_t icon;
  int32_t is_day;
  int32_t max_temp;
  int32_t min_temp;
  int32_t timestamp;
  int32_t status;
} WeatherCache;

static Layer *s_weather_layer = NULL;

static bool s_has_data = false;
static bool s_bt_connected = true;
static bool s_cache_dirty = false;
static int s_status = WEATHER_STATUS_SYNC;
static int s_temp = 0;
static int s_icon_code = 0;
static int s_is_day = 1;
static int s_max_temp = -999;
static int s_min_temp = -999;
static time_t s_last_fetch_time = 0;
static time_t s_last_persisted_time = 0;

// Cached render state (computed only on update, never in update_proc)
static char s_cur_buf[16] = "";
static char s_range_buf[24] = "";
static const char *s_status_str = "SYNC";
static bool s_has_range = false;

static int s_icon_cx = 25;
static int s_icon_cy = 11;
static AaFont *s_cur_font = NULL;
static AaFont *s_range_font = NULL;
static AaFont *s_status_font = NULL;
static GRect s_cur_rect;
static GRect s_range_rect;
static GRect s_status_rect;
static bool s_status_is_error = false;

static int clamp_temp_display(int t) {
  if (t < -999) return -999;
  if (t > 999) return 999;
  return t;
}

static void persist_weather_cache(time_t now) {
  WeatherCache cache = {
    .magic = WEATHER_CACHE_MAGIC,
    .temp = (int32_t)s_temp,
    .icon = (int32_t)s_icon_code,
    .is_day = (int32_t)s_is_day,
    .max_temp = (int32_t)s_max_temp,
    .min_temp = (int32_t)s_min_temp,
    .timestamp = (int32_t)s_last_fetch_time,
    .status = WEATHER_STATUS_OK
  };
  persist_write_data(PERSIST_KEY_WEATHER_CACHE, &cache, sizeof(cache));
  s_last_persisted_time = now;
  s_cache_dirty = false;
}

static void weather_recompute_layout(void) {
  AaFont *f22 = app_font_rubik_22();
  AaFont *f18 = app_font_rubik_18();
  AaFont *f16 = app_font_rubik_16();
  if (!f22 || !f18 || !f16) {
    return;
  }

  if (!s_has_data) {
    if (!s_bt_connected) {
      s_status_str = "NO BT";
      s_status_is_error = false;
    } else if (s_status == WEATHER_STATUS_NET_ERR) {
      s_status_str = "NET";
      s_status_is_error = true;
    } else if (s_status == WEATHER_STATUS_DISABLED) {
      s_status_str = "OFF";
      s_status_is_error = false;
    } else {
      s_status_str = "SYNC";
      s_status_is_error = false;
    }
    int w22 = aa_font_measure_width(f22, s_status_str);
    s_status_font = (w22 <= LAYOUT_WEATHER_STATUS_W - 12) ? f22 : f18;
    int asc = aa_font_get_ascent(s_status_font);
    s_status_rect = GRect(0, LAYOUT_WEATHER_STATUS_CY - asc / 2, LAYOUT_WEATHER_STATUS_W, asc + 4);
    return;
  }

  snprintf(s_cur_buf, sizeof(s_cur_buf), "%d\u00b0", clamp_temp_display(s_temp));

  s_icon_cx = LAYOUT_WEATHER_ICON_CX;
  s_icon_cy = LAYOUT_WEATHER_ICON_CY;
  int temp_x = LAYOUT_WEATHER_TEMP_X;
  int temp_y = LAYOUT_WEATHER_TEMP_Y;
  s_cur_font = f22;
  int cur_w = aa_font_measure_width(f22, s_cur_buf);

  if (temp_x + cur_w > WEATHER_ROW1_MAX_X) {
    s_icon_cx = LAYOUT_WEATHER_ICON_FB_CX;
    temp_x = LAYOUT_WEATHER_TEMP_FB_X;
    if (temp_x + cur_w > WEATHER_ROW1_MAX_X) {
      s_cur_font = f18;
      cur_w = aa_font_measure_width(f18, s_cur_buf);
      temp_y = LAYOUT_WEATHER_TEMP_FB_Y;
    }
  }
  s_cur_rect = GRect(temp_x, temp_y, cur_w + 2, 20);

  if (s_max_temp == -999 || s_min_temp == -999) {
    s_has_range = false;
    return;
  }

  // Min first, then max: "<min>/<max>"
  s_has_range = true;
  snprintf(s_range_buf, sizeof(s_range_buf), "%d\u00b0/%d\u00b0",
           clamp_temp_display(s_min_temp), clamp_temp_display(s_max_temp));

  int span_x = s_icon_cx - 12;
  if (span_x < WEATHER_ROW2_MIN_X) span_x = WEATHER_ROW2_MIN_X;
  int span_w = (temp_x + cur_w) - span_x;
  int span_cx = span_x + span_w / 2;

  s_range_font = f18;
  int rw = aa_font_measure_width(f18, s_range_buf);
  if (rw > (WEATHER_ROW2_MAX_X - WEATHER_ROW2_MIN_X)) {
    s_range_font = f16;
    rw = aa_font_measure_width(f16, s_range_buf);
  } else {
    int left = span_cx - rw / 2;
    int right = left + rw;
    if (left < WEATHER_ROW2_MIN_X || right > WEATHER_ROW2_MAX_X) {
      int rw16 = aa_font_measure_width(f16, s_range_buf);
      if (rw > LAYOUT_WEATHER_RANGE_STEP_W && rw16 <= (WEATHER_ROW2_MAX_X - WEATHER_ROW2_MIN_X)) {
        s_range_font = f16;
        rw = rw16;
      }
    }
  }

  int box_w = (rw > span_w) ? (rw + 2) : span_w;
  int rx = span_cx - box_w / 2;
  if (rx < WEATHER_ROW2_MIN_X) rx = WEATHER_ROW2_MIN_X;
  if (rx + box_w > WEATHER_ROW2_MAX_X) rx = WEATHER_ROW2_MAX_X - box_w;
  if (rx < 0) rx = 0;

  s_range_rect = GRect(rx, LAYOUT_WEATHER_RANGE_Y, box_w, 15);
}

static bool expire_if_stale(time_t now) {
  if (!s_has_data || s_last_fetch_time <= 0) {
    return false;
  }
  int64_t age = (int64_t)now - (int64_t)s_last_fetch_time;
  if (age > WEATHER_CACHE_TTL_SEC || age < -300) {
    s_has_data = false;
    if (s_status == WEATHER_STATUS_OK) {
      s_status = WEATHER_STATUS_SYNC;
    }
    return true;
  }
  return false;
}

static void weather_update_proc(Layer *layer, GContext *ctx) {
  const WatchTheme *t = theme_current();
  graphics_context_set_antialiased(ctx, true);

  if (!s_has_data) {
    if (s_status_font) {
      GColor col = s_status_is_error ? t->status_error : t->ink_secondary;
      aa_font_draw_text_solid(ctx, layer, s_status_font, s_status_str, s_status_rect, GTextAlignmentCenter, col, t->bg);
    }
    return;
  }

  weather_icon_draw(ctx, s_icon_cx, s_icon_cy, s_icon_code, s_is_day != 0, t);

  if (s_cur_font || (s_has_range && s_range_font)) {
    GBitmap *fb = graphics_capture_frame_buffer(ctx);
    if (!fb) {
      return;
    }
    GRect fb_bounds = gbitmap_get_bounds(fb);
    if (s_cur_font) {
      aa_font_draw_text_fb_solid(fb, fb_bounds, layer, s_cur_font, s_cur_buf, s_cur_rect, GTextAlignmentLeft, t->ink_primary, t->bg);
    }
    if (s_has_range && s_range_font) {
      aa_font_draw_text_fb_solid(fb, fb_bounds, layer, s_range_font, s_range_buf, s_range_rect, GTextAlignmentCenter, t->ink_secondary, t->bg);
    }
    graphics_release_frame_buffer(ctx, fb);
  }
}

void weather_layer_init(Layer *window_layer) {
  s_weather_layer = layer_create(LAYOUT_WEATHER_FRAME);
  layer_set_update_proc(s_weather_layer, weather_update_proc);
  layer_add_child(window_layer, s_weather_layer);

  s_has_data = false;
  s_bt_connected = true;
  s_cache_dirty = false;
  s_status = WEATHER_STATUS_SYNC;
  s_last_fetch_time = 0;
  s_last_persisted_time = 0;
  s_cur_font = NULL;
  s_range_font = NULL;
  s_status_font = NULL;

  if (persist_exists(PERSIST_KEY_WEATHER_CACHE)) {
    WeatherCache cache;
    memset(&cache, 0, sizeof(cache));
    int read_bytes = persist_read_data(PERSIST_KEY_WEATHER_CACHE, &cache, sizeof(cache));
    if (read_bytes == (int)sizeof(cache) && cache.magic == WEATHER_CACHE_MAGIC) {
      if (cache.status == WEATHER_STATUS_DISABLED) {
        s_status = WEATHER_STATUS_DISABLED;
      } else if (cache.status == WEATHER_STATUS_OK && cache.timestamp > 0) {
        time_t now = time(NULL);
        int64_t age = (int64_t)now - (int64_t)cache.timestamp;
        if (age <= WEATHER_CACHE_TTL_SEC && age >= -300) {
          s_temp = clamp_temp_display((int)cache.temp);
          s_icon_code = (int)cache.icon;
          s_is_day = (int)cache.is_day;
          s_max_temp = clamp_temp_display((int)cache.max_temp);
          s_min_temp = clamp_temp_display((int)cache.min_temp);
          s_last_fetch_time = (time_t)cache.timestamp;
          s_last_persisted_time = s_last_fetch_time;
          s_status = WEATHER_STATUS_OK;
          s_has_data = true;
        }
      }
    }
  }

  weather_recompute_layout();
}

void weather_layer_deinit(void) {
  time_t now = time(NULL);
  if (s_cache_dirty && s_has_data && !expire_if_stale(now)) {
    persist_weather_cache(now);
  }
  if (s_weather_layer) {
    layer_destroy(s_weather_layer);
    s_weather_layer = NULL;
  }
  s_cur_font = NULL;
  s_range_font = NULL;
  s_status_font = NULL;
}

void weather_layer_update(int temp, int icon_code, int is_day, int max_temp, int min_temp) {
  time_t now = time(NULL);
  int c_temp = clamp_temp_display(temp);
  int c_max = clamp_temp_display(max_temp);
  int c_min = clamp_temp_display(min_temp);
  bool visual_changed = !s_has_data ||
                        s_temp != c_temp ||
                        s_icon_code != icon_code ||
                        s_is_day != is_day ||
                        s_max_temp != c_max ||
                        s_min_temp != c_min;

  s_temp = c_temp;
  s_icon_code = icon_code;
  s_is_day = is_day;
  s_max_temp = c_max;
  s_min_temp = c_min;
  s_last_fetch_time = now;
  s_status = WEATHER_STATUS_OK;
  s_has_data = true;
  s_cache_dirty = true;

  if (now < s_last_persisted_time) {
    s_last_persisted_time = now;
  }

  if (s_last_persisted_time == 0 || (now - s_last_persisted_time) >= WEATHER_PERSIST_CHECKPOINT_S) {
    persist_weather_cache(now);
  }

  if (visual_changed) {
    weather_recompute_layout();
    weather_layer_mark_dirty();
  }
}

void weather_layer_set_status(int status) {
  bool expired = expire_if_stale(time(NULL));
  bool cleared = false;
  if (status == WEATHER_STATUS_DISABLED) {
    cleared = s_has_data;
    s_has_data = false;
    s_cache_dirty = false;
    s_last_fetch_time = 0;
    s_last_persisted_time = 0;
    s_temp = 0;
    s_icon_code = 0;
    s_is_day = 1;
    s_max_temp = -999;
    s_min_temp = -999;
    WeatherCache marker;
    if (persist_read_data(PERSIST_KEY_WEATHER_CACHE, &marker, sizeof(marker)) != (int)sizeof(marker) ||
        marker.magic != WEATHER_CACHE_MAGIC ||
        marker.status != WEATHER_STATUS_DISABLED) {
      memset(&marker, 0, sizeof(marker));
      marker.magic = WEATHER_CACHE_MAGIC;
      marker.status = WEATHER_STATUS_DISABLED;
      persist_write_data(PERSIST_KEY_WEATHER_CACHE, &marker, sizeof(marker));
    }
  }
  if (s_status == status && !expired && !cleared) {
    return;
  }
  s_status = status;
  if (!s_has_data) {
    weather_recompute_layout();
    weather_layer_mark_dirty();
  }
}

void weather_layer_set_bt_connected(bool connected) {
  if (s_bt_connected == connected) {
    return;
  }
  s_bt_connected = connected;
  if (!s_has_data) {
    weather_recompute_layout();
    weather_layer_mark_dirty();
  }
}

void weather_layer_check_ttl(time_t now) {
  if (expire_if_stale(now)) {
    weather_recompute_layout();
    weather_layer_mark_dirty();
  }
}

void weather_layer_set_hidden(bool hidden) {
  if (s_weather_layer && layer_get_hidden(s_weather_layer) != hidden) {
    layer_set_hidden(s_weather_layer, hidden);
  }
}

void weather_layer_mark_dirty(void) {
  if (s_weather_layer) {
    layer_mark_dirty(s_weather_layer);
  }
}

int weather_layer_get_last_fetch_time(void) {
  return (int)s_last_fetch_time;
}

int weather_layer_get_status(void) {
  return s_status;
}
