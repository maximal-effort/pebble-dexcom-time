#include "weather_icons.h"

static void draw_sun(GContext *ctx, int sx, int sy, int r, bool rays, const WatchTheme *t) {
  if (rays) {
    graphics_context_set_stroke_color(ctx, t->cloud_outline);
    graphics_context_set_stroke_width(ctx, 2);
    graphics_draw_line(ctx, GPoint(sx, sy - r - 2), GPoint(sx, sy - r - 3));
    graphics_draw_line(ctx, GPoint(sx, sy + r + 2), GPoint(sx, sy + r + 3));
    graphics_draw_line(ctx, GPoint(sx - r - 2, sy), GPoint(sx - r - 3, sy));
    graphics_draw_line(ctx, GPoint(sx + r + 2, sy), GPoint(sx + r + 3, sy));
    graphics_draw_line(ctx, GPoint(sx + r, sy - r), GPoint(sx + r + 1, sy - r - 1));
    graphics_draw_line(ctx, GPoint(sx - r, sy - r), GPoint(sx - r - 1, sy - r - 1));
    graphics_draw_line(ctx, GPoint(sx + r, sy + r), GPoint(sx + r + 1, sy + r + 1));
    graphics_draw_line(ctx, GPoint(sx - r, sy + r), GPoint(sx - r - 1, sy + r + 1));
  }
  graphics_context_set_fill_color(ctx, t->cloud_outline);
  graphics_fill_circle(ctx, GPoint(sx, sy), r);
  graphics_context_set_fill_color(ctx, t->sun_fill);
  graphics_fill_circle(ctx, GPoint(sx, sy), r - 2);
}

static void draw_moon(GContext *ctx, int mx, int my, int r, const WatchTheme *t) {
  GColor moon_fill = t->is_dark ? t->sun_fill : GColorLightGray;
  graphics_context_set_fill_color(ctx, t->cloud_outline);
  graphics_fill_circle(ctx, GPoint(mx, my), r);
  graphics_context_set_fill_color(ctx, moon_fill);
  graphics_fill_circle(ctx, GPoint(mx, my), r - 2);
  // Carve crescent cutout matching background
  graphics_context_set_fill_color(ctx, t->bg);
  graphics_fill_circle(ctx, GPoint(mx + 3, my - 2), r - 2);
}

static void draw_cloud(GContext *ctx, int ccx, int ccy, bool darker, const WatchTheme *t) {
  GColor fill = darker ? (t->is_dark ? GColorDarkGray : GColorLightGray) : t->cloud_fill;
  graphics_context_set_fill_color(ctx, t->cloud_outline);
  graphics_fill_circle(ctx, GPoint(ccx - 7, ccy + 1), 5);
  graphics_fill_circle(ctx, GPoint(ccx - 1, ccy - 3), 7);
  graphics_fill_circle(ctx, GPoint(ccx + 5, ccy + 1), 5);
  graphics_fill_rect(ctx, GRect(ccx - 7, ccy + 1, 13, 6), 0, GCornerNone);

  graphics_context_set_fill_color(ctx, fill);
  graphics_fill_circle(ctx, GPoint(ccx - 7, ccy + 1), 3);
  graphics_fill_circle(ctx, GPoint(ccx - 1, ccy - 3), 5);
  graphics_fill_circle(ctx, GPoint(ccx + 5, ccy + 1), 3);
  graphics_fill_rect(ctx, GRect(ccx - 7, ccy + 1, 13, 4), 0, GCornerNone);
}

static void draw_partly_cloudy(GContext *ctx, int cx, int cy, bool is_day, const WatchTheme *t) {
  int sx = cx + 6;
  int sy = cy - 4;
  if (is_day) {
    graphics_context_set_stroke_color(ctx, t->cloud_outline);
    graphics_context_set_stroke_width(ctx, 2);
    graphics_draw_line(ctx, GPoint(sx, sy - 8), GPoint(sx, sy - 9));
    graphics_draw_line(ctx, GPoint(sx + 8, sy), GPoint(sx + 9, sy));
    graphics_draw_line(ctx, GPoint(sx + 6, sy - 6), GPoint(sx + 7, sy - 7));
    graphics_draw_line(ctx, GPoint(sx - 6, sy - 6), GPoint(sx - 7, sy - 7));
    graphics_draw_line(ctx, GPoint(sx + 6, sy + 6), GPoint(sx + 7, sy + 7));
    draw_sun(ctx, sx, sy, 6, false, t);
  } else {
    draw_moon(ctx, sx, sy, 6, t);
  }
  draw_cloud(ctx, cx - 2, cy + 4, false, t);
}

static void draw_rain_drops(GContext *ctx, int cx, int cy, int count, const WatchTheme *t) {
  graphics_context_set_stroke_color(ctx, t->rain_color);
  graphics_context_set_stroke_width(ctx, 2);
  if (count >= 3) {
    graphics_draw_line(ctx, GPoint(cx - 6, cy + 7), GPoint(cx - 7, cy + 10));
    graphics_draw_line(ctx, GPoint(cx - 1, cy + 7), GPoint(cx - 2, cy + 10));
    graphics_draw_line(ctx, GPoint(cx + 4, cy + 7), GPoint(cx + 3, cy + 10));
  } else {
    graphics_draw_line(ctx, GPoint(cx - 4, cy + 7), GPoint(cx - 5, cy + 9));
    graphics_draw_line(ctx, GPoint(cx + 2, cy + 7), GPoint(cx + 1, cy + 9));
  }
}

static void draw_snow_dots(GContext *ctx, int cx, int cy, const WatchTheme *t) {
  graphics_context_set_fill_color(ctx, t->cloud_outline);
  graphics_fill_circle(ctx, GPoint(cx - 6, cy + 8), 1);
  graphics_fill_circle(ctx, GPoint(cx - 1, cy + 9), 1);
  graphics_fill_circle(ctx, GPoint(cx + 4, cy + 8), 1);
}

static void draw_lightning(GContext *ctx, int cx, int cy, const WatchTheme *t) {
  graphics_context_set_stroke_color(ctx, t->sun_fill);
  graphics_context_set_stroke_width(ctx, 2);
  graphics_draw_line(ctx, GPoint(cx + 1, cy + 4), GPoint(cx - 2, cy + 7));
  graphics_draw_line(ctx, GPoint(cx - 2, cy + 7), GPoint(cx + 2, cy + 7));
  graphics_draw_line(ctx, GPoint(cx + 2, cy + 7), GPoint(cx - 1, cy + 11));
}

void weather_icon_draw(GContext *ctx, int cx, int cy, int wmo_code, bool is_day, const WatchTheme *t) {
  switch (wmo_code) {
    case 0:
    case 1:
      if (is_day) {
        draw_sun(ctx, cx, cy, 6, true, t);
      } else {
        draw_moon(ctx, cx, cy, 7, t);
      }
      break;
    case 2:
      draw_partly_cloudy(ctx, cx, cy, is_day, t);
      break;
    case 3:
      draw_cloud(ctx, cx + 3, cy - 1, true, t);
      draw_cloud(ctx, cx - 2, cy + 3, false, t);
      break;
    case 45:
    case 48:
      draw_cloud(ctx, cx, cy - 1, true, t);
      graphics_context_set_fill_color(ctx, t->ink_secondary);
      graphics_fill_rect(ctx, GRect(cx - 9, cy + 6, 18, 2), 0, GCornerNone);
      graphics_fill_rect(ctx, GRect(cx - 7, cy + 9, 14, 2), 0, GCornerNone);
      break;
    case 51:
    case 53:
    case 55:
    case 80:
    case 81:
    case 82:
      draw_cloud(ctx, cx, cy - 1, false, t);
      draw_rain_drops(ctx, cx, cy - 1, 2, t);
      break;
    case 56:
    case 57:
    case 66:
    case 67:
      draw_cloud(ctx, cx, cy - 1, true, t);
      graphics_context_set_stroke_color(ctx, t->rain_color);
      graphics_context_set_stroke_width(ctx, 2);
      graphics_draw_line(ctx, GPoint(cx - 5, cy + 6), GPoint(cx - 6, cy + 9));
      graphics_context_set_fill_color(ctx, t->cloud_outline);
      graphics_fill_circle(ctx, GPoint(cx, cy + 8), 1);
      graphics_draw_line(ctx, GPoint(cx + 5, cy + 6), GPoint(cx + 4, cy + 9));
      break;
    case 61:
    case 63:
    case 65:
      draw_cloud(ctx, cx, cy - 1, true, t);
      draw_rain_drops(ctx, cx, cy - 1, 3, t);
      break;
    case 71:
    case 73:
    case 75:
    case 77:
    case 85:
    case 86:
      draw_cloud(ctx, cx, cy - 1, false, t);
      draw_snow_dots(ctx, cx, cy - 1, t);
      break;
    case 95:
      draw_cloud(ctx, cx, cy - 2, true, t);
      draw_lightning(ctx, cx, cy - 1, t);
      break;
    case 96:
    case 99:
      draw_cloud(ctx, cx, cy - 2, true, t);
      draw_lightning(ctx, cx - 2, cy - 1, t);
      graphics_context_set_fill_color(ctx, t->cloud_outline);
      graphics_fill_circle(ctx, GPoint(cx + 5, cy + 8), 1);
      break;
    default:
      draw_partly_cloudy(ctx, cx, cy, is_day, t);
      break;
  }
}
