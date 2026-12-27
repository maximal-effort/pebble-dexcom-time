#include <pebble.h>
#include <string.h>
#include "date_layer.h"
#include "time_format.h"
#include "fonts.h"
#include "layout.h"
#include "theme.h"

static Layer *s_date_layer = NULL;
static char s_date_day_buffer[8] = "";
static char s_date_month_buffer[16] = "";
static int s_last_mday = -1;
static int s_last_mon = -1;
static int s_day_w = 0;
static int s_mon_x = LAYOUT_DATE_ICON_X;
static int s_mon_box_w = 0;

static void draw_calendar_icon(GContext *ctx, int x, int y, GColor color) {
  graphics_context_set_stroke_color(ctx, color);
  graphics_context_set_fill_color(ctx, color);
  graphics_context_set_stroke_width(ctx, 1);
  graphics_draw_round_rect(ctx, GRect(x, y + 2, 14, 12), 2);
  graphics_fill_rect(ctx, GRect(x + 1, y + 2, 12, 4), 0, GCornerNone);
  graphics_fill_rect(ctx, GRect(x + 3, y, 2, 3), 0, GCornerNone);
  graphics_fill_rect(ctx, GRect(x + 9, y, 2, 3), 0, GCornerNone);
}

static void date_update_proc(Layer *layer, GContext *ctx) {
  const WatchTheme *t = theme_current();
  AaFont *f22 = app_font_rubik_22();
  AaFont *f18 = app_font_rubik_18();
  if (!f22 || !f18) {
    return;
  }

  int icon_x = LAYOUT_DATE_ICON_X;
  int icon_y = LAYOUT_DATE_ICON_Y;
  draw_calendar_icon(ctx, icon_x, icon_y, t->ink_primary);

  int day_x = LAYOUT_DATE_DAY_X;
  GBitmap *fb = graphics_capture_frame_buffer(ctx);
  if (!fb) {
    return;
  }
  GRect fb_bounds = gbitmap_get_bounds(fb);
  aa_font_draw_text_fb_solid(fb, fb_bounds, layer, f22, s_date_day_buffer,
                             GRect(day_x, LAYOUT_DATE_DAY_Y, s_day_w + 2, 20),
                             GTextAlignmentLeft, t->ink_primary, t->bg);
  aa_font_draw_text_fb_solid(fb, fb_bounds, layer, f18, s_date_month_buffer,
                             GRect(s_mon_x, LAYOUT_DATE_MON_Y, s_mon_box_w, 15),
                             GTextAlignmentCenter, t->ink_secondary, t->bg);
  graphics_release_frame_buffer(ctx, fb);
}

void date_layer_init(Layer *window_layer) {
  s_date_day_buffer[0] = '\0';
  s_date_month_buffer[0] = '\0';
  s_last_mday = -1;
  s_last_mon = -1;
  s_day_w = 0;
  s_mon_x = LAYOUT_DATE_ICON_X;
  s_mon_box_w = 0;
  s_date_layer = layer_create(LAYOUT_DATE_FRAME);
  layer_set_update_proc(s_date_layer, date_update_proc);
  layer_add_child(window_layer, s_date_layer);
}

void date_layer_deinit(void) {
  if (s_date_layer) {
    layer_destroy(s_date_layer);
    s_date_layer = NULL;
  }
}

void date_layer_update(const struct tm *tick_time) {
  if (!tick_time) {
    return;
  }
  if (s_last_mday == tick_time->tm_mday && s_last_mon == tick_time->tm_mon &&
      s_date_day_buffer[0] != '\0') {
    return;
  }
  char next_day[8];
  char next_mon[16];
  format_date_strings(tick_time, next_day, sizeof(next_day), next_mon, sizeof(next_mon));
  s_last_mday = tick_time->tm_mday;
  s_last_mon = tick_time->tm_mon;
  if (strcmp(s_date_day_buffer, next_day) == 0 && strcmp(s_date_month_buffer, next_mon) == 0) {
    return;
  }
  snprintf(s_date_day_buffer, sizeof(s_date_day_buffer), "%s", next_day);
  snprintf(s_date_month_buffer, sizeof(s_date_month_buffer), "%s", next_mon);

  AaFont *f22 = app_font_rubik_22();
  AaFont *f18 = app_font_rubik_18();
  int icon_x = LAYOUT_DATE_ICON_X;
  int day_x = LAYOUT_DATE_DAY_X;
  int day_w = f22 ? aa_font_measure_width(f22, s_date_day_buffer) : 0;
  int span_w = (day_x + day_w) - icon_x;
  int mon_w = f18 ? aa_font_measure_width(f18, s_date_month_buffer) : 0;
  int mon_box_w = (mon_w > span_w) ? (mon_w + 2) : span_w;
  int mon_x = (mon_w > span_w) ? (icon_x - (mon_w - span_w) / 2) : icon_x;
  if (mon_x < 0) mon_x = 0;
  s_day_w = day_w;
  s_mon_x = mon_x;
  s_mon_box_w = mon_box_w;

  date_layer_mark_dirty();
}

void date_layer_set_hidden(bool hidden) {
  if (s_date_layer && layer_get_hidden(s_date_layer) != hidden) {
    layer_set_hidden(s_date_layer, hidden);
  }
}

void date_layer_mark_dirty(void) {
  if (s_date_layer) {
    layer_mark_dirty(s_date_layer);
  }
}
