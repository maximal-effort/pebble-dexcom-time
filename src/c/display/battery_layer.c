#include <pebble.h>
#include "battery_layer.h"
#include "fonts.h"
#include "layout.h"
#include "theme.h"

static Layer *s_battery_layer = NULL;
static char s_battery_buffer[8] = "";
static int s_charge_percent = -1;
static bool s_is_charging = false;
static bool s_has_state = false;
static int s_text_w = 0;

static void battery_update_proc(Layer *layer, GContext *ctx) {
  GRect bounds = layer_get_bounds(layer);
  AaFont *f16_med = app_font_rubik_16_med();
  if (!f16_med || s_battery_buffer[0] == '\0') {
    return;
  }

  const WatchTheme *t = theme_current();
  int pct = (s_charge_percent < 0) ? 0 : s_charge_percent;
  bool is_low = (pct <= 20 && !s_is_charging);

  GColor txt_col = is_low ? t->alert : (s_is_charging ? t->batt_fill : t->ink_secondary);
  GColor fill_col = is_low ? t->alert : t->batt_fill;
  GColor border_col = is_low ? t->alert : (s_is_charging ? t->batt_fill : t->batt_border);

  int tw = s_text_w;
  int icon_w = 20;
  int gap = 4;
  int total_w = icon_w + gap + tw;
  int sx = (bounds.size.w - total_w) / 2;
  int cy = bounds.size.h / 2; // screen y = 246

  graphics_context_set_stroke_color(ctx, border_col);
  graphics_context_set_stroke_width(ctx, 1);
  graphics_draw_round_rect(ctx, GRect(sx, cy - 5, 18, 10), 2);
  graphics_context_set_fill_color(ctx, border_col);
  graphics_fill_rect(ctx, GRect(sx + 18, cy - 2, 2, 4), 0, GCornerNone);

  int fill_w = (14 * pct + 50) / 100;
  if (pct > 0 && fill_w < 1) fill_w = 1;
  graphics_context_set_fill_color(ctx, fill_col);
  if (fill_w > 0) {
    graphics_fill_rect(ctx, GRect(sx + 2, cy - 3, fill_w, 6), 0, GCornerNone);
  }

  int asc = aa_font_get_ascent(f16_med);
  aa_font_draw_text_solid(ctx, layer, f16_med, s_battery_buffer,
                          GRect(sx + icon_w + gap, cy - asc / 2, tw + 2, asc + 2),
                          GTextAlignmentLeft, txt_col, t->bg);
}

void battery_layer_init(Layer *window_layer) {
  s_charge_percent = -1;
  s_is_charging = false;
  s_has_state = false;
  s_text_w = 0;
  s_battery_buffer[0] = '\0';

  s_battery_layer = layer_create(LAYOUT_BATTERY_FRAME);
  layer_set_update_proc(s_battery_layer, battery_update_proc);
  layer_add_child(window_layer, s_battery_layer);
}

void battery_layer_deinit(void) {
  if (s_battery_layer) {
    layer_destroy(s_battery_layer);
    s_battery_layer = NULL;
  }
}

void battery_layer_update(BatteryChargeState charge_state) {
  int pct = (int)charge_state.charge_percent;
  if (pct < 0) pct = 0;
  if (pct > 100) pct = 100;
  bool is_charging = charge_state.is_charging || charge_state.is_plugged;

  if (s_has_state && pct == s_charge_percent && is_charging == s_is_charging) {
    return;
  }

  s_has_state = true;
  s_charge_percent = pct;
  s_is_charging = is_charging;
  snprintf(s_battery_buffer, sizeof(s_battery_buffer), "%d%%", pct);
  AaFont *f16_med = app_font_rubik_16_med();
  s_text_w = f16_med ? aa_font_measure_width(f16_med, s_battery_buffer) : 0;
  battery_layer_mark_dirty();
}

void battery_layer_set_hidden(bool hidden) {
  if (s_battery_layer && layer_get_hidden(s_battery_layer) != hidden) {
    layer_set_hidden(s_battery_layer, hidden);
  }
}

void battery_layer_mark_dirty(void) {
  if (s_battery_layer) {
    layer_mark_dirty(s_battery_layer);
  }
}

bool battery_layer_is_charging(void) {
  return s_is_charging;
}
