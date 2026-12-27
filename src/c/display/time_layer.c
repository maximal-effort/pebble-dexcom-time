#include <pebble.h>
#include <string.h>
#include "time_layer.h"
#include "time_format.h"
#include "fonts.h"
#include "layout.h"
#include "theme.h"
#include "stripe_lut.h"
#include "fb_band_cache.h"

static Layer *s_stripe_top_layer = NULL;
static Layer *s_time_layer = NULL;
static Layer *s_stripe_bot_layer = NULL;
static FbBandCache s_stripe_top_cache;
static FbBandCache s_stripe_bot_cache;
static char s_time_buffer[8] = "";
static int s_stripe_state = CLINICAL_STRIPE_NONE;

static void draw_stripe_fade(Layer *layer, GContext *ctx, FbBandCache *cache, bool is_top) {
  if (s_stripe_state < 0 || s_stripe_state > 4) {
    return;
  }
  const WatchTheme *t = theme_current();
  if (fb_band_cache_blit(cache, ctx, t->bg, t->is_dark)) {
    return;
  }

  int color_id = (t->is_dark ? 5 : 0) + s_stripe_state;
  GRect frame = layer_get_frame(layer);

  GBitmap *fb = graphics_capture_frame_buffer(ctx);
  if (!fb) {
    return;
  }
  GRect fb_bounds = gbitmap_get_bounds(fb);
  int ys = frame.origin.y;
  int ye = frame.origin.y + frame.size.h - 1;

  for (int y = ys; y <= ye; y++) {
    if (y < 0 || y >= fb_bounds.size.h) {
      continue;
    }
    GBitmapDataRowInfo rinfo = gbitmap_get_data_row_info(fb, y);
    if (rinfo.min_x > rinfo.max_x) {
      continue;
    }
    int step = is_top ? ((17 - frame.size.h) + (y - ys)) : (16 - (y - ys));
    if (step < 0) step = 0;
    if (step >= 17) step = 16;

    StripeDitherRow qr = k_stripe_c17[color_id][step];
    if (qr.pat == 0) {
      size_t span = (size_t)(rinfo.max_x - rinfo.min_x + 1);
      memset(rinfo.data + rinfo.min_x, qr.c0, span);
      continue;
    }
    uint16_t mask = k_stripe_pat12_mask[qr.pat][y % 6];
    int x12 = rinfo.min_x % 12;
    for (int x = rinfo.min_x; x <= rinfo.max_x; x++) {
      rinfo.data[x] = ((mask >> x12) & 1u) ? qr.c1 : qr.c0;
      if (++x12 == 12) x12 = 0;
    }
  }

  graphics_release_frame_buffer(ctx, fb);
  fb_band_cache_capture(cache, ctx, t->bg, t->is_dark);
}

static void stripe_top_update_proc(Layer *layer, GContext *ctx) {
  draw_stripe_fade(layer, ctx, &s_stripe_top_cache, true);
}

static void stripe_bot_update_proc(Layer *layer, GContext *ctx) {
  draw_stripe_fade(layer, ctx, &s_stripe_bot_cache, false);
}

static void time_update_proc(Layer *layer, GContext *ctx) {
  GRect bounds = layer_get_bounds(layer);
  const WatchTheme *t = theme_current();
  bool has_stripe = (s_stripe_state >= 0 && s_stripe_state <= 4);

  if (has_stripe) {
    graphics_context_set_fill_color(ctx, t->stripe_colors[s_stripe_state]);
    graphics_fill_rect(ctx, bounds, 0, GCornerNone);
  }

  AaFont *f52 = app_font_rubik_52();
  if (!f52 || s_time_buffer[0] == '\0') {
    return;
  }
  int asc = aa_font_get_ascent(f52);
  int cy = bounds.size.h / 2;
  GRect box = GRect(0, cy - asc / 2, bounds.size.w, asc + 6);

  GBitmap *fb = graphics_capture_frame_buffer(ctx);
  if (!fb) {
    return;
  }
  GRect fb_bounds = gbitmap_get_bounds(fb);
  if (has_stripe) {
    AaFont *f52_out = app_font_rubik_52_outline();
    if (f52_out) {
      aa_font_draw_text_fb_solid(fb, fb_bounds, layer, f52_out, s_time_buffer, box,
                                 GTextAlignmentCenter, t->bg, t->stripe_colors[s_stripe_state]);
    }
    aa_font_draw_text_fb(fb, fb_bounds, layer, f52, s_time_buffer, box,
                         GTextAlignmentCenter, t->ink_primary);
  } else {
    aa_font_draw_text_fb_solid(fb, fb_bounds, layer, f52, s_time_buffer, box,
                               GTextAlignmentCenter, t->ink_primary, t->bg);
  }
  graphics_release_frame_buffer(ctx, fb);
}

void time_layer_init(Layer *window_layer) {
  s_time_buffer[0] = '\0';
  s_stripe_state = CLINICAL_STRIPE_NONE;
  fb_band_cache_init(&s_stripe_top_cache, LAYOUT_STRIPE_TOP_FRAME.origin.y, LAYOUT_STRIPE_TOP_FRAME.size.h);
  fb_band_cache_init(&s_stripe_bot_cache, LAYOUT_STRIPE_BOT_FRAME.origin.y, LAYOUT_STRIPE_BOT_FRAME.size.h);

  s_stripe_top_layer = layer_create(LAYOUT_STRIPE_TOP_FRAME);
  layer_set_update_proc(s_stripe_top_layer, stripe_top_update_proc);
  layer_add_child(window_layer, s_stripe_top_layer);

  s_time_layer = layer_create(LAYOUT_TIME_FRAME);
  layer_set_update_proc(s_time_layer, time_update_proc);
  layer_add_child(window_layer, s_time_layer);

  s_stripe_bot_layer = layer_create(LAYOUT_STRIPE_BOT_FRAME);
  layer_set_update_proc(s_stripe_bot_layer, stripe_bot_update_proc);
  layer_add_child(window_layer, s_stripe_bot_layer);
}

void time_layer_deinit(void) {
  fb_band_cache_deinit(&s_stripe_top_cache);
  fb_band_cache_deinit(&s_stripe_bot_cache);
  if (s_stripe_bot_layer) {
    layer_destroy(s_stripe_bot_layer);
    s_stripe_bot_layer = NULL;
  }
  if (s_time_layer) {
    layer_destroy(s_time_layer);
    s_time_layer = NULL;
  }
  if (s_stripe_top_layer) {
    layer_destroy(s_stripe_top_layer);
    s_stripe_top_layer = NULL;
  }
}

void time_layer_update(const struct tm *tick_time) {
  char next_buf[8];
  format_time_12h_24h(tick_time, clock_is_24h_style(), next_buf, sizeof(next_buf));
  if (strcmp(s_time_buffer, next_buf) == 0) {
    return;
  }
  snprintf(s_time_buffer, sizeof(s_time_buffer), "%s", next_buf);
  // PebbleOS layer_mark_dirty() repaints the whole window hierarchy; fade bands hit FbBandCache
  // via memcpy on routine minute ticks instead of re-executing the dither loops.
  if (s_time_layer) {
    layer_mark_dirty(s_time_layer);
  }
}

void time_layer_set_stripe_state(int clinical_state) {
  int clamped = (clinical_state >= 0 && clinical_state <= 4) ? clinical_state : CLINICAL_STRIPE_NONE;
  if (s_stripe_state == clamped) {
    return;
  }
  s_stripe_state = clamped;
  time_layer_mark_dirty_all();
}

void time_layer_set_compact_layout(GRect top_fade, GRect time_frame, GRect bot_fade, bool compact) {
  bool changed = false;

  fb_band_cache_set_bypass(&s_stripe_top_cache, compact);
  fb_band_cache_set_bypass(&s_stripe_bot_cache, compact);

  if (s_stripe_top_layer) {
    GRect cur = layer_get_frame(s_stripe_top_layer);
    if (!grect_equal(&cur, &top_fade)) {
      layer_set_frame(s_stripe_top_layer, top_fade);
      changed = true;
    }
    bool hide = (top_fade.size.h <= 0);
    if (layer_get_hidden(s_stripe_top_layer) != hide) {
      layer_set_hidden(s_stripe_top_layer, hide);
      changed = true;
    }
  }
  if (s_time_layer) {
    GRect cur = layer_get_frame(s_time_layer);
    if (!grect_equal(&cur, &time_frame)) {
      layer_set_frame(s_time_layer, time_frame);
      changed = true;
    }
  }
  if (s_stripe_bot_layer) {
    GRect cur = layer_get_frame(s_stripe_bot_layer);
    if (!grect_equal(&cur, &bot_fade)) {
      layer_set_frame(s_stripe_bot_layer, bot_fade);
      changed = true;
    }
    bool hide = (bot_fade.size.h <= 0);
    if (layer_get_hidden(s_stripe_bot_layer) != hide) {
      layer_set_hidden(s_stripe_bot_layer, hide);
      changed = true;
    }
  }

  if (changed) {
    time_layer_mark_dirty_all();
  }
}

void time_layer_mark_dirty_all(void) {
  fb_band_cache_invalidate(&s_stripe_top_cache);
  fb_band_cache_invalidate(&s_stripe_bot_cache);
  if (s_stripe_top_layer) {
    layer_mark_dirty(s_stripe_top_layer);
  }
  if (s_time_layer) {
    layer_mark_dirty(s_time_layer);
  }
  if (s_stripe_bot_layer) {
    layer_mark_dirty(s_stripe_bot_layer);
  }
}
