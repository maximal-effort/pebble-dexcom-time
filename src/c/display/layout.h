#pragma once

#include <pebble.h>

// Raw integer layout geometry for BOTH platforms (full-screen + Quick View)
// so host C tests and every build verify both via C11 _Static_asserts.

// --- gabbro (260x260 round, full-screen pixel-identical to main) ---
#define GABBRO_DISPLAY_W             260
#define GABBRO_DISPLAY_H             260

#define GABBRO_DATE_X                34
#define GABBRO_DATE_Y                20
#define GABBRO_DATE_W                92
#define GABBRO_DATE_H                39
#define GABBRO_DATE_ICON_X           22
#define GABBRO_DATE_ICON_Y           6
#define GABBRO_DATE_DAY_X            39
#define GABBRO_DATE_DAY_Y            4
#define GABBRO_DATE_MON_Y            24

#define GABBRO_WEATHER_X             126
#define GABBRO_WEATHER_Y             20
#define GABBRO_WEATHER_W             106
#define GABBRO_WEATHER_H             39
#define GABBRO_WEATHER_ICON_CX       23
#define GABBRO_WEATHER_ICON_CY       10
#define GABBRO_WEATHER_ICON_FB_CX    18
#define GABBRO_WEATHER_TEMP_X        43
#define GABBRO_WEATHER_TEMP_Y        4
#define GABBRO_WEATHER_TEMP_FB_X     37
#define GABBRO_WEATHER_TEMP_FB_Y     6
#define GABBRO_WEATHER_ROW1_MAX_X    72
#define GABBRO_WEATHER_ROW2_MIN_X    2
#define GABBRO_WEATHER_ROW2_MAX_X    96
#define GABBRO_WEATHER_RANGE_Y       24
#define GABBRO_WEATHER_RANGE_STEP_W  72
#define GABBRO_WEATHER_STATUS_W      78
#define GABBRO_WEATHER_STATUS_CY     18

#define GABBRO_STRIPE_TOP_X          0
#define GABBRO_STRIPE_TOP_Y          59
#define GABBRO_STRIPE_TOP_W          260
#define GABBRO_STRIPE_TOP_H          17

#define GABBRO_TIME_X                0
#define GABBRO_TIME_Y                76
#define GABBRO_TIME_W                260
#define GABBRO_TIME_H                41

#define GABBRO_STRIPE_BOT_X          0
#define GABBRO_STRIPE_BOT_Y          117
#define GABBRO_STRIPE_BOT_W          260
#define GABBRO_STRIPE_BOT_H          17

#define GABBRO_DEXCOM_X              0
#define GABBRO_DEXCOM_Y              134
#define GABBRO_DEXCOM_W              260
#define GABBRO_DEXCOM_H              96
#define GABBRO_PLOT_X0_CENTERED      38
#define GABBRO_PLOT_W_CENTERED       184
#define GABBRO_PLOT_X0_OUTSIDE       42
#define GABBRO_PLOT_W_OUTSIDE        180
#define GABBRO_PLOT_Y0               4
#define GABBRO_PLOT_H                73
#define GABBRO_Y_LABEL_MIN_X         0
#define GABBRO_SAFE_WM_RIGHT_PAD     3
#define GABBRO_HERO_LG_SCALE         100
#define GABBRO_HERO_MD_SCALE         82
#define GABBRO_HERO_SM_SCALE         72
#define GABBRO_HERO_BASE_ARROW_DBL   36
#define GABBRO_HERO_BASE_ARROW_SGL   32

#define GABBRO_BATTERY_X             60
#define GABBRO_BATTERY_Y             234
#define GABBRO_BATTERY_W             140
#define GABBRO_BATTERY_H             24

// gabbro Quick View constants
#define GABBRO_QV_TOP_FADE_Y         16
#define GABBRO_QV_TOP_FADE_H         12
#define GABBRO_QV_TIME_Y             28
#define GABBRO_QV_TIME_H             41
#define GABBRO_QV_BOT_FADE_Y         69
#define GABBRO_QV_BOT_FADE_H         9
#define GABBRO_QV_DEXCOM_Y           79
#define GABBRO_QV_MIN_DEXCOM_H       56
#define GABBRO_QV_MIN_PLOT_H         42
#define GABBRO_QV_PLOT_Y0            6
#define GABBRO_QV_PLOT_BOTTOM_PAD    14
#define GABBRO_QV_PLOT_X0_CENTERED   32
#define GABBRO_QV_PLOT_W_CENTERED    196
#define GABBRO_QV_PLOT_X0_OUTSIDE    36
#define GABBRO_QV_PLOT_W_OUTSIDE     192
#define GABBRO_QV_OVERSHOOT_TIME_Y   14

// --- emery (200x228 rectangular, full-screen) ---
#define EMERY_DISPLAY_W              200
#define EMERY_DISPLAY_H              228

#define EMERY_DATE_X                 0
#define EMERY_DATE_Y                 0
#define EMERY_DATE_W                 98
#define EMERY_DATE_H                 42
#define EMERY_DATE_ICON_X            14
#define EMERY_DATE_ICON_Y            10
#define EMERY_DATE_DAY_X             31
#define EMERY_DATE_DAY_Y             8
#define EMERY_DATE_MON_Y             27

#define EMERY_WEATHER_X              98
#define EMERY_WEATHER_Y              0
#define EMERY_WEATHER_W              102
#define EMERY_WEATHER_H              42
#define EMERY_WEATHER_ICON_CX        22
#define EMERY_WEATHER_ICON_CY        15
#define EMERY_WEATHER_ICON_FB_CX     16
#define EMERY_WEATHER_TEMP_X         42
#define EMERY_WEATHER_TEMP_Y         8
#define EMERY_WEATHER_TEMP_FB_X      36
#define EMERY_WEATHER_TEMP_FB_Y      10
#define EMERY_WEATHER_ROW1_MAX_X     96
#define EMERY_WEATHER_ROW2_MIN_X     2
#define EMERY_WEATHER_ROW2_MAX_X     96
#define EMERY_WEATHER_RANGE_Y        27
#define EMERY_WEATHER_RANGE_STEP_W   94
#define EMERY_WEATHER_STATUS_W       102
#define EMERY_WEATHER_STATUS_CY      21

#define EMERY_STRIPE_TOP_X           0
#define EMERY_STRIPE_TOP_Y           42
#define EMERY_STRIPE_TOP_W           200
#define EMERY_STRIPE_TOP_H           17

#define EMERY_TIME_X                 0
#define EMERY_TIME_Y                 59
#define EMERY_TIME_W                 200
#define EMERY_TIME_H                 42

#define EMERY_STRIPE_BOT_X           0
#define EMERY_STRIPE_BOT_Y           101
#define EMERY_STRIPE_BOT_W           200
#define EMERY_STRIPE_BOT_H           17

#define EMERY_DEXCOM_X               0
#define EMERY_DEXCOM_Y               118
#define EMERY_DEXCOM_W               200
#define EMERY_DEXCOM_H               84
#define EMERY_PLOT_X0_CENTERED       20
#define EMERY_PLOT_W_CENTERED        174
#define EMERY_PLOT_X0_OUTSIDE        26
#define EMERY_PLOT_W_OUTSIDE         168
#define EMERY_PLOT_Y0                6
#define EMERY_PLOT_H                 70
#define EMERY_Y_LABEL_MIN_X          2
#define EMERY_SAFE_WM_RIGHT_PAD      4
#define EMERY_HERO_LG_SCALE          90
#define EMERY_HERO_MD_SCALE          82
#define EMERY_HERO_SM_SCALE          72
#define EMERY_HERO_BASE_ARROW_DBL    34
#define EMERY_HERO_BASE_ARROW_SGL    32

#define EMERY_BATTERY_X              0
#define EMERY_BATTERY_Y              204
#define EMERY_BATTERY_W              200
#define EMERY_BATTERY_H              24

// emery Quick View constants
#define EMERY_QV_NORMAL_THRESHOLD_H  166
#define EMERY_QV_SQUEEZE_THRESHOLD_H 146
#define EMERY_QV_NORMAL_TOP_PAD      5
#define EMERY_QV_NORMAL_FADE_H       15
#define EMERY_QV_NORMAL_DEXCOM_GAP   4
#define EMERY_QV_MAX_FADE_H          17
#define EMERY_QV_MIN_DEXCOM_H        48
#define EMERY_QV_MIN_PLOT_H          36
#define EMERY_QV_OVERSHOOT_PLOT_Y0   4
#define EMERY_QV_OVERSHOOT_PLOT_PAD  14

// Compile-time bounds containment and non-overlap invariants for BOTH platforms
_Static_assert(GABBRO_DATE_X >= 0 && GABBRO_DATE_Y >= 0 &&
               GABBRO_DATE_X + GABBRO_DATE_W <= GABBRO_DISPLAY_W &&
               GABBRO_DATE_Y + GABBRO_DATE_H <= GABBRO_DISPLAY_H, "gabbro date out of bounds");
_Static_assert(GABBRO_WEATHER_X >= 0 && GABBRO_WEATHER_Y >= 0 &&
               GABBRO_WEATHER_X + GABBRO_WEATHER_W <= GABBRO_DISPLAY_W &&
               GABBRO_WEATHER_Y + GABBRO_WEATHER_H <= GABBRO_DISPLAY_H, "gabbro weather out of bounds");
_Static_assert(GABBRO_DATE_X + GABBRO_DATE_W <= GABBRO_WEATHER_X, "gabbro date/weather overlap");
_Static_assert(GABBRO_DATE_Y + GABBRO_DATE_H <= GABBRO_STRIPE_TOP_Y, "gabbro date/stripe_top overlap");
_Static_assert(GABBRO_WEATHER_Y + GABBRO_WEATHER_H <= GABBRO_STRIPE_TOP_Y, "gabbro weather/stripe_top overlap");
_Static_assert(GABBRO_STRIPE_TOP_Y + GABBRO_STRIPE_TOP_H <= GABBRO_TIME_Y, "gabbro stripe_top/time overlap");
_Static_assert(GABBRO_TIME_Y + GABBRO_TIME_H <= GABBRO_STRIPE_BOT_Y, "gabbro time/stripe_bot overlap");
_Static_assert(GABBRO_STRIPE_BOT_Y + GABBRO_STRIPE_BOT_H <= GABBRO_DEXCOM_Y, "gabbro stripe_bot/dexcom overlap");
_Static_assert(GABBRO_DEXCOM_Y + GABBRO_DEXCOM_H <= GABBRO_BATTERY_Y, "gabbro dexcom/battery overlap");
_Static_assert(GABBRO_BATTERY_X >= 0 && GABBRO_BATTERY_X + GABBRO_BATTERY_W <= GABBRO_DISPLAY_W &&
               GABBRO_BATTERY_Y + GABBRO_BATTERY_H <= GABBRO_DISPLAY_H, "gabbro battery out of bounds");
_Static_assert(GABBRO_PLOT_X0_CENTERED >= 0 &&
               GABBRO_PLOT_X0_CENTERED + GABBRO_PLOT_W_CENTERED <= GABBRO_DEXCOM_W &&
               GABBRO_PLOT_X0_OUTSIDE >= 0 &&
               GABBRO_PLOT_X0_OUTSIDE + GABBRO_PLOT_W_OUTSIDE <= GABBRO_DEXCOM_W &&
               GABBRO_PLOT_Y0 >= 0 && GABBRO_PLOT_Y0 + GABBRO_PLOT_H <= GABBRO_DEXCOM_H,
               "gabbro plot out of bounds");

_Static_assert(EMERY_DATE_X >= 0 && EMERY_DATE_Y >= 0 &&
               EMERY_DATE_X + EMERY_DATE_W <= EMERY_DISPLAY_W &&
               EMERY_DATE_Y + EMERY_DATE_H <= EMERY_DISPLAY_H, "emery date out of bounds");
_Static_assert(EMERY_WEATHER_X >= 0 && EMERY_WEATHER_Y >= 0 &&
               EMERY_WEATHER_X + EMERY_WEATHER_W <= EMERY_DISPLAY_W &&
               EMERY_WEATHER_Y + EMERY_WEATHER_H <= EMERY_DISPLAY_H, "emery weather out of bounds");
_Static_assert(EMERY_DATE_X + EMERY_DATE_W <= EMERY_WEATHER_X, "emery date/weather overlap");
_Static_assert(EMERY_DATE_Y + EMERY_DATE_H <= EMERY_STRIPE_TOP_Y, "emery date/stripe_top overlap");
_Static_assert(EMERY_WEATHER_Y + EMERY_WEATHER_H <= EMERY_STRIPE_TOP_Y, "emery weather/stripe_top overlap");
_Static_assert(EMERY_STRIPE_TOP_Y + EMERY_STRIPE_TOP_H <= EMERY_TIME_Y, "emery stripe_top/time overlap");
_Static_assert(EMERY_TIME_Y + EMERY_TIME_H <= EMERY_STRIPE_BOT_Y, "emery time/stripe_bot overlap");
_Static_assert(EMERY_STRIPE_BOT_Y + EMERY_STRIPE_BOT_H <= EMERY_DEXCOM_Y, "emery stripe_bot/dexcom overlap");
_Static_assert(EMERY_DEXCOM_Y + EMERY_DEXCOM_H <= EMERY_BATTERY_Y, "emery dexcom/battery overlap");
_Static_assert(EMERY_BATTERY_X >= 0 && EMERY_BATTERY_X + EMERY_BATTERY_W <= EMERY_DISPLAY_W &&
               EMERY_BATTERY_Y + EMERY_BATTERY_H <= EMERY_DISPLAY_H, "emery battery out of bounds");
_Static_assert(EMERY_PLOT_X0_CENTERED >= 0 &&
               EMERY_PLOT_X0_CENTERED + EMERY_PLOT_W_CENTERED <= EMERY_DEXCOM_W &&
               EMERY_PLOT_X0_OUTSIDE >= 0 &&
               EMERY_PLOT_X0_OUTSIDE + EMERY_PLOT_W_OUTSIDE <= EMERY_DEXCOM_W &&
               EMERY_PLOT_Y0 >= 0 && EMERY_PLOT_Y0 + EMERY_PLOT_H <= EMERY_DEXCOM_H,
               "emery plot out of bounds");

typedef struct {
  GRect top_fade;
  GRect time_frame;
  GRect bot_fade;
  GRect dexcom_frame;
  int plot_x0_centered;
  int plot_w_centered;
  int plot_x0_outside;
  int plot_w_outside;
  int plot_y0;
  int plot_h;
} CompactLayout;

static inline CompactLayout layout_compute_compact_gabbro(int unobstructed_h) {
  CompactLayout out;
  out.plot_x0_centered = GABBRO_QV_PLOT_X0_CENTERED;
  out.plot_w_centered = GABBRO_QV_PLOT_W_CENTERED;
  out.plot_x0_outside = GABBRO_QV_PLOT_X0_OUTSIDE;
  out.plot_w_outside = GABBRO_QV_PLOT_W_OUTSIDE;
  out.plot_y0 = GABBRO_QV_PLOT_Y0;

  int min_normal_h = GABBRO_QV_DEXCOM_Y + GABBRO_QV_MIN_DEXCOM_H; // 135
  if (unobstructed_h >= min_normal_h) {
    out.top_fade = GRect(0, GABBRO_QV_TOP_FADE_Y, GABBRO_DISPLAY_W, GABBRO_QV_TOP_FADE_H);
    out.time_frame = GRect(0, GABBRO_QV_TIME_Y, GABBRO_DISPLAY_W, GABBRO_QV_TIME_H);
    out.bot_fade = GRect(0, GABBRO_QV_BOT_FADE_Y, GABBRO_DISPLAY_W, GABBRO_QV_BOT_FADE_H);
    int dex_h = unobstructed_h - GABBRO_QV_DEXCOM_Y;
    if (dex_h < GABBRO_QV_MIN_DEXCOM_H) dex_h = GABBRO_QV_MIN_DEXCOM_H;
    if (dex_h > GABBRO_DEXCOM_H) dex_h = GABBRO_DEXCOM_H;
    int plot_h = dex_h - GABBRO_QV_PLOT_BOTTOM_PAD;
    if (plot_h < GABBRO_QV_MIN_PLOT_H) plot_h = GABBRO_QV_MIN_PLOT_H;
    if (out.plot_y0 + plot_h > dex_h) plot_h = (dex_h > out.plot_y0) ? (dex_h - out.plot_y0) : 0;
    out.dexcom_frame = GRect(0, GABBRO_QV_DEXCOM_Y, GABBRO_DISPLAY_W, dex_h);
    out.plot_h = plot_h;
    return out;
  }

  // Extreme overshoot (< 135px): drop fades, shift time up to y=14
  int time_y = GABBRO_QV_OVERSHOOT_TIME_Y;
  int dex_y = time_y + GABBRO_QV_TIME_H; // 55
  int dex_h = (unobstructed_h > dex_y) ? (unobstructed_h - dex_y) : 0;
  int plot_h = dex_h - GABBRO_QV_PLOT_BOTTOM_PAD;
  if (plot_h < GABBRO_QV_MIN_PLOT_H) plot_h = GABBRO_QV_MIN_PLOT_H;
  if (out.plot_y0 + plot_h > dex_h) plot_h = (dex_h > out.plot_y0) ? (dex_h - out.plot_y0) : 0;

  out.top_fade = GRect(0, time_y, GABBRO_DISPLAY_W, 0);
  out.time_frame = GRect(0, time_y, GABBRO_DISPLAY_W, GABBRO_QV_TIME_H);
  out.bot_fade = GRect(0, dex_y, GABBRO_DISPLAY_W, 0);
  out.dexcom_frame = GRect(0, dex_y, GABBRO_DISPLAY_W, dex_h);
  out.plot_h = plot_h;
  return out;
}

static inline CompactLayout layout_compute_compact_emery(int unobstructed_h) {
  CompactLayout out;
  out.plot_x0_centered = EMERY_PLOT_X0_CENTERED;
  out.plot_w_centered = EMERY_PLOT_W_CENTERED;
  out.plot_x0_outside = EMERY_PLOT_X0_OUTSIDE;
  out.plot_w_outside = EMERY_PLOT_W_OUTSIDE;

  if (unobstructed_h >= EMERY_QV_NORMAL_THRESHOLD_H) {
    int top_pad = EMERY_QV_NORMAL_TOP_PAD;                   // 5
    int fade_h = EMERY_QV_NORMAL_FADE_H;                     // 15 (top_fade: 5..19)
    int time_y = top_pad + fade_h;                           // 20 (time_frame: 20..61)
    int bot_y = time_y + EMERY_TIME_H;                       // 62 (bot_fade: 62..76)
    int dex_y = bot_y + fade_h + EMERY_QV_NORMAL_DEXCOM_GAP; // 81 (dexcom_frame: 81..164)
    out.top_fade = GRect(0, top_pad, EMERY_DISPLAY_W, fade_h);
    out.time_frame = GRect(0, time_y, EMERY_DISPLAY_W, EMERY_TIME_H);
    out.bot_fade = GRect(0, bot_y, EMERY_DISPLAY_W, fade_h);
    out.dexcom_frame = GRect(0, dex_y, EMERY_DISPLAY_W, EMERY_DEXCOM_H);
    out.plot_y0 = EMERY_PLOT_Y0;
    out.plot_h = EMERY_PLOT_H;
    return out;
  }

  if (unobstructed_h >= EMERY_QV_SQUEEZE_THRESHOLD_H) {
    int fade_h = (unobstructed_h - EMERY_TIME_H - EMERY_DEXCOM_H - 4) / 2;
    if (fade_h < 0) fade_h = 0;
    if (fade_h > EMERY_QV_MAX_FADE_H) fade_h = EMERY_QV_MAX_FADE_H;
    int top_pad = (unobstructed_h - 2 * fade_h - EMERY_TIME_H - EMERY_DEXCOM_H) / 2;
    if (top_pad < 0) top_pad = 0;
    int time_y = top_pad + fade_h;
    int bot_y = time_y + EMERY_TIME_H;
    int dex_y = bot_y + fade_h;
    out.top_fade = GRect(0, top_pad, EMERY_DISPLAY_W, fade_h);
    out.time_frame = GRect(0, time_y, EMERY_DISPLAY_W, EMERY_TIME_H);
    out.bot_fade = GRect(0, bot_y, EMERY_DISPLAY_W, fade_h);
    out.dexcom_frame = GRect(0, dex_y, EMERY_DISPLAY_W, EMERY_DEXCOM_H);
    out.plot_y0 = EMERY_PLOT_Y0;
    out.plot_h = EMERY_PLOT_H;
    return out;
  }

  // Extreme overshoot (< 146px): drop fades, pin time to y=0
  int dex_y = EMERY_TIME_H; // 42
  int avail = (unobstructed_h > dex_y) ? (unobstructed_h - dex_y) : 0;
  int dex_h = avail;
  if (dex_h < EMERY_QV_MIN_DEXCOM_H && unobstructed_h >= dex_y + EMERY_QV_MIN_DEXCOM_H) {
    dex_h = EMERY_QV_MIN_DEXCOM_H;
  }
  out.plot_y0 = EMERY_QV_OVERSHOOT_PLOT_Y0;
  int plot_h = dex_h - EMERY_QV_OVERSHOOT_PLOT_PAD;
  if (plot_h < EMERY_QV_MIN_PLOT_H) plot_h = EMERY_QV_MIN_PLOT_H;
  if (out.plot_y0 + plot_h > dex_h) plot_h = (dex_h > out.plot_y0) ? (dex_h - out.plot_y0) : 0;

  out.top_fade = GRect(0, 0, EMERY_DISPLAY_W, 0);
  out.time_frame = GRect(0, 0, EMERY_DISPLAY_W, EMERY_TIME_H);
  out.bot_fade = GRect(0, dex_y, EMERY_DISPLAY_W, 0);
  out.dexcom_frame = GRect(0, dex_y, EMERY_DISPLAY_W, dex_h);
  out.plot_h = plot_h;
  return out;
}

// Active platform aliases
#if defined(PBL_PLATFORM_EMERY)

#define LAYOUT_DISPLAY_W             EMERY_DISPLAY_W
#define LAYOUT_DISPLAY_H             EMERY_DISPLAY_H

#define LAYOUT_DATE_ICON_X           EMERY_DATE_ICON_X
#define LAYOUT_DATE_ICON_Y           EMERY_DATE_ICON_Y
#define LAYOUT_DATE_DAY_X            EMERY_DATE_DAY_X
#define LAYOUT_DATE_DAY_Y            EMERY_DATE_DAY_Y
#define LAYOUT_DATE_MON_Y            EMERY_DATE_MON_Y

#define LAYOUT_WEATHER_ICON_CX       EMERY_WEATHER_ICON_CX
#define LAYOUT_WEATHER_ICON_CY       EMERY_WEATHER_ICON_CY
#define LAYOUT_WEATHER_ICON_FB_CX    EMERY_WEATHER_ICON_FB_CX
#define LAYOUT_WEATHER_TEMP_X        EMERY_WEATHER_TEMP_X
#define LAYOUT_WEATHER_TEMP_Y        EMERY_WEATHER_TEMP_Y
#define LAYOUT_WEATHER_TEMP_FB_X     EMERY_WEATHER_TEMP_FB_X
#define LAYOUT_WEATHER_TEMP_FB_Y     EMERY_WEATHER_TEMP_FB_Y
#define LAYOUT_WEATHER_ROW1_MAX_X    EMERY_WEATHER_ROW1_MAX_X
#define LAYOUT_WEATHER_ROW2_MIN_X    EMERY_WEATHER_ROW2_MIN_X
#define LAYOUT_WEATHER_ROW2_MAX_X    EMERY_WEATHER_ROW2_MAX_X
#define LAYOUT_WEATHER_RANGE_Y       EMERY_WEATHER_RANGE_Y
#define LAYOUT_WEATHER_RANGE_STEP_W  EMERY_WEATHER_RANGE_STEP_W
#define LAYOUT_WEATHER_STATUS_W      EMERY_WEATHER_STATUS_W
#define LAYOUT_WEATHER_STATUS_CY     EMERY_WEATHER_STATUS_CY

#define LAYOUT_PLOT_X0_CENTERED      EMERY_PLOT_X0_CENTERED
#define LAYOUT_PLOT_W_CENTERED       EMERY_PLOT_W_CENTERED
#define LAYOUT_PLOT_X0_OUTSIDE       EMERY_PLOT_X0_OUTSIDE
#define LAYOUT_PLOT_W_OUTSIDE        EMERY_PLOT_W_OUTSIDE
#define LAYOUT_PLOT_Y0               EMERY_PLOT_Y0
#define LAYOUT_PLOT_H                EMERY_PLOT_H
#define LAYOUT_Y_LABEL_MIN_X         EMERY_Y_LABEL_MIN_X
#define LAYOUT_SAFE_WM_RIGHT_PAD     EMERY_SAFE_WM_RIGHT_PAD
#define LAYOUT_HERO_LG_SCALE         EMERY_HERO_LG_SCALE
#define LAYOUT_HERO_MD_SCALE         EMERY_HERO_MD_SCALE
#define LAYOUT_HERO_SM_SCALE         EMERY_HERO_SM_SCALE
#define LAYOUT_HERO_BASE_ARROW_DBL   EMERY_HERO_BASE_ARROW_DBL
#define LAYOUT_HERO_BASE_ARROW_SGL   EMERY_HERO_BASE_ARROW_SGL

#define LAYOUT_DATE_FRAME            GRect(EMERY_DATE_X, EMERY_DATE_Y, EMERY_DATE_W, EMERY_DATE_H)
#define LAYOUT_WEATHER_FRAME         GRect(EMERY_WEATHER_X, EMERY_WEATHER_Y, EMERY_WEATHER_W, EMERY_WEATHER_H)
#define LAYOUT_STRIPE_TOP_FRAME      GRect(EMERY_STRIPE_TOP_X, EMERY_STRIPE_TOP_Y, EMERY_STRIPE_TOP_W, EMERY_STRIPE_TOP_H)
#define LAYOUT_TIME_FRAME            GRect(EMERY_TIME_X, EMERY_TIME_Y, EMERY_TIME_W, EMERY_TIME_H)
#define LAYOUT_STRIPE_BOT_FRAME      GRect(EMERY_STRIPE_BOT_X, EMERY_STRIPE_BOT_Y, EMERY_STRIPE_BOT_W, EMERY_STRIPE_BOT_H)
#define LAYOUT_DEXCOM_FRAME          GRect(EMERY_DEXCOM_X, EMERY_DEXCOM_Y, EMERY_DEXCOM_W, EMERY_DEXCOM_H)
#define LAYOUT_BATTERY_FRAME         GRect(EMERY_BATTERY_X, EMERY_BATTERY_Y, EMERY_BATTERY_W, EMERY_BATTERY_H)

#define layout_compute_compact(h)    layout_compute_compact_emery(h)

#else

#define LAYOUT_DISPLAY_W             GABBRO_DISPLAY_W
#define LAYOUT_DISPLAY_H             GABBRO_DISPLAY_H

#define LAYOUT_DATE_ICON_X           GABBRO_DATE_ICON_X
#define LAYOUT_DATE_ICON_Y           GABBRO_DATE_ICON_Y
#define LAYOUT_DATE_DAY_X            GABBRO_DATE_DAY_X
#define LAYOUT_DATE_DAY_Y            GABBRO_DATE_DAY_Y
#define LAYOUT_DATE_MON_Y            GABBRO_DATE_MON_Y

#define LAYOUT_WEATHER_ICON_CX       GABBRO_WEATHER_ICON_CX
#define LAYOUT_WEATHER_ICON_CY       GABBRO_WEATHER_ICON_CY
#define LAYOUT_WEATHER_ICON_FB_CX    GABBRO_WEATHER_ICON_FB_CX
#define LAYOUT_WEATHER_TEMP_X        GABBRO_WEATHER_TEMP_X
#define LAYOUT_WEATHER_TEMP_Y        GABBRO_WEATHER_TEMP_Y
#define LAYOUT_WEATHER_TEMP_FB_X     GABBRO_WEATHER_TEMP_FB_X
#define LAYOUT_WEATHER_TEMP_FB_Y     GABBRO_WEATHER_TEMP_FB_Y
#define LAYOUT_WEATHER_ROW1_MAX_X    GABBRO_WEATHER_ROW1_MAX_X
#define LAYOUT_WEATHER_ROW2_MIN_X    GABBRO_WEATHER_ROW2_MIN_X
#define LAYOUT_WEATHER_ROW2_MAX_X    GABBRO_WEATHER_ROW2_MAX_X
#define LAYOUT_WEATHER_RANGE_Y       GABBRO_WEATHER_RANGE_Y
#define LAYOUT_WEATHER_RANGE_STEP_W  GABBRO_WEATHER_RANGE_STEP_W
#define LAYOUT_WEATHER_STATUS_W      GABBRO_WEATHER_STATUS_W
#define LAYOUT_WEATHER_STATUS_CY     GABBRO_WEATHER_STATUS_CY

#define LAYOUT_PLOT_X0_CENTERED      GABBRO_PLOT_X0_CENTERED
#define LAYOUT_PLOT_W_CENTERED       GABBRO_PLOT_W_CENTERED
#define LAYOUT_PLOT_X0_OUTSIDE       GABBRO_PLOT_X0_OUTSIDE
#define LAYOUT_PLOT_W_OUTSIDE        GABBRO_PLOT_W_OUTSIDE
#define LAYOUT_PLOT_Y0               GABBRO_PLOT_Y0
#define LAYOUT_PLOT_H                GABBRO_PLOT_H
#define LAYOUT_Y_LABEL_MIN_X         GABBRO_Y_LABEL_MIN_X
#define LAYOUT_SAFE_WM_RIGHT_PAD     GABBRO_SAFE_WM_RIGHT_PAD
#define LAYOUT_HERO_LG_SCALE         GABBRO_HERO_LG_SCALE
#define LAYOUT_HERO_MD_SCALE         GABBRO_HERO_MD_SCALE
#define LAYOUT_HERO_SM_SCALE         GABBRO_HERO_SM_SCALE
#define LAYOUT_HERO_BASE_ARROW_DBL   GABBRO_HERO_BASE_ARROW_DBL
#define LAYOUT_HERO_BASE_ARROW_SGL   GABBRO_HERO_BASE_ARROW_SGL

#define LAYOUT_DATE_FRAME            GRect(GABBRO_DATE_X, GABBRO_DATE_Y, GABBRO_DATE_W, GABBRO_DATE_H)
#define LAYOUT_WEATHER_FRAME         GRect(GABBRO_WEATHER_X, GABBRO_WEATHER_Y, GABBRO_WEATHER_W, GABBRO_WEATHER_H)
#define LAYOUT_STRIPE_TOP_FRAME      GRect(GABBRO_STRIPE_TOP_X, GABBRO_STRIPE_TOP_Y, GABBRO_STRIPE_TOP_W, GABBRO_STRIPE_TOP_H)
#define LAYOUT_TIME_FRAME            GRect(GABBRO_TIME_X, GABBRO_TIME_Y, GABBRO_TIME_W, GABBRO_TIME_H)
#define LAYOUT_STRIPE_BOT_FRAME      GRect(GABBRO_STRIPE_BOT_X, GABBRO_STRIPE_BOT_Y, GABBRO_STRIPE_BOT_W, GABBRO_STRIPE_BOT_H)
#define LAYOUT_DEXCOM_FRAME          GRect(GABBRO_DEXCOM_X, GABBRO_DEXCOM_Y, GABBRO_DEXCOM_W, GABBRO_DEXCOM_H)
#define LAYOUT_BATTERY_FRAME         GRect(GABBRO_BATTERY_X, GABBRO_BATTERY_Y, GABBRO_BATTERY_W, GABBRO_BATTERY_H)

#define layout_compute_compact(h)    layout_compute_compact_gabbro(h)

#endif
