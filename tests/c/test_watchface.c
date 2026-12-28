#define _POSIX_C_SOURCE 200809L
#include <assert.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#include "comms/poll_scheduler.h"
#include "display/cgm_plot_math.h"
#include "display/layout.h"
#include "display/theme_logic.h"
#include "display/time_format.h"

static void test_thresholds_validation_and_sanitize(void) {
  assert(cgm_thresholds_valid(60, 80, 180, 300) == true);
  assert(cgm_thresholds_valid(55, 70, 140, 220) == true);
  assert(cgm_thresholds_valid(40, 41, 399, 400) == true);

  /* Target Range and Plot Range are completely decoupled independent ranges within [40, 400] */
  assert(cgm_thresholds_valid(80, 80, 180, 240) == true);
  assert(cgm_thresholds_valid(60, 80, 180, 180) == true);
  assert(cgm_thresholds_valid(80, 80, 180, 180) == true);
  assert(cgm_thresholds_valid(40, 40, 400, 400) == true);
  assert(cgm_thresholds_valid(100, 80, 180, 300) == true);
  assert(cgm_thresholds_valid(60, 80, 180, 160) == true);
  assert(cgm_thresholds_valid(100, 70, 180, 150) == true);
  assert(cgm_thresholds_valid(200, 60, 120, 300) == true);

  /* Invalid within either range independently */
  assert(cgm_thresholds_valid(180, 80, 180, 180) == false);
  assert(cgm_thresholds_valid(220, 80, 180, 180) == false);
  assert(cgm_thresholds_valid(60, 180, 180, 240) == false);
  assert(cgm_thresholds_valid(60, 200, 180, 240) == false);

  assert(cgm_thresholds_valid(39, 80, 180, 240) == false);
  assert(cgm_thresholds_valid(-10, 80, 180, 240) == false);
  assert(cgm_thresholds_valid(60, 80, 180, 401) == false);

  /* Overlapping plot/target bounds map Y cleanly without division-by-zero */
  assert(cgm_map_y(80, 80, 180, CGM_PLOT_Y0, CGM_PLOT_H) == CGM_PLOT_Y_MAX);
  assert(cgm_map_y(180, 80, 180, CGM_PLOT_Y0, CGM_PLOT_H) == CGM_PLOT_Y0);
  assert(cgm_map_y(40, 80, 180, CGM_PLOT_Y0, CGM_PLOT_H) == CGM_PLOT_Y_MAX);
  assert(cgm_map_y(240, 80, 180, CGM_PLOT_Y0, CGM_PLOT_H) == CGM_PLOT_Y0);

  CgmThresholds out = { 0, 0, 0, 0 };
  cgm_thresholds_sanitize(&out, 55, 70, 140, 220);
  assert(out.plot_min == 55);
  assert(out.target_min == 70);
  assert(out.target_max == 140);
  assert(out.plot_max == 220);

  CgmThresholds invalid_cases[] = {
    { 0, 0, 0, 0 },
    { 240, 80, 180, 240 },
    { 260, 80, 180, 240 },
    { 60, 80, 80, 240 },
    { 39, 80, 180, 240 },
    { 60, 80, 180, 401 },
  };
  for (size_t i = 0; i < sizeof(invalid_cases) / sizeof(invalid_cases[0]); i++) {
    CgmThresholds sanitized = { 0, 0, 0, 0 };
    cgm_thresholds_sanitize(&sanitized,
                            invalid_cases[i].plot_min,
                            invalid_cases[i].target_min,
                            invalid_cases[i].target_max,
                            invalid_cases[i].plot_max);
    assert(sanitized.plot_min == 60);
    assert(sanitized.target_min == 80);
    assert(sanitized.target_max == 180);
    assert(sanitized.plot_max == 240);
  }

  cgm_thresholds_sanitize(NULL, 60, 80, 180, 240);
}

static void test_map_y(void) {
  const int y0 = CGM_PLOT_Y0;       /* 5 */
  const int h = CGM_PLOT_H;         /* 60 -> bottom = 64, top = 5 */
  const int y_bot = CGM_PLOT_Y_MAX; /* 64 */

  int y_min = cgm_map_y(60, 60, 240, y0, h);
  int y_max = cgm_map_y(240, 60, 240, y0, h);
  assert(y_min == y_bot);
  assert(y_max == y0);

  assert(cgm_map_y(30, 60, 240, y0, h) == y_min);
  assert(cgm_map_y(0, 60, 240, y0, h) == y_min);
  assert(cgm_map_y(342, 60, 240, y0, h) == y_max);
  assert(cgm_map_y(500, 60, 240, y0, h) == y_max);

  int y_80 = cgm_map_y(80, 60, 240, y0, h);
  int y_180 = cgm_map_y(180, 60, 240, y0, h);
  assert(y_min > y_80 && y_80 > y_180 && y_180 > y_max);

  assert(cgm_map_y(55, 55, 220, y0, h) == y_bot);
  assert(cgm_map_y(20, 55, 220, y0, h) == y_bot);
  assert(cgm_map_y(220, 55, 220, y0, h) == y0);
  assert(cgm_map_y(300, 55, 220, y0, h) == y0);

  /* Overflow-safe large int32 range (round half up for midpoint) */
  assert(cgm_map_y(0, -1500000000, 1500000000, y0, h) == (y0 + h - 1 - (h / 2)));
}

static void test_decode_shift_and_delta_history(void) {
  /* 1) Variable-length decode: 24 bins (48B) left-aligned into out[0..23] */
  uint8_t raw24[48];
  for (size_t i = 0; i < 24; i++) {
    uint16_t v = (uint16_t)(90 + i * 5);
    raw24[2 * i] = (uint8_t)(v & 0xFFu);
    raw24[2 * i + 1] = (uint8_t)((v >> 8) & 0xFFu);
  }
  uint16_t bins24[CGM_MAX_HISTORY_LEN];
  assert(cgm_decode_history_bytes(raw24, sizeof(raw24), bins24) == 24);
  assert(bins24[0] == 90u);
  assert(bins24[23] == 205u);
  assert(bins24[24] == CGM_MISSING_VALUE);
  assert(bins24[CGM_MAX_HISTORY_LEN - 1] == CGM_MISSING_VALUE);

  /* 2) Full 72-bin (144B, 6h) decode + invalid byte lengths */
  uint8_t raw72[CGM_MAX_HISTORY_LEN * 2];
  for (size_t i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    uint16_t v = (i % 5 == 0) ? 0xFFFFu : (uint16_t)(80 + i * 3);
    raw72[2 * i] = (uint8_t)(v & 0xFFu);
    raw72[2 * i + 1] = (uint8_t)((v >> 8) & 0xFFu);
  }
  raw72[2 * 71] = 0x56;
  raw72[2 * 71 + 1] = 0x01; /* 342 */

  uint16_t bins[CGM_MAX_HISTORY_LEN];
  size_t count = cgm_decode_history_bytes(raw72, sizeof(raw72), bins);
  assert(count == 72);
  assert(bins[0] == 0xFFFFu);
  assert(bins[1] == 83u);
  assert(bins[5] == 0xFFFFu);
  assert(bins[71] == 342u);

  /* Odd, too short (<6 bins), too long (>72 bins), NULL */
  assert(cgm_decode_history_bytes(raw72, 10, bins) == 0);
  assert(cgm_decode_history_bytes(raw72, 47, bins) == 0);
  assert(cgm_decode_history_bytes(raw72, 146, bins) == 0);
  assert(cgm_decode_history_bytes(raw72, 0, bins) == 0);
  assert(cgm_decode_history_bytes(NULL, 48, bins) == 0);
  assert(cgm_decode_history_bytes(raw72, 48, NULL) == 0);

  /* Re-decode 72 bins */
  assert(cgm_decode_history_bytes(raw72, sizeof(raw72), bins) == 72);
  uint16_t shifted[CGM_MAX_HISTORY_LEN];
  const int anchor = 1700000000;

  assert(cgm_shift_history(bins, anchor, anchor - 60, shifted) == 0);
  assert(shifted[71] == 342u);
  assert(cgm_shift_history(bins, anchor, anchor + 149, shifted) == 0);
  assert(shifted[71] == 342u);

  assert(cgm_shift_history(bins, anchor, anchor + 300, shifted) == 1);
  assert(shifted[71] == CGM_MISSING_VALUE);
  assert(shifted[70] == 342u);
  assert(shifted[0] == 83u);

  assert(cgm_shift_history(bins, anchor, anchor + 3600, shifted) == 12);
  assert(shifted[59] == 342u);
  for (int i = 60; i < 72; i++) {
    assert(shifted[i] == CGM_MISSING_VALUE);
  }

  assert(cgm_shift_history(bins, anchor, anchor + 22000, shifted) == 72);
  for (int i = 0; i < 72; i++) {
    assert(shifted[i] == CGM_MISSING_VALUE);
  }

  /* Display shift holds 0 during fresh <360s cycle (6m), then shifts cleanly by floor(age / 300) */
  assert(cgm_compute_display_shift(anchor, anchor, anchor + 150) == 0);
  assert(cgm_compute_display_shift(anchor, anchor, anchor + 300) == 0);
  assert(cgm_compute_display_shift(anchor, anchor, anchor + 359) == 0);
  assert(cgm_compute_display_shift(anchor, anchor, anchor + 360) == 1);
  assert(cgm_compute_display_shift(anchor, anchor, anchor + 599) == 1);
  assert(cgm_compute_display_shift(anchor, anchor, anchor + 600) == 2);
  assert(cgm_compute_display_shift(anchor, anchor, anchor + 1500) == 5);
  assert(cgm_compute_display_shift(anchor, anchor, anchor + 21600) == 72);

  assert(cgm_shift_history_display(bins, anchor, anchor, anchor + 359, shifted) == 0);
  assert(shifted[71] == 342u);
  assert(cgm_shift_history_display(bins, anchor, anchor, anchor + 360, shifted) == 1);
  assert(shifted[71] == CGM_MISSING_VALUE);
  assert(shifted[70] == 342u);

  /* Delta append across 72-bin buffer */
  uint16_t delta_hist[CGM_MAX_HISTORY_LEN];
  memcpy(delta_hist, bins, sizeof(delta_hist));
  cgm_append_delta_reading(delta_hist, anchor, anchor + 300, anchor + 300, 195);
  assert(delta_hist[71] == 195u);
  assert(delta_hist[70] == 342u);
  assert(delta_hist[0] == 83u);

  /* Delayed delta append clamps >1000 */
  cgm_append_delta_reading(delta_hist, anchor + 300, anchor + 900, anchor + 600, 1500);
  assert(delta_hist[71] == CGM_MISSING_VALUE);
  assert(delta_hist[70] == 1000u);
  assert(delta_hist[69] == 195u);
  assert(delta_hist[68] == 342u);

  /* Backward-clock delta append clears prior epoch */
  cgm_append_delta_reading(delta_hist, anchor + 900, anchor + 300, anchor + 300, 111);
  assert(delta_hist[71] == 111u);
  for (int i = 0; i < 71; i++) {
    assert(delta_hist[i] == CGM_MISSING_VALUE);
  }
}

static void test_format_dexcom_value_and_age(void) {
  char buf[16];

  cgm_format_dexcom_value(39, buf, sizeof(buf));
  assert(strcmp(buf, "LOW") == 0);
  cgm_format_dexcom_value(20, buf, sizeof(buf));
  assert(strcmp(buf, "LOW") == 0);

  cgm_format_dexcom_value(40, buf, sizeof(buf));
  assert(strcmp(buf, "40") == 0);
  cgm_format_dexcom_value(128, buf, sizeof(buf));
  assert(strcmp(buf, "128") == 0);
  cgm_format_dexcom_value(400, buf, sizeof(buf));
  assert(strcmp(buf, "400") == 0);

  cgm_format_dexcom_value(401, buf, sizeof(buf));
  assert(strcmp(buf, "HIGH") == 0);
  cgm_format_dexcom_value(550, buf, sizeof(buf));
  assert(strcmp(buf, "HIGH") == 0);

  /* Omit age completely while fresh (<360s / <6m), then "6M".."59M", then "1H+", "WAIT" on invalid/future clock */
  const int base_ts = 1700000000;
  cgm_format_dexcom_age(0, base_ts, buf, sizeof(buf));
  assert(strcmp(buf, "WAIT") == 0);
  cgm_format_dexcom_age(base_ts + 3600, base_ts, buf, sizeof(buf));
  assert(strcmp(buf, "WAIT") == 0);
  cgm_format_dexcom_age(base_ts + 45, base_ts, buf, sizeof(buf));
  assert(strcmp(buf, "") == 0);
  cgm_format_dexcom_age(base_ts + 60, base_ts, buf, sizeof(buf));
  assert(strcmp(buf, "") == 0);
  cgm_format_dexcom_age(base_ts + 61, base_ts, buf, sizeof(buf));
  assert(strcmp(buf, "WAIT") == 0);
  cgm_format_dexcom_age(base_ts, base_ts, buf, sizeof(buf));
  assert(strcmp(buf, "") == 0);
  cgm_format_dexcom_age(base_ts, base_ts + 359, buf, sizeof(buf));
  assert(strcmp(buf, "") == 0);
  cgm_format_dexcom_age(base_ts, base_ts + 360, buf, sizeof(buf));
  assert(strcmp(buf, "6M") == 0);
  cgm_format_dexcom_age(base_ts, base_ts + 480, buf, sizeof(buf));
  assert(strcmp(buf, "8M") == 0);
  cgm_format_dexcom_age(base_ts, base_ts + 1500, buf, sizeof(buf));
  assert(strcmp(buf, "25M") == 0);
  cgm_format_dexcom_age(base_ts, base_ts + 3599, buf, sizeof(buf));
  assert(strcmp(buf, "59M") == 0);
  cgm_format_dexcom_age(base_ts, base_ts + 3600, buf, sizeof(buf));
  assert(strcmp(buf, "1H+") == 0);
  cgm_format_dexcom_age(base_ts, base_ts + 7200, buf, sizeof(buf));
  assert(strcmp(buf, "1H+") == 0);
}

static void test_window_and_x_labels(void) {
  assert(cgm_sanitize_window_min(0) == 120);
  assert(cgm_sanitize_window_min(15) == 120);
  assert(cgm_sanitize_window_min(30) == 30);
  assert(cgm_sanitize_window_min(90) == 90);
  assert(cgm_sanitize_window_min(120) == 120);
  assert(cgm_sanitize_window_min(360) == 360);
  assert(cgm_sanitize_window_min(400) == 120);
  assert(cgm_sanitize_window_min(100) == 90);
  assert(cgm_sanitize_window_min(105) == 120);

  char l[8], m[8], r[8];
  cgm_format_x_axis_labels(30, l, m, r);
  assert(strcmp(l, "-0.5h") == 0 && strcmp(m, "-0.25h") == 0 && strcmp(r, "0") == 0);
  cgm_format_x_axis_labels(60, l, m, r);
  assert(strcmp(l, "-1h") == 0 && strcmp(m, "-0.5h") == 0 && strcmp(r, "0") == 0);
  cgm_format_x_axis_labels(90, l, m, r);
  assert(strcmp(l, "-1.5h") == 0 && strcmp(m, "-0.75h") == 0 && strcmp(r, "0") == 0);
  cgm_format_x_axis_labels(120, l, m, r);
  assert(strcmp(l, "-2h") == 0 && strcmp(m, "-1h") == 0 && strcmp(r, "0") == 0);
  cgm_format_x_axis_labels(150, l, m, r);
  assert(strcmp(l, "-2.5h") == 0 && strcmp(m, "-1.25h") == 0 && strcmp(r, "0") == 0);
  cgm_format_x_axis_labels(180, l, m, r);
  assert(strcmp(l, "-3h") == 0 && strcmp(m, "-1.5h") == 0 && strcmp(r, "0") == 0);
  cgm_format_x_axis_labels(240, l, m, r);
  assert(strcmp(l, "-4h") == 0 && strcmp(m, "-2h") == 0 && strcmp(r, "0") == 0);
  cgm_format_x_axis_labels(360, l, m, r);
  assert(strcmp(l, "-6h") == 0 && strcmp(m, "-3h") == 0 && strcmp(r, "0") == 0);
  l[0] = m[0] = '\0';
  cgm_format_x_axis_labels(120, l, m, NULL);
  assert(strcmp(l, "-2h") == 0 && strcmp(m, "-1h") == 0);
}

static void test_theme_schedule_and_clinical_stripe(void) {
  /* Fixed modes */
  assert(theme_resolve_is_dark(THEME_MODE_LIGHT, 20, 7, 23) == false);
  assert(theme_resolve_is_dark(THEME_MODE_DARK, 20, 7, 12) == true);

  /* Overnight wrap-around schedule (20:00 -> 07:00) */
  assert(theme_resolve_is_dark(THEME_MODE_AUTO, 20, 7, 19) == false);
  assert(theme_resolve_is_dark(THEME_MODE_AUTO, 20, 7, 20) == true);
  assert(theme_resolve_is_dark(THEME_MODE_AUTO, 20, 7, 0) == true);
  assert(theme_resolve_is_dark(THEME_MODE_AUTO, 20, 7, 6) == true);
  assert(theme_resolve_is_dark(THEME_MODE_AUTO, 20, 7, 7) == false);
  assert(theme_resolve_is_dark(THEME_MODE_AUTO, 20, 7, 12) == false);

  /* Daytime schedule (09:00 -> 17:00) */
  assert(theme_resolve_is_dark(THEME_MODE_AUTO, 9, 17, 8) == false);
  assert(theme_resolve_is_dark(THEME_MODE_AUTO, 9, 17, 9) == true);
  assert(theme_resolve_is_dark(THEME_MODE_AUTO, 9, 17, 16) == true);
  assert(theme_resolve_is_dark(THEME_MODE_AUTO, 9, 17, 17) == false);

  /* Equal start/end -> never dark */
  assert(theme_resolve_is_dark(THEME_MODE_AUTO, 12, 12, 12) == false);

  /* Clinical matrix: defaults 80..180 */
  assert(cgm_clinical_state(0, 4, 80, 180) == CLINICAL_STRIPE_NONE);
  assert(cgm_clinical_state(120, 0, 80, 180) == CLINICAL_STRIPE_NONE);

  /* In-range (80..180) */
  assert(cgm_clinical_state(120, 1, 80, 180) == CLINICAL_STRIPE_INTENSE_BLUE);
  assert(cgm_clinical_state(120, 2, 80, 180) == CLINICAL_STRIPE_LIGHT_BLUE);
  assert(cgm_clinical_state(120, 3, 80, 180) == CLINICAL_STRIPE_GREEN);
  assert(cgm_clinical_state(120, 4, 80, 180) == CLINICAL_STRIPE_GREEN);
  assert(cgm_clinical_state(120, 5, 80, 180) == CLINICAL_STRIPE_GREEN);
  assert(cgm_clinical_state(120, 6, 80, 180) == CLINICAL_STRIPE_ORANGE);
  assert(cgm_clinical_state(120, 7, 80, 180) == CLINICAL_STRIPE_RED);

  /* Above-range (>180): rising/flat -> IBL, dropping -> GRN */
  for (int tr = 1; tr <= 4; tr++) {
    assert(cgm_clinical_state(220, tr, 80, 180) == CLINICAL_STRIPE_INTENSE_BLUE);
  }
  for (int tr = 5; tr <= 7; tr++) {
    assert(cgm_clinical_state(220, tr, 80, 180) == CLINICAL_STRIPE_GREEN);
  }

  /* Below-range (<80): dropping/flat -> RED, rising -> GRN */
  for (int tr = 1; tr <= 3; tr++) {
    assert(cgm_clinical_state(65, tr, 80, 180) == CLINICAL_STRIPE_GREEN);
  }
  for (int tr = 4; tr <= 7; tr++) {
    assert(cgm_clinical_state(65, tr, 80, 180) == CLINICAL_STRIPE_RED);
  }
}

static void test_format_time_and_date(void) {
  char buf[16];
  char day[8];
  char mon[16];
  struct tm t;

  memset(&t, 0, sizeof(t));
  t.tm_hour = 4;
  t.tm_min = 8;
  format_time_12h_24h(&t, false, buf, sizeof(buf));
  assert(strcmp(buf, "4:08") == 0);
  format_time_12h_24h(&t, true, buf, sizeof(buf));
  assert(strcmp(buf, "04:08") == 0);

  t.tm_hour = 12;
  t.tm_min = 8;
  format_time_12h_24h(&t, false, buf, sizeof(buf));
  assert(strcmp(buf, "12:08") == 0);
  format_time_12h_24h(&t, true, buf, sizeof(buf));
  assert(strcmp(buf, "12:08") == 0);

  t.tm_hour = 0;
  t.tm_min = 5;
  format_time_12h_24h(&t, false, buf, sizeof(buf));
  assert(strcmp(buf, "12:05") == 0);
  format_time_12h_24h(&t, true, buf, sizeof(buf));
  assert(strcmp(buf, "00:05") == 0);

  t.tm_hour = 16;
  t.tm_min = 8;
  format_time_12h_24h(&t, false, buf, sizeof(buf));
  assert(strcmp(buf, "4:08") == 0);
  format_time_12h_24h(&t, true, buf, sizeof(buf));
  assert(strcmp(buf, "16:08") == 0);

  t.tm_year = 126;
  t.tm_mon = 4;
  t.tm_mday = 5;
  t.tm_wday = 2;
  format_date_strings(&t, day, sizeof(day), mon, sizeof(mon));
  assert(strcmp(day, "TUE") == 0);
  assert(strcmp(mon, "MAY 5") == 0);

  t.tm_mon = 8;
  t.tm_mday = 30;
  t.tm_wday = 3;
  format_date_strings(&t, day, sizeof(day), mon, sizeof(mon));
  assert(strcmp(day, "WED") == 0);
  assert(strcmp(mon, "SEP 30") == 0);

  /* Out-of-bounds tm_wday/tm_mon safely fall back without UB */
  t.tm_mon = 99;
  t.tm_mday = 0;
  t.tm_wday = -5;
  format_date_strings(&t, day, sizeof(day), mon, sizeof(mon));
  assert(strcmp(day, "SUN") == 0);
  assert(strcmp(mon, "JAN 1") == 0);
}

static void test_poll_scheduler(void) {
  PollScheduler s;
  int32_t t0 = 1700000000;

  /* 1) Normal healthy 6m Dexcom + daytime 30m Weather coalesced onto Dexcom window */
  poll_scheduler_init(&s, t0, t0 - 20, t0);
  assert(poll_scheduler_tick(&s, t0 + 60, true, POLL_DEXCOM_OK, t0 - 20, POLL_WEATHER_OK, 12, false) == 0);
  assert(poll_scheduler_tick(&s, t0 + 330, true, POLL_DEXCOM_OK, t0 - 20, POLL_WEATHER_OK, 12, false) == 0);
  assert(poll_scheduler_tick(&s, t0 + 340, true, POLL_DEXCOM_OK, t0 - 20, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  poll_scheduler_on_dexcom_result(&s, t0 + 342, POLL_DEXCOM_OK, t0 + 320);
  assert(s.dexcom_backoff_s == POLL_DEXCOM_MIN_BACKOFF_SEC);

  /* Weather deferral on non-Dexcom minute & piggyback when Dexcom wakes */
  poll_scheduler_init(&s, t0, t0 + 1600, t0);
  /* At t0 + 1800, weather is 30m old, but Dexcom isn't due until t0 + 1960 -> defer Weather! */
  assert(poll_scheduler_tick(&s, t0 + 1800, true, POLL_DEXCOM_OK, t0 + 1600, POLL_WEATHER_OK, 14, false) == 0);
  /* At t0 + 1960, Dexcom wakes AND piggybacks Weather in ONE combined radio wake (mask = 3)! */
  assert(poll_scheduler_tick(&s, t0 + 1960, true, POLL_DEXCOM_OK, t0 + 1600, POLL_WEATHER_OK, 14, false) ==
         (POLL_FLAG_DEXCOM | POLL_FLAG_WEATHER));

  /* Early piggyback when Dexcom wakes at weather_age >= 1650s (1800 - 150) — NOT at 1530s! */
  poll_scheduler_init(&s, t0, t0 + 1170, t0);
  assert(poll_scheduler_tick(&s, t0 + 1530, true, POLL_DEXCOM_OK, t0 + 1170, POLL_WEATHER_OK, 14, false) ==
         POLL_FLAG_DEXCOM);
  poll_scheduler_init(&s, t0, t0 + 1290, t0);
  assert(poll_scheduler_tick(&s, t0 + 1650, true, POLL_DEXCOM_OK, t0 + 1290, POLL_WEATHER_OK, 14, false) ==
         (POLL_FLAG_DEXCOM | POLL_FLAG_WEATHER));

  /* Overnight (00:00..05:59) & charging throttle Weather to 2h while keeping 6m Dexcom */
  poll_scheduler_init(&s, t0, t0 + 1600, t0);
  /* At 2 AM, 30m later (t0 + 1960): Dexcom polls, Weather stays quiet! */
  assert(poll_scheduler_tick(&s, t0 + 1960, true, POLL_DEXCOM_OK, t0 + 1600, POLL_WEATHER_OK, 2, false) == POLL_FLAG_DEXCOM);
  poll_scheduler_on_dexcom_result(&s, t0 + 1962, POLL_DEXCOM_OK, t0 + 1950);
  /* While charging at 2 PM, 1h later (t0 + 3600): Dexcom polls, Weather stays quiet! */
  assert(poll_scheduler_tick(&s, t0 + 3600, true, POLL_DEXCOM_OK, t0 + 3200, POLL_WEATHER_OK, 14, true) == POLL_FLAG_DEXCOM);
  /* At 2h mark (t0 + 7050 >= 7200 - 150): Weather piggybacks onto Dexcom! (6900 stays quiet!) */
  poll_scheduler_on_dexcom_result(&s, t0 + 3602, POLL_DEXCOM_OK, t0 + 6540);
  assert(poll_scheduler_tick(&s, t0 + 6900, true, POLL_DEXCOM_OK, t0 + 6540, POLL_WEATHER_OK, 2, false) ==
         POLL_FLAG_DEXCOM);
  poll_scheduler_init(&s, t0, t0 + 6690, t0);
  assert(poll_scheduler_tick(&s, t0 + 7050, true, POLL_DEXCOM_OK, t0 + 6690, POLL_WEATHER_OK, 2, false) ==
         (POLL_FLAG_DEXCOM | POLL_FLAG_WEATHER));

  /* 2) Delayed reading backs off exponentially (60 -> 120 -> 240 -> 480 -> 900) and preserves request-sent ts */
  poll_scheduler_init(&s, t0, t0 - 20, t0);
  int32_t stale_ts = t0 - 20;
  int32_t t = stale_ts + 360;
  assert(poll_scheduler_tick(&s, t, true, POLL_DEXCOM_OK, stale_ts, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  poll_scheduler_on_dexcom_result(&s, t + 2, POLL_DEXCOM_OK, stale_ts);
  assert(s.dexcom_backoff_s == 120);
  assert(s.last_dexcom_req == t); /* +2s reply RTT must NOT slip backoff onto next minute tick! */
  assert(poll_scheduler_tick(&s, t + 60, true, POLL_DEXCOM_OK, stale_ts, POLL_WEATHER_OK, 12, false) == 0);
  assert(poll_scheduler_tick(&s, t + 120, true, POLL_DEXCOM_OK, stale_ts, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  poll_scheduler_on_dexcom_result(&s, t + 122, POLL_DEXCOM_OK, stale_ts);
  assert(s.dexcom_backoff_s == 240);
  poll_scheduler_on_dexcom_result(&s, t + 400, POLL_DEXCOM_OK, stale_ts);
  assert(s.dexcom_backoff_s == 480);
  poll_scheduler_on_dexcom_result(&s, t + 900, POLL_DEXCOM_OK, stale_ts);
  assert(s.dexcom_backoff_s == 900);
  poll_scheduler_on_dexcom_result(&s, t + 902, POLL_DEXCOM_OK, t + 890);
  assert(s.dexcom_backoff_s == 60);

  /* 3) DEXCOM_STATUS_NONE backs off 60 -> 120 -> 240 -> 480 -> 900 */
  poll_scheduler_init(&s, t0, 0, t0);
  poll_scheduler_on_dexcom_result(&s, t0 + 5, POLL_DEXCOM_NONE, 0);
  assert(s.dexcom_backoff_s == 120);
  assert(poll_scheduler_tick(&s, t0 + 65, true, POLL_DEXCOM_NONE, 0, POLL_WEATHER_OK, 12, false) == 0);
  assert(poll_scheduler_tick(&s, t0 + 125, true, POLL_DEXCOM_NONE, 0, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  poll_scheduler_on_dexcom_result(&s, t0 + 127, POLL_DEXCOM_NONE, 0);
  assert(s.dexcom_backoff_s == 240);

  /* 4) Dropped AppMessage backs off instead of 60s/120s spam */
  poll_scheduler_init(&s, t0, 0, t0);
  assert(poll_scheduler_tick(&s, t0 + 60, true, POLL_DEXCOM_SYNC, 0, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  assert(s.dexcom_awaiting_reply == true);
  assert(poll_scheduler_tick(&s, t0 + 120, true, POLL_DEXCOM_SYNC, 0, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  assert(s.dexcom_backoff_s == 120);
  assert(poll_scheduler_tick(&s, t0 + 180, true, POLL_DEXCOM_SYNC, 0, POLL_WEATHER_OK, 12, false) == 0);
  assert(poll_scheduler_tick(&s, t0 + 240, true, POLL_DEXCOM_SYNC, 0, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  assert(s.dexcom_backoff_s == 240);

  /* 5) AUTH_ERR and SETUP pause automatic polling (rapid flap stays paused; sustained disconnect checks once) */
  poll_scheduler_init(&s, t0, 0, t0);
  poll_scheduler_on_dexcom_result(&s, t0 + 2, POLL_DEXCOM_AUTH_ERR, 0);
  assert(poll_scheduler_tick(&s, t0 + 1000, true, POLL_DEXCOM_AUTH_ERR, 0, POLL_WEATHER_OK, 12, false) == 0);
  poll_scheduler_on_bt_disconnect(&s, t0 + 1100);
  assert((poll_scheduler_on_bt_reconnect(&s, t0 + 1200, POLL_DEXCOM_AUTH_ERR, 0, POLL_WEATHER_OK, 12, false) & POLL_FLAG_DEXCOM) == 0);
  poll_scheduler_on_bt_disconnect(&s, t0 + 1210);
  assert((poll_scheduler_on_bt_reconnect(&s, t0 + 1600, POLL_DEXCOM_AUTH_ERR, 0, POLL_WEATHER_OK, 12, false) & POLL_FLAG_DEXCOM) != 0);
  assert((poll_scheduler_tick(&s, t0 + 2000, true, POLL_DEXCOM_SETUP, 0, POLL_WEATHER_OK, 12, false) & POLL_FLAG_DEXCOM) == 0);
  poll_scheduler_on_bt_disconnect(&s, t0 + 2100);
  assert((poll_scheduler_on_bt_reconnect(&s, t0 + 2150, POLL_DEXCOM_SETUP, 0, POLL_WEATHER_OK, 12, false) & POLL_FLAG_DEXCOM) == 0);
  /* NO_PLUGIN pauses polling identically to SETUP (0 ticks; rapid flap paused; sustained reconnect checks once) */
  poll_scheduler_init(&s, t0, 0, t0);
  poll_scheduler_on_dexcom_result(&s, t0 + 2, POLL_DEXCOM_NO_PLUGIN, 0);
  assert((poll_scheduler_tick(&s, t0 + 3000, true, POLL_DEXCOM_NO_PLUGIN, 0, POLL_WEATHER_OK, 12, false) & POLL_FLAG_DEXCOM) == 0);
  poll_scheduler_on_bt_disconnect(&s, t0 + 3100);
  assert((poll_scheduler_on_bt_reconnect(&s, t0 + 3200, POLL_DEXCOM_NO_PLUGIN, 0, POLL_WEATHER_OK, 12, false) & POLL_FLAG_DEXCOM) == 0);
  poll_scheduler_on_bt_disconnect(&s, t0 + 3210);
  assert((poll_scheduler_on_bt_reconnect(&s, t0 + 3600, POLL_DEXCOM_NO_PLUGIN, 0, POLL_WEATHER_OK, 12, false) & POLL_FLAG_DEXCOM) != 0);
  /* Optional weather DISABLED pauses polling and BT reconnect */
  assert((poll_scheduler_tick(&s, t0 + 9000, true, POLL_DEXCOM_SETUP, 0, POLL_WEATHER_DISABLED, 12, false) & POLL_FLAG_WEATHER) == 0);
  assert((poll_scheduler_on_bt_reconnect(&s, t0 + 9500, POLL_DEXCOM_SETUP, 0, POLL_WEATHER_DISABLED, 12, false) & POLL_FLAG_WEATHER) == 0);

  /* 6) Backward RTC clock jump clamps ALL 4 timestamps AND wakes active POLL_DEXCOM_OK immediately */
  poll_scheduler_init(&s, t0, t0 - 10, t0);
  int32_t jumped_back = t0 - 7200;
  assert(poll_scheduler_tick(&s, jumped_back, true, POLL_DEXCOM_OK, t0 - 10, POLL_WEATHER_OK, 12, false) == 0);
  assert(s.last_weather_fetch == jumped_back);
  assert(s.last_weather_req == jumped_back);
  assert(s.last_dexcom_req == jumped_back);
  /* 60s later, even though dexcom_ts (t0 - 10) is >7000s in the future, Dexcom MUST wake immediately! */
  assert(poll_scheduler_tick(&s, jumped_back + 60, true, POLL_DEXCOM_OK, t0 - 10, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  assert((poll_scheduler_tick(&s, jumped_back + 1800, true, POLL_DEXCOM_SETUP, 0, POLL_WEATHER_OK, 12, false) & POLL_FLAG_WEATHER) != 0);

  /* 7) BT disconnected never emits requests */
  poll_scheduler_init(&s, t0, 0, 0);
  assert(poll_scheduler_tick(&s, t0 + 3600, false, POLL_DEXCOM_SYNC, 0, POLL_WEATHER_SYNC, 12, false) == 0);

  /* 8) Weather NET_ERR exponential backoff (120 -> 240 -> 480 -> 960 -> 1800) & OK reset */
  poll_scheduler_init(&s, t0, t0 - 10, t0);
  poll_scheduler_on_weather_result(&s, t0 + 10, POLL_WEATHER_NET_ERR);
  assert(s.weather_backoff_s == 240);
  assert(poll_scheduler_tick(&s, t0 + 130, true, POLL_DEXCOM_SETUP, 0, POLL_WEATHER_NET_ERR, 12, false) == 0);
  assert(poll_scheduler_tick(&s, t0 + 250, true, POLL_DEXCOM_SETUP, 0, POLL_WEATHER_NET_ERR, 12, false) == POLL_FLAG_WEATHER);
  poll_scheduler_on_weather_result(&s, t0 + 255, POLL_WEATHER_NET_ERR);
  assert(s.weather_backoff_s == 480);
  poll_scheduler_on_weather_result(&s, t0 + 800, POLL_WEATHER_NET_ERR);
  assert(s.weather_backoff_s == 960);
  poll_scheduler_on_weather_result(&s, t0 + 2000, POLL_WEATHER_NET_ERR);
  assert(s.weather_backoff_s == 1800);
  poll_scheduler_on_weather_result(&s, t0 + 2010, POLL_WEATHER_OK);
  assert(s.weather_backoff_s == 120);
  assert(s.last_weather_fetch == t0 + 2010);

  /* 9) Deferred weather +360s fallback fires even if Dexcom does not wake */
  poll_scheduler_init(&s, t0, t0 + 1900, t0);
  assert(poll_scheduler_tick(&s, t0 + 2159, true, POLL_DEXCOM_OK, t0 + 1900, POLL_WEATHER_OK, 14, false) == 0);
  assert(poll_scheduler_tick(&s, t0 + 2160, true, POLL_DEXCOM_OK, t0 + 1900, POLL_WEATHER_OK, 14, false) == POLL_FLAG_WEATHER);

  /* 10) BT reconnect: resets stuck backoff inside cooldown, emits when due, respects overnight 2h weather */
  poll_scheduler_init(&s, t0, t0 - 20, t0);
  s.dexcom_backoff_s = 900;
  s.weather_backoff_s = 1800;
  s.last_dexcom_req = t0 + 100;
  s.last_weather_req = t0 + 100;
  /* Inside cooldown (+10s): no immediate emit, but backoffs MUST reset to MIN */
  assert(poll_scheduler_on_bt_reconnect(&s, t0 + 110, POLL_DEXCOM_NET_ERR, t0 - 20, POLL_WEATHER_NET_ERR, 14, false) == 0);
  assert(s.dexcom_backoff_s == POLL_DEXCOM_MIN_BACKOFF_SEC);
  assert(s.weather_backoff_s == POLL_WEATHER_MIN_BACKOFF_SEC);
  /* Past cooldown, 40m weather age: overnight (2 AM) skips weather, daytime (2 PM) fetches both */
  assert(poll_scheduler_on_bt_reconnect(&s, t0 + 2400, POLL_DEXCOM_OK, t0, POLL_WEATHER_OK, 2, false) == POLL_FLAG_DEXCOM);
  assert(poll_scheduler_on_bt_reconnect(&s, t0 + 2600, POLL_DEXCOM_OK, t0, POLL_WEATHER_OK, 14, false) ==
         (POLL_FLAG_DEXCOM | POLL_FLAG_WEATHER));

  /* 11) Outbox send failure: 1st transient keeps MIN backoff, 2nd consecutive backs off */
  poll_scheduler_init(&s, t0, 0, t0);
  assert(poll_scheduler_tick(&s, t0 + 60, true, POLL_DEXCOM_SYNC, 0, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  assert(s.dexcom_awaiting_reply == true);
  poll_scheduler_on_send_failed(&s, POLL_FLAG_DEXCOM);
  assert(s.dexcom_awaiting_reply == false);
  assert(s.dexcom_backoff_s == POLL_DEXCOM_MIN_BACKOFF_SEC);
  assert(poll_scheduler_tick(&s, t0 + 120, true, POLL_DEXCOM_SYNC, 0, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  poll_scheduler_on_send_failed(&s, POLL_FLAG_DEXCOM);
  assert(s.dexcom_backoff_s == 120);
  assert(poll_scheduler_tick(&s, t0 + 180, true, POLL_DEXCOM_SYNC, 0, POLL_WEATHER_OK, 12, false) == 0);
  assert(poll_scheduler_tick(&s, t0 + 240, true, POLL_DEXCOM_SYNC, 0, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);

  /* 12) Rapid BT flap (<300s) preserves backoff; sustained disconnect (>=300s) resets it */
  poll_scheduler_init(&s, t0, t0 - 20, t0);
  s.dexcom_backoff_s = 900;
  s.weather_backoff_s = 1800;
  s.last_dexcom_req = t0;
  s.last_weather_req = t0;
  poll_scheduler_on_bt_disconnect(&s, t0 + 10);
  (void)poll_scheduler_on_bt_reconnect(&s, t0 + 70, POLL_DEXCOM_NET_ERR, t0 - 20, POLL_WEATHER_NET_ERR, 14, false);
  assert(s.dexcom_backoff_s == 900);
  assert(s.weather_backoff_s == 1800);
  poll_scheduler_on_bt_disconnect(&s, t0 + 100);
  (void)poll_scheduler_on_bt_reconnect(&s, t0 + 450, POLL_DEXCOM_NET_ERR, t0 - 20, POLL_WEATHER_NET_ERR, 14, false);
  assert(s.dexcom_backoff_s == POLL_DEXCOM_MIN_BACKOFF_SEC);
  assert(s.weather_backoff_s == POLL_WEATHER_MIN_BACKOFF_SEC);

  /* 13) NET_ERR coalescing alignment stays locked when request-sent ts is preserved */
  poll_scheduler_init(&s, t0, t0 - 20, t0);
  s.dexcom_backoff_s = 900;
  s.weather_backoff_s = 1800;
  s.last_dexcom_req = t0;
  s.last_weather_req = t0;
  assert(poll_scheduler_tick(&s, t0 + 900, true, POLL_DEXCOM_NET_ERR, t0 - 20, POLL_WEATHER_NET_ERR, 14, false) ==
         POLL_FLAG_DEXCOM);
  poll_scheduler_on_dexcom_result(&s, t0 + 902, POLL_DEXCOM_NET_ERR, 0);
  assert(s.last_dexcom_req == t0 + 900);
  assert(poll_scheduler_tick(&s, t0 + 1800, true, POLL_DEXCOM_NET_ERR, t0 - 20, POLL_WEATHER_NET_ERR, 14, false) ==
         (POLL_FLAG_DEXCOM | POLL_FLAG_WEATHER));

  /* 14) Phase-locked Dexcom safety-net delay calculation (T+370s, floored by last_req + backoff) */
  poll_scheduler_init(&s, t0, t0 - 20, t0);
  assert(poll_scheduler_next_dexcom_delay_sec(&s, t0, true, POLL_DEXCOM_OK, t0 - 20) == 350);
  s.last_dexcom_req = t0 + 340;
  assert(poll_scheduler_next_dexcom_delay_sec(&s, t0 + 341, true, POLL_DEXCOM_OK, t0 - 20) == 59);
  s.last_dexcom_req = t0;
  assert(poll_scheduler_next_dexcom_delay_sec(&s, t0, false, POLL_DEXCOM_OK, t0 - 20) == 0);
  assert(poll_scheduler_next_dexcom_delay_sec(&s, t0, true, POLL_DEXCOM_AUTH_ERR, t0 - 20) == 0);
  assert(poll_scheduler_next_dexcom_delay_sec(&s, t0, true, POLL_DEXCOM_OK, 0) == 0);
  s.dexcom_awaiting_reply = true;
  assert(poll_scheduler_next_dexcom_delay_sec(&s, t0, true, POLL_DEXCOM_OK, t0 - 20) == 0);
  s.dexcom_awaiting_reply = false;
  s.dexcom_backoff_s = 120;
  assert(poll_scheduler_next_dexcom_delay_sec(&s, t0, true, POLL_DEXCOM_OK, t0 - 20) == 0);

  /* 15) Maxed weather NET_ERR throttles to 2h overnight (no 30m 24/7 wakeups) */
  poll_scheduler_init(&s, t0, t0 - 20, t0);
  s.weather_backoff_s = POLL_WEATHER_MAX_BACKOFF_SEC;
  s.last_weather_req = t0;
  assert((poll_scheduler_tick(&s, t0 + 1800, true, POLL_DEXCOM_SETUP, 0, POLL_WEATHER_NET_ERR, 2, false) & POLL_FLAG_WEATHER) == 0);
  assert((poll_scheduler_tick(&s, t0 + 7200, true, POLL_DEXCOM_SETUP, 0, POLL_WEATHER_NET_ERR, 2, false) & POLL_FLAG_WEATHER) != 0);

  /* 16) Restored NET_ERR with fresh cached reading retries after min backoff, skips safety timer, and recovers cleanly */
  poll_scheduler_init(&s, t0, t0 - 20, t0);
  assert(poll_scheduler_next_dexcom_delay_sec(&s, t0, true, POLL_DEXCOM_NET_ERR, t0 - 20) == 0);
  assert(poll_scheduler_tick(&s, t0 + 59, true, POLL_DEXCOM_NET_ERR, t0 - 20, POLL_WEATHER_OK, 12, false) == 0);
  assert(poll_scheduler_tick(&s, t0 + 60, true, POLL_DEXCOM_NET_ERR, t0 - 20, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  poll_scheduler_on_dexcom_result(&s, t0 + 62, POLL_DEXCOM_NET_ERR, 0);
  assert(s.dexcom_backoff_s == 120);
  assert(poll_scheduler_tick(&s, t0 + 120, true, POLL_DEXCOM_NET_ERR, t0 - 20, POLL_WEATHER_OK, 12, false) == 0);
  assert(poll_scheduler_tick(&s, t0 + 180, true, POLL_DEXCOM_NET_ERR, t0 - 20, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  poll_scheduler_on_dexcom_result(&s, t0 + 182, POLL_DEXCOM_OK, t0 + 170);
  assert(s.dexcom_backoff_s == POLL_DEXCOM_MIN_BACKOFF_SEC);
  assert(poll_scheduler_next_dexcom_delay_sec(&s, t0 + 182, true, POLL_DEXCOM_OK, t0 + 170) == 358);

  /* Restored NET_ERR retries on BT reconnect past cooldown even when cached reading is recent */
  poll_scheduler_init(&s, t0, t0 - 20, t0);
  assert(poll_scheduler_on_bt_reconnect(&s, t0 + 60, POLL_DEXCOM_NET_ERR, t0 - 20, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);

  /* 17) Backward clock jump 60s future tolerance boundary (+60s held, +61s immediately due) */
  poll_scheduler_init(&s, t0, t0 + 120, t0);
  assert(s.last_dexcom_reading_ts == 0);
  assert(poll_scheduler_tick(&s, t0 + 60, true, POLL_DEXCOM_OK, t0 + 120, POLL_WEATHER_OK, 12, false) == 0);
  assert(poll_scheduler_tick(&s, t0 + 60, true, POLL_DEXCOM_OK, t0 + 121, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
  poll_scheduler_init(&s, t0, 0, t0);
  assert(poll_scheduler_on_bt_reconnect(&s, t0 + 60, POLL_DEXCOM_OK, t0 + 120, POLL_WEATHER_OK, 12, false) == 0);
  assert(poll_scheduler_on_bt_reconnect(&s, t0 + 60, POLL_DEXCOM_OK, t0 + 121, POLL_WEATHER_OK, 12, false) == POLL_FLAG_DEXCOM);
}

static void test_multi_point_delta_history(void) {
  uint16_t full_out[CGM_MAX_HISTORY_LEN];
  uint16_t delta_out[CGM_MAX_DELTA_BINS];

  /* Valid 3-bin multi-point delta packet: [0xFFFE, 120, 0xFFFF, 135] */
  const uint8_t pkt[8] = {
    0xFE, 0xFF,
    120, 0,
    0xFF, 0xFF,
    135, 0
  };
  /* Full decoder must reject magic header */
  assert(cgm_decode_history_bytes(pkt, sizeof(pkt), full_out) == 0);
  /* Delta decoder accepts and extracts 3 bins */
  assert(cgm_decode_delta_history_bytes(pkt, sizeof(pkt), delta_out) == 3);
  assert(delta_out[0] == 120);
  assert(delta_out[1] == CGM_MISSING_VALUE);
  assert(delta_out[2] == 135);

  /* Invalid lengths / wrong magic rejected */
  assert(cgm_decode_delta_history_bytes(pkt, 2, delta_out) == 0);
  assert(cgm_decode_delta_history_bytes(pkt, 7, delta_out) == 0);
  uint8_t wrong_magic[6] = { 100, 0, 110, 0, 120, 0 };
  assert(cgm_decode_delta_history_bytes(wrong_magic, sizeof(wrong_magic), delta_out) == 0);

  /* Apply 3-bin delta onto existing history with a 10m gap (bin 70 missing) */
  uint16_t hist[CGM_MAX_HISTORY_LEN];
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) hist[i] = CGM_MISSING_VALUE;
  hist[71] = 110;
  const int anchor = 1700000000;
  cgm_apply_delta_history(hist, anchor, anchor + 900, anchor + 900, delta_out, 3);
  assert(hist[68] == 110);
  assert(hist[69] == 120);
  assert(hist[70] == CGM_MISSING_VALUE);
  assert(hist[71] == 135);
}

static void test_dynamic_effective_plot_max(void) {
  /* Direct cgm_is_valid_bin boundaries */
  assert(cgm_is_valid_bin(0) == false);
  assert(cgm_is_valid_bin(1) == true);
  assert(cgm_is_valid_bin(1000) == true);
  assert(cgm_is_valid_bin(1001) == false);
  assert(cgm_is_valid_bin(CGM_MISSING_VALUE) == false);

  uint16_t hist[CGM_MAX_HISTORY_LEN];
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }

  /* dynamic_max = false or plot_max <= target_max returns plot_max */
  assert(cgm_compute_effective_plot_max(NULL, 24, 60, 180, 240, false) == 240);
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 180, 240, false) == 240);
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 180, 170, true) == 170);

  /* NULL / empty / invalid-only / non-positive window returns target_max */
  assert(cgm_compute_effective_plot_max(NULL, 24, 60, 180, 240, true) == 180);
  assert(cgm_compute_effective_plot_max(hist, 0, 60, 180, 240, true) == 180);
  assert(cgm_compute_effective_plot_max(hist, -5, 60, 180, 240, true) == 180);
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 180, 240, true) == 180);
  hist[CGM_MAX_HISTORY_LEN - 1] = 0;
  hist[CGM_MAX_HISTORY_LEN - 2] = 1001;
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 180, 240, true) == 180);

  /* Decoupled target_max <= plot_min: floor clamps to min(plot_min + 10, plot_max) so effective_plot_max > plot_min */
  hist[CGM_MAX_HISTORY_LEN - 1] = 130;
  assert(cgm_compute_effective_plot_max(hist, 24, 140, 120, 300, true) == 150);
  hist[CGM_MAX_HISTORY_LEN - 1] = 195;
  assert(cgm_compute_effective_plot_max(hist, 24, 140, 120, 300, true) == 200);
  assert(cgm_compute_effective_plot_max(hist, 24, 140, 120, 145, true) == 145);

  /* Extreme narrow plot (399..400) and target_max above plot_max (260 > 240) */
  hist[CGM_MAX_HISTORY_LEN - 1] = 399;
  assert(cgm_compute_effective_plot_max(hist, 24, 399, 180, 400, true) == 400);
  hist[CGM_MAX_HISTORY_LEN - 1] = 120;
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 260, 240, true) == 240);

  /* Exact off-by-one window boundary (window_bins=24 -> start=48): 47 excluded, 48 included */
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }
  hist[47] = 230;
  hist[CGM_MAX_HISTORY_LEN - 1] = 150;
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 180, 240, true) == 180);
  hist[48] = 230;
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 180, 240, true) == 230);

  /* window_bins > CGM_MAX_HISTORY_LEN clamps cleanly to 72 and includes bin 0 */
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }
  hist[0] = 225;
  hist[CGM_MAX_HISTORY_LEN - 1] = 140;
  assert(cgm_compute_effective_plot_max(hist, 100, 60, 180, 240, true) == 230);

  /* Out-of-window spike (bin 40) ignored in 2h/24-bin window (start=48), included in 3h/36-bin window (start=36) */
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }
  hist[40] = 230;
  hist[CGM_MAX_HISTORY_LEN - 1] = 150;
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 180, 240, true) == 180);
  assert(cgm_compute_effective_plot_max(hist, 36, 60, 180, 240, true) == 230);

  /* Aging a spike off the left edge via cgm_shift_history_display lowers effective_plot_max back to target_max */
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }
  hist[48] = 230;
  hist[71] = 140;
  const int anchor = 1700000000;
  uint16_t aged[CGM_MAX_HISTORY_LEN];
  assert(cgm_shift_history_display(hist, anchor, anchor, anchor + 359, aged) == 0);
  assert(cgm_compute_effective_plot_max(aged, 24, 60, 180, 240, true) == 230);
  assert(cgm_shift_history_display(hist, anchor, anchor, anchor + 360, aged) == 1);
  assert(aged[47] == 230);
  assert(cgm_compute_effective_plot_max(aged, 24, 60, 180, 240, true) == 180);

  /* Exact 10 mg/dL rounding boundaries & plot_max clamping */
  const struct {
    uint16_t peak;
    int32_t expected;
  } cases[] = {
    { 120, 180 },
    { 180, 180 },
    { 181, 190 },
    { 190, 190 },
    { 193, 200 },
    { 200, 200 },
    { 203, 210 },
    { 235, 240 },
    { 240, 240 },
    { 262, 240 },
  };
  for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
    for (int j = 0; j < CGM_MAX_HISTORY_LEN; j++) {
      hist[j] = 110;
    }
    hist[CGM_MAX_HISTORY_LEN - 5] = cases[i].peak;
    assert(cgm_compute_effective_plot_max(hist, 24, 60, 180, 240, true) == cases[i].expected);
  }

  /* Non-multiple-of-10 target_max & plot_max */
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }
  hist[CGM_MAX_HISTORY_LEN - 1] = 172;
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 175, 225, true) == 175);
  hist[CGM_MAX_HISTORY_LEN - 1] = 176;
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 175, 225, true) == 180);
  hist[CGM_MAX_HISTORY_LEN - 1] = 222;
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 175, 225, true) == 225);
  hist[CGM_MAX_HISTORY_LEN - 1] = 226;
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 175, 225, true) == 225);

  /* Equal bounds (target_max == plot_max == 180) */
  hist[CGM_MAX_HISTORY_LEN - 1] = 210;
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 180, 180, true) == 180);

  /* Corner case: 200 at eff=200 and 241 at eff=240 both map cleanly to top edge */
  assert(cgm_map_y(200, 60, 200, CGM_PLOT_Y0, CGM_PLOT_H) == CGM_PLOT_Y0);
  assert(cgm_map_y(241, 60, 240, CGM_PLOT_Y0, CGM_PLOT_H) == CGM_PLOT_Y0);
}

static void test_dynamic_effective_plot_min(void) {
  uint16_t hist[CGM_MAX_HISTORY_LEN];
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }

  /* dynamic_min = false or plot_max <= plot_min returns plot_min */
  assert(cgm_compute_effective_plot_min(NULL, 24, 40, 80, 240, false) == 40);
  assert(cgm_compute_effective_plot_min(hist, 24, 40, 80, 240, false) == 40);
  assert(cgm_compute_effective_plot_min(hist, 24, 40, 80, 40, true) == 40);
  assert(cgm_compute_effective_plot_min(hist, 24, 80, 60, 70, true) == 80);

  /* plot_min >= target_min returns plot_min */
  assert(cgm_compute_effective_plot_min(hist, 24, 80, 80, 240, true) == 80);
  assert(cgm_compute_effective_plot_min(hist, 24, 90, 80, 240, true) == 90);
  assert(cgm_compute_effective_plot_min_unit(hist, 24, 80, 80, 252, true, CGM_UNIT_MMOL) == 80);
  assert(cgm_compute_effective_plot_min_unit(hist, 24, 90, 80, 252, true, CGM_UNIT_MMOL) == 90);

  /* NULL / empty / invalid-only / non-positive window returns baseline (target_min) */
  assert(cgm_compute_effective_plot_min(NULL, 24, 40, 80, 240, true) == 80);
  assert(cgm_compute_effective_plot_min(hist, 0, 40, 80, 240, true) == 80);
  assert(cgm_compute_effective_plot_min(hist, -5, 40, 80, 240, true) == 80);
  assert(cgm_compute_effective_plot_min(hist, 24, 40, 80, 240, true) == 80);
  hist[CGM_MAX_HISTORY_LEN - 1] = 0;
  hist[CGM_MAX_HISTORY_LEN - 2] = 1001;
  assert(cgm_compute_effective_plot_min(hist, 24, 40, 80, 240, true) == 80);

  assert(cgm_compute_effective_plot_min_unit(NULL, 24, 54, 90, 252, true, CGM_UNIT_MMOL) == 90);
  assert(cgm_compute_effective_plot_min_unit(hist, 0, 54, 90, 252, true, CGM_UNIT_MMOL) == 90);
  assert(cgm_compute_effective_plot_min_unit(hist, -5, 54, 90, 252, true, CGM_UNIT_MMOL) == 90);
  assert(cgm_compute_effective_plot_min_unit(hist, 24, 54, 90, 252, true, CGM_UNIT_MMOL) == 90);

  /* Decoupled target_min >= plot_max + negative underflow safety */
  hist[CGM_MAX_HISTORY_LEN - 1] = 85;
  assert(cgm_compute_effective_plot_min(hist, 24, 40, 120, 100, true) == 80);
  hist[CGM_MAX_HISTORY_LEN - 1] = 120;
  assert(cgm_compute_effective_plot_min(hist, 24, 40, 120, 100, true) == 90);
  assert(cgm_compute_effective_plot_min(hist, 24, 40, 120, 48, true) == 40);
  assert(cgm_compute_effective_plot_min(hist, 24, 40, 120, 50, true) == 40);

  /* mmol/L decoupled target_min >= plot_max & tiny plot_max negative underflow guard */
  hist[CGM_MAX_HISTORY_LEN - 1] = 120;
  /* plot_max=100 -> 5.5 mmol/L; baseline = 4.5 mmol/L (81 mg/dL) */
  assert(cgm_compute_effective_plot_min_unit(hist, 24, 40, 120, 100, true, CGM_UNIT_MMOL) == 81);
  hist[CGM_MAX_HISTORY_LEN - 1] = 75; /* 4.2 mmol/L -> floor 4.0 mmol/L (72 mg/dL) */
  assert(cgm_compute_effective_plot_min_unit(hist, 24, 40, 120, 100, true, CGM_UNIT_MMOL) == 72);
  assert(cgm_compute_effective_plot_min_unit(hist, 24, 40, 120, 10, true, CGM_UNIT_MMOL) == 40);

  /* Exact 10 mg/dL floor steps */
  const struct {
    uint16_t trough;
    int32_t expected;
  } mgdl_cases[] = {
    { 120, 80 },
    { 80, 80 },
    { 79, 70 },
    { 70, 70 },
    { 69, 60 },
    { 61, 60 },
    { 60, 60 },
    { 59, 50 },
    { 50, 50 },
    { 49, 40 },
    { 40, 40 },
    { 39, 40 },
  };
  for (size_t i = 0; i < sizeof(mgdl_cases) / sizeof(mgdl_cases[0]); i++) {
    for (int j = 0; j < CGM_MAX_HISTORY_LEN; j++) {
      hist[j] = 130;
    }
    hist[CGM_MAX_HISTORY_LEN - 5] = mgdl_cases[i].trough;
    assert(cgm_compute_effective_plot_min(hist, 24, 40, 80, 240, true) == mgdl_cases[i].expected);
  }

  /* Non-multiple-of-10 target_min & plot_min */
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }
  hist[CGM_MAX_HISTORY_LEN - 1] = 88;
  assert(cgm_compute_effective_plot_min(hist, 24, 45, 85, 240, true) == 85);
  hist[CGM_MAX_HISTORY_LEN - 1] = 82;
  assert(cgm_compute_effective_plot_min(hist, 24, 45, 85, 240, true) == 80);
  hist[CGM_MAX_HISTORY_LEN - 1] = 48;
  assert(cgm_compute_effective_plot_min(hist, 24, 45, 85, 240, true) == 45);

  /* Exact 1.0 mmol/L floor steps */
  const struct {
    uint16_t trough;
    int32_t expected;
  } mmol_cases[] = {
    { 130, 90 },  /* 7.2 -> baseline 5.0 (90) */
    { 90, 90 },   /* 5.0 -> 5.0 (90) */
    { 89, 72 },   /* 4.9 -> 4.0 (72) */
    { 72, 72 },   /* 4.0 -> 4.0 (72) */
    { 71, 54 },   /* 3.9 -> 3.0 (54) */
    { 54, 54 },   /* 3.0 -> 3.0 (54) */
    { 53, 54 },   /* 2.9 -> clamped to plot_min 54 */
    { 39, 54 },   /* LOW sentinel -> clamped to plot_min 54 */
  };
  for (size_t i = 0; i < sizeof(mmol_cases) / sizeof(mmol_cases[0]); i++) {
    for (int j = 0; j < CGM_MAX_HISTORY_LEN; j++) {
      hist[j] = 140;
    }
    hist[CGM_MAX_HISTORY_LEN - 4] = mmol_cases[i].trough;
    assert(cgm_compute_effective_plot_min_unit(hist, 24, 54, 90, 252, true, CGM_UNIT_MMOL) == mmol_cases[i].expected);
  }

  /* Window edge cutoff (window_bins=24 -> start=48): 47 excluded, 48 included; >72 clamped */
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }
  hist[47] = 52;
  hist[CGM_MAX_HISTORY_LEN - 1] = 120;
  assert(cgm_compute_effective_plot_min(hist, 24, 40, 80, 240, true) == 80);
  hist[48] = 52;
  assert(cgm_compute_effective_plot_min(hist, 24, 40, 80, 240, true) == 50);

  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }
  hist[0] = 48;
  hist[CGM_MAX_HISTORY_LEN - 1] = 120;
  assert(cgm_compute_effective_plot_min(hist, 100, 40, 80, 240, true) == 40);

  /* mmol/L window_bins < 6 clamps up to 6 */
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }
  hist[CGM_MAX_HISTORY_LEN - 6] = 71; /* 3.9 mmol/L */
  hist[CGM_MAX_HISTORY_LEN - 1] = 120;
  assert(cgm_compute_effective_plot_min_unit(hist, 2, 54, 90, 252, true, CGM_UNIT_MMOL) == 54);

  /* Aging a trough off the left edge via cgm_shift_history_display raises eff_plot_min back to target_min */
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }
  hist[48] = 52;
  hist[71] = 120;
  const int anchor = 1700000000;
  uint16_t aged[CGM_MAX_HISTORY_LEN];
  assert(cgm_shift_history_display(hist, anchor, anchor, anchor + 359, aged) == 0);
  assert(cgm_compute_effective_plot_min(aged, 24, 40, 80, 240, true) == 50);
  assert(cgm_shift_history_display(hist, anchor, anchor, anchor + 360, aged) == 1);
  assert(aged[47] == 52);
  assert(cgm_compute_effective_plot_min(aged, 24, 40, 80, 240, true) == 80);

  /* LOW sentinel 39 is valid bin for scaling but stays off-chart red on configured plot_min */
  assert(cgm_is_valid_bin(39) == true);
  assert(cgm_is_off_chart(39, 40, 240, CGM_UNIT_MGDL) == true);
  assert(cgm_is_off_chart(39, 40, 240, CGM_UNIT_MMOL) == true);
  assert(cgm_is_off_chart(55, 40, 240, CGM_UNIT_MGDL) == false);

  /* Joint dynamic_min + dynamic_max invariant sweep (eff_min < eff_max always) */
  const CgmThresholds configs[] = {
    { 40, 80, 180, 240 },
    { 60, 80, 180, 240 },
    { 40, 72, 180, 252 },
    { 100, 70, 180, 150 }, /* decoupled */
    { 200, 60, 120, 300 }, /* decoupled target below plot */
    { 40, 150, 220, 120 }, /* decoupled target above plot */
    { 60, 60, 180, 180 },
    { 399, 40, 400, 400 },
  };
  const uint16_t levels[] = { 39, 40, 55, 72, 100, 140, 182, 220, 260, 400 };
  const uint8_t units[] = { CGM_UNIT_MGDL, CGM_UNIT_MMOL };
  for (size_t c = 0; c < sizeof(configs) / sizeof(configs[0]); c++) {
    for (size_t u = 0; u < sizeof(units) / sizeof(units[0]); u++) {
      for (size_t l = 0; l < sizeof(levels) / sizeof(levels[0]); l++) {
        for (int j = 0; j < CGM_MAX_HISTORY_LEN; j++) {
          hist[j] = levels[l];
        }
        int32_t eff_min = cgm_compute_effective_plot_min_unit(
          hist, 24, configs[c].plot_min, configs[c].target_min, configs[c].plot_max, true, units[u]);
        int32_t eff_max = cgm_compute_effective_plot_max_unit(
          hist, 24, configs[c].plot_min, configs[c].target_max, configs[c].plot_max, true, units[u]);
        assert(eff_min >= configs[c].plot_min);
        assert(eff_max <= configs[c].plot_max);
        assert(eff_min < eff_max);
      }
    }
  }
}

static void assert_strict_y_alignment(const CgmYAxisLayout *yl, int asc16) {
  int half_off = (asc16 - 2) / 2;
  for (int i = 0; i < 4; i++) {
    assert(yl->label_y[i] == yl->y_ideals[i] - half_off);
    if (yl->label_show[i]) {
      for (int j = i + 1; j < 4; j++) {
        if (yl->label_show[j]) {
          int sep = yl->label_y[i] - yl->label_y[j];
          if (sep < 0) sep = -sep;
          assert(sep >= asc16 + 2);
        }
      }
    }
  }
}

static void test_y_axis_strict_alignment_and_share_min(void) {
  const int asc16 = 12;
  CgmYAxisLayout yl;

  /* 1) Zero-exceptions strict alignment (label_y == y_ideals - 5) across mg/dL & mmol/L, full & QV */
  const int plot_heights[] = { 60, 59, 57, 47, 36 };
  const uint8_t units[] = { CGM_UNIT_MGDL, CGM_UNIT_MMOL };
  const struct {
    int32_t pmin, tmin, tmax, pmax;
  } sets[] = {
    { 40, 80, 180, 240 },
    { 40, 80, 180, 180 },
    { 60, 80, 180, 240 },
    { 60, 80, 180, 180 },
    { 54, 72, 180, 252 },
    { 60, 80, 182, 216 },
    { 60, 80, 182, 234 },
  };
  for (size_t h = 0; h < sizeof(plot_heights) / sizeof(plot_heights[0]); h++) {
    for (size_t u = 0; u < sizeof(units) / sizeof(units[0]); u++) {
      for (size_t s = 0; s < sizeof(sets) / sizeof(sets[0]); s++) {
        cgm_compute_y_axis_layout(&yl, sets[s].pmin, sets[s].tmin, sets[s].tmax, sets[s].pmax,
                                  5, plot_heights[h], asc16, units[u]);
        assert_strict_y_alignment(&yl, asc16);
      }
    }
  }

  /* 2) Greedy priority suppression: Scenario 24 (10.1 vs 12 suppressed; 10.1 vs 13 shown) */
  cgm_compute_y_axis_layout(&yl, 60, 80, 182, 216, 5, 60, asc16, CGM_UNIT_MMOL);
  assert_strict_y_alignment(&yl, asc16);
  assert(strcmp(yl.labels[0], "12") == 0);
  assert(strcmp(yl.labels[1], "10.1") == 0);
  assert(yl.label_show[1] == true);
  assert(yl.label_show[0] == false);

  cgm_compute_y_axis_layout(&yl, 60, 80, 182, 234, 5, 60, asc16, CGM_UNIT_MMOL);
  assert_strict_y_alignment(&yl, asc16);
  assert(strcmp(yl.labels[0], "13") == 0);
  assert(strcmp(yl.labels[1], "10.1") == 0);
  assert(yl.label_show[1] == true);
  assert(yl.label_show[0] == true);

  /* 3) 40/80/180 (eff_max=180): all 3 shown; 60/80/180 (eff_max=180): 60 suppressed */
  cgm_compute_y_axis_layout(&yl, 40, 80, 180, 180, 5, 60, asc16, CGM_UNIT_MGDL);
  assert_strict_y_alignment(&yl, asc16);
  assert(yl.share_max == true);
  assert(yl.share_min == false);
  assert(yl.label_show[0] == false);
  assert(yl.label_show[1] == true && strcmp(yl.labels[1], "180") == 0);
  assert(yl.label_show[2] == true && strcmp(yl.labels[2], "80") == 0);
  assert(yl.label_show[3] == true && strcmp(yl.labels[3], "40") == 0);

  cgm_compute_y_axis_layout(&yl, 60, 80, 180, 180, 5, 60, asc16, CGM_UNIT_MGDL);
  assert_strict_y_alignment(&yl, asc16);
  assert(yl.share_max == true);
  assert(yl.share_min == false);
  assert(yl.label_show[1] == true && strcmp(yl.labels[1], "180") == 0);
  assert(yl.label_show[2] == true && strcmp(yl.labels[2], "80") == 0);
  assert(yl.label_show[3] == false);

  /* 4) Q2 corner case (CGM_SHARE_MIN_GAP_PX = 3): diff = 0,1,2 -> share_min; diff = 3,4 -> separate */
  const struct {
    int32_t tmin;
    int expected_diff;
    bool expected_share_min;
  } q2_cases[] = {
    { 60, 0, true },
    { 63, 1, true },
    { 66, 2, true },
    { 69, 3, false },
    { 72, 4, false },
  };
  for (size_t i = 0; i < sizeof(q2_cases) / sizeof(q2_cases[0]); i++) {
    cgm_compute_y_axis_layout(&yl, 60, q2_cases[i].tmin, 180, 240, 5, 60, asc16, CGM_UNIT_MGDL);
    assert_strict_y_alignment(&yl, asc16);
    assert((yl.y_ideals[3] - yl.y_ideals[2]) == q2_cases[i].expected_diff);
    assert(yl.share_min == q2_cases[i].expected_share_min);
    assert(yl.y_grid_bot == (q2_cases[i].expected_share_min ? yl.y_ideals[2] : yl.y_ideals[3]));
  }

  /* 5) mmol/L equal-label dedup triggers share_min even when pixel gap >= CGM_SHARE_MIN_GAP_PX */
  cgm_compute_y_axis_layout(&yl, 59, 60, 180, 240, 5, 500, asc16, CGM_UNIT_MMOL);
  assert_strict_y_alignment(&yl, asc16);
  assert(strcmp(yl.labels[3], "3.3") == 0 && strcmp(yl.labels[2], "3.3") == 0);
  assert((yl.y_ideals[3] - yl.y_ideals[2]) >= CGM_SHARE_MIN_GAP_PX);
  assert(yl.share_min == true);
  assert(yl.y_grid_bot == yl.y_ideals[2]);

  /* 6) Decoupled target_max shares bottom line cleanly when target_max == eff_plot_min */
  cgm_compute_y_axis_layout(&yl, 100, 60, 100, 240, 5, 60, asc16, CGM_UNIT_MGDL);
  assert_strict_y_alignment(&yl, asc16);
  assert(yl.show_tgt_min == false);
  assert(yl.show_tgt_max == true);
  assert(yl.share_min == true);
  assert(yl.y_grid_bot == yl.y_ideals[1]);
  assert(yl.label_show[3] == false);
  assert(yl.label_show[1] == true);
}

static void test_compute_next_anchor(void) {
  const int now = 1700000000;
  int anchor = 12345;

  /* Invalid output pointer and non-positive timestamps */
  assert(cgm_compute_next_anchor(now, now, NULL) == false);
  assert(cgm_compute_next_anchor(0, now, &anchor) == false);
  assert(cgm_compute_next_anchor(-100, now, &anchor) == false);
  assert(cgm_compute_next_anchor(INT32_MIN, now, &anchor) == false);

  /* Future timestamp tolerance: +301 rejected, +300 accepted */
  assert(cgm_compute_next_anchor(now + 301, now, &anchor) == false);
  assert(cgm_compute_next_anchor(now + 300, now, &anchor) == true);
  assert(anchor == now + 300);

  /* Fresh reading (<360s) holds timestamp; overdue reading shifts by floor(diff / 300) * 300 */
  assert(cgm_compute_next_anchor(now - 359, now, &anchor) == true);
  assert(anchor == now - 359);
  assert(cgm_compute_next_anchor(now - 360, now, &anchor) == true);
  assert(anchor == now - 60);
  assert(cgm_compute_next_anchor(now - 905, now, &anchor) == true);
  assert(anchor == now - 5);

  /* Near INT32_MAX without signed overflow */
  assert(cgm_compute_next_anchor(INT32_MAX, INT32_MAX - 301, &anchor) == false);
  assert(cgm_compute_next_anchor(INT32_MAX, INT32_MAX - 300, &anchor) == true);
  assert(anchor == INT32_MAX);
  assert(cgm_compute_next_anchor(INT32_MAX - 600, INT32_MAX, &anchor) == true);
  assert(anchor == INT32_MAX);
  assert(cgm_compute_next_anchor(INT32_MAX - 21600, INT32_MAX, &anchor) == true);
  assert(anchor == INT32_MAX);
  assert(cgm_compute_next_anchor(INT32_MAX - 360, INT32_MAX, &anchor) == true);
  assert(anchor == INT32_MAX - 60);
}

static void test_glucose_units(void) {
  /* Exact boundary alignment and non-positive guards */
  assert(cgm_mgdl_to_mmol10(0) == 0);
  assert(cgm_mgdl_to_mmol10(-10) == 0);
  assert(cgm_mmol10_to_mgdl(0) == 0);
  assert(cgm_mmol10_to_mgdl(-5) == 0);
  assert(cgm_mgdl_to_mmol10(40) == 22);
  assert(cgm_mmol10_to_mgdl(22) == 40);
  assert(cgm_mgdl_to_mmol10(400) == 222);
  assert(cgm_mmol10_to_mgdl(222) == 400);

  /* Monotonicity across 40..400 mg/dL */
  int32_t prev_m10 = cgm_mgdl_to_mmol10(40);
  for (int mg = 41; mg <= 400; mg++) {
    int32_t cur = cgm_mgdl_to_mmol10(mg);
    assert(cur >= prev_m10);
    prev_m10 = cur;
  }

  /* 0 round-trip failures across all 201 tenths (22..222 -> 2.2..22.2 mmol/L) */
  for (int m10 = 22; m10 <= 222; m10++) {
    int32_t mg = cgm_mmol10_to_mgdl(m10);
    assert(mg >= 40 && mg <= 400);
    assert(cgm_mgdl_to_mmol10(mg) == m10);
  }

  /* Unit sanitizer */
  assert(cgm_sanitize_glucose_unit(0) == CGM_UNIT_MGDL);
  assert(cgm_sanitize_glucose_unit(1) == CGM_UNIT_MMOL);
  assert(cgm_sanitize_glucose_unit(2) == CGM_UNIT_MGDL);
  assert(cgm_sanitize_glucose_unit(-1) == CGM_UNIT_MGDL);
  assert(cgm_sanitize_glucose_unit(99) == CGM_UNIT_MGDL);

  /* Value formatting in both units + small buffer safety */
  char buf[16];
  char tiny[4];
  cgm_format_dexcom_value_unit(39, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "LOW") == 0);
  cgm_format_dexcom_value_unit(401, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "HIGH") == 0);
  cgm_format_dexcom_value_unit(117, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "6.5") == 0);
  cgm_format_dexcom_value_unit(180, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "10.0") == 0);
  cgm_format_dexcom_value_unit(400, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "22.2") == 0);
  cgm_format_dexcom_value_unit(117, CGM_UNIT_MGDL, buf, sizeof(buf));
  assert(strcmp(buf, "117") == 0);
  cgm_format_dexcom_value_unit(40, CGM_UNIT_MGDL, buf, sizeof(buf));
  assert(strcmp(buf, "40") == 0);
  cgm_format_dexcom_value_unit(400, CGM_UNIT_MMOL, tiny, sizeof(tiny));
  assert(strcmp(tiny, "22.") == 0);
  cgm_format_dexcom_value_unit(117, CGM_UNIT_MMOL, NULL, 8);
  cgm_format_dexcom_value_unit(117, CGM_UNIT_MMOL, buf, 0);

  /* Threshold label formatting (.0 stripped in mmol/L, fractional kept) */
  cgm_format_threshold_label(54, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "3") == 0);
  cgm_format_threshold_label(72, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "4") == 0);
  cgm_format_threshold_label(180, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "10") == 0);
  cgm_format_threshold_label(252, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "14") == 0);
  cgm_format_threshold_label(60, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "3.3") == 0);
  cgm_format_threshold_label(80, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "4.4") == 0);
  cgm_format_threshold_label(70, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "3.9") == 0);
  cgm_format_threshold_label(240, CGM_UNIT_MMOL, buf, sizeof(buf));
  assert(strcmp(buf, "13.3") == 0);
  cgm_format_threshold_label(180, CGM_UNIT_MGDL, buf, sizeof(buf));
  assert(strcmp(buf, "180") == 0);
  cgm_format_threshold_label(180, CGM_UNIT_MMOL, NULL, 8);
  cgm_format_threshold_label(180, CGM_UNIT_MMOL, buf, 0);

  /* Dynamic effective plot max in mmol/L (1.0 mmol/L steps) + mg/dL parity */
  uint16_t hist[CGM_MAX_HISTORY_LEN];
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    hist[i] = CGM_MISSING_VALUE;
  }
  assert(cgm_compute_effective_plot_max_unit(hist, 24, 60, 180, 252, false, CGM_UNIT_MMOL) == 252);
  assert(cgm_compute_effective_plot_max_unit(hist, 24, 180, 120, 180, true, CGM_UNIT_MMOL) == 180);
  assert(cgm_compute_effective_plot_max_unit(NULL, 24, 60, 180, 252, true, CGM_UNIT_MMOL) == 180);
  assert(cgm_compute_effective_plot_max_unit(hist, 0, 60, 180, 252, true, CGM_UNIT_MMOL) == 180);
  assert(cgm_compute_effective_plot_max_unit(hist, 24, 60, 180, 252, true, CGM_UNIT_MMOL) == 180);

  hist[CGM_MAX_HISTORY_LEN - 1] = 181; /* rounds to 10.0 -> stays at 10 (180) */
  assert(cgm_compute_effective_plot_max_unit(hist, 24, 60, 180, 252, true, CGM_UNIT_MMOL) == 180);
  hist[CGM_MAX_HISTORY_LEN - 1] = 182; /* rounds to 10.1 -> steps to 11 (198) */
  assert(cgm_compute_effective_plot_max_unit(hist, 24, 60, 180, 252, true, CGM_UNIT_MMOL) == 198);
  hist[CGM_MAX_HISTORY_LEN - 1] = 198; /* 11.0 -> stays at 11 (198) */
  assert(cgm_compute_effective_plot_max_unit(hist, 24, 60, 180, 252, true, CGM_UNIT_MMOL) == 198);
  hist[CGM_MAX_HISTORY_LEN - 1] = 200; /* 11.1 -> steps to 12 (216) */
  assert(cgm_compute_effective_plot_max_unit(hist, 24, 60, 180, 252, true, CGM_UNIT_MMOL) == 216);
  hist[CGM_MAX_HISTORY_LEN - 1] = 253; /* rounds to 14.0, capped at plot_max=252 */
  assert(cgm_compute_effective_plot_max_unit(hist, 24, 60, 180, 252, true, CGM_UNIT_MMOL) == 252);
  hist[CGM_MAX_HISTORY_LEN - 1] = 280;
  assert(cgm_compute_effective_plot_max_unit(hist, 24, 60, 180, 252, true, CGM_UNIT_MMOL) == 252);

  /* Fallback floor plot_min + 1.0 mmol/L when target_max <= plot_min */
  hist[CGM_MAX_HISTORY_LEN - 1] = 140;
  assert(cgm_compute_effective_plot_max_unit(hist, 24, 144, 120, 252, true, CGM_UNIT_MMOL) == 162);
  assert(cgm_compute_effective_plot_max_unit(hist, 24, 144, 120, 155, true, CGM_UNIT_MMOL) == 155);

  /* mg/dL parity through _unit wrapper */
  hist[CGM_MAX_HISTORY_LEN - 1] = 181;
  assert(cgm_compute_effective_plot_max_unit(hist, 24, 60, 180, 240, true, CGM_UNIT_MGDL) == 190);
  assert(cgm_compute_effective_plot_max(hist, 24, 60, 180, 240, true) == 190);

  /* Off-chart boundary checks including sentinel guards before mmol10 rounding */
  assert(cgm_is_off_chart(39, 40, 400, CGM_UNIT_MGDL) == true);
  assert(cgm_is_off_chart(39, 40, 400, CGM_UNIT_MMOL) == true);
  assert(cgm_is_off_chart(401, 40, 400, CGM_UNIT_MGDL) == true);
  assert(cgm_is_off_chart(401, 40, 400, CGM_UNIT_MMOL) == true);
  assert(cgm_is_off_chart(40, 40, 400, CGM_UNIT_MMOL) == false);
  assert(cgm_is_off_chart(400, 40, 400, CGM_UNIT_MMOL) == false);
  assert(cgm_is_off_chart(181, 60, 180, CGM_UNIT_MMOL) == false);
  assert(cgm_is_off_chart(181, 60, 180, CGM_UNIT_MGDL) == true);
  assert(cgm_is_off_chart(182, 60, 180, CGM_UNIT_MMOL) == true);
  assert(cgm_is_off_chart(253, 72, 252, CGM_UNIT_MMOL) == false);
  assert(cgm_is_off_chart(253, 72, 252, CGM_UNIT_MGDL) == true);

  /* Clinical state unit matrix (preserves exact trend matrix + sentinel checks before rounding) */
  assert(cgm_clinical_state_unit(0, 4, 80, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_NONE);
  assert(cgm_clinical_state_unit(39, 0, 40, 400, CGM_UNIT_MMOL) == CLINICAL_STRIPE_NONE);
  assert(cgm_clinical_state_unit(401, 0, 40, 400, CGM_UNIT_MMOL) == CLINICAL_STRIPE_NONE);

  /* Sentinel 39 is treated as LOW even when plot/target min is 40 (both round to 2.2) */
  assert(cgm_clinical_state_unit(39, 4, 40, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_RED);
  assert(cgm_clinical_state_unit(39, 2, 40, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_GREEN);
  assert(cgm_clinical_state_unit(39, 4, 40, 180, CGM_UNIT_MGDL) == CLINICAL_STRIPE_RED);
  assert(cgm_clinical_state_unit(40, 4, 40, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_GREEN);

  /* Sentinel 401 is treated as HIGH even when target_max is 400 */
  assert(cgm_clinical_state_unit(401, 4, 80, 400, CGM_UNIT_MMOL) == CLINICAL_STRIPE_INTENSE_BLUE);
  assert(cgm_clinical_state_unit(401, 6, 80, 400, CGM_UNIT_MMOL) == CLINICAL_STRIPE_GREEN);
  assert(cgm_clinical_state_unit(401, 4, 80, 400, CGM_UNIT_MGDL) == CLINICAL_STRIPE_INTENSE_BLUE);

  /* 181 mg/dL rounds to 10.0 mmol/L -> in range vs target_max=180 in mmol/L, high in mg/dL */
  assert(cgm_clinical_state_unit(181, 4, 80, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_GREEN);
  assert(cgm_clinical_state_unit(181, 4, 80, 180, CGM_UNIT_MGDL) == CLINICAL_STRIPE_INTENSE_BLUE);
  assert(cgm_clinical_state_unit(182, 4, 80, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_INTENSE_BLUE);
  assert(cgm_clinical_state_unit(182, 6, 80, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_GREEN);

  /* In-range trend overrides preserved in mmol/L */
  assert(cgm_clinical_state_unit(117, 1, 72, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_INTENSE_BLUE);
  assert(cgm_clinical_state_unit(117, 2, 72, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_LIGHT_BLUE);
  assert(cgm_clinical_state_unit(117, 3, 72, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_GREEN);
  assert(cgm_clinical_state_unit(117, 4, 72, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_GREEN);
  assert(cgm_clinical_state_unit(117, 5, 72, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_GREEN);
  assert(cgm_clinical_state_unit(117, 6, 72, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_ORANGE);
  assert(cgm_clinical_state_unit(117, 7, 72, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_RED);

  /* Below-target trend overrides preserved in mmol/L */
  assert(cgm_clinical_state_unit(65, 3, 72, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_GREEN);
  assert(cgm_clinical_state_unit(65, 4, 72, 180, CGM_UNIT_MMOL) == CLINICAL_STRIPE_RED);
}

static void assert_qv_below_plot_xaxis(const CompactLayout *cl) {
  assert(cl->plot_y0 == 5);
  if (cl->plot_h >= 2) {
    int y_plot_min = cl->plot_y0 + cl->plot_h - 1;
    int ly3 = y_plot_min - CGM_Y_LABEL_HALF_OFFSET;
    int xy = y_plot_min + 8;
    assert(ly3 + 11 <= xy - 2);
    assert(xy + 12 <= cl->dexcom_frame.size.h);
  }
}

static void test_layout_and_quick_view(void) {
  /* Full-screen bounds and key invariants for both platforms */
  assert(GABBRO_DISPLAY_W == 260 && GABBRO_DISPLAY_H == 260);
  assert(GABBRO_PLOT_Y0 == 5 && GABBRO_PLOT_H == 60);
  assert(GABBRO_DATE_X + GABBRO_DATE_W <= GABBRO_WEATHER_X);
  assert(GABBRO_STRIPE_TOP_Y + GABBRO_STRIPE_TOP_H <= GABBRO_TIME_Y);
  assert(GABBRO_TIME_Y + GABBRO_TIME_H <= GABBRO_STRIPE_BOT_Y);
  assert(GABBRO_STRIPE_BOT_Y + GABBRO_STRIPE_BOT_H <= GABBRO_DEXCOM_Y);
  assert(GABBRO_DEXCOM_Y + GABBRO_DEXCOM_H <= GABBRO_BATTERY_Y);
  assert(GABBRO_BATTERY_Y + GABBRO_BATTERY_H <= GABBRO_DISPLAY_H);
  assert((GABBRO_PLOT_Y0 + GABBRO_PLOT_H - 1) - CGM_Y_LABEL_HALF_OFFSET + 11 <=
         (GABBRO_PLOT_Y0 + GABBRO_PLOT_H - 1) + 8 - 2);
  assert((GABBRO_PLOT_Y0 + GABBRO_PLOT_H - 1) + 8 + 12 <= GABBRO_DEXCOM_H);

  assert(EMERY_DISPLAY_W == 200 && EMERY_DISPLAY_H == 228);
  assert(EMERY_PLOT_Y0 == 5 && EMERY_PLOT_H == 59);
  assert(EMERY_DATE_MON_Y == 27 && EMERY_WEATHER_RANGE_Y == 27);
  assert(EMERY_DATE_X + EMERY_DATE_W <= EMERY_WEATHER_X);
  assert(EMERY_STRIPE_TOP_Y + EMERY_STRIPE_TOP_H <= EMERY_TIME_Y);
  assert(EMERY_TIME_Y + EMERY_TIME_H <= EMERY_STRIPE_BOT_Y);
  assert(EMERY_STRIPE_BOT_Y + EMERY_STRIPE_BOT_H <= EMERY_DEXCOM_Y);
  assert(EMERY_DEXCOM_Y + EMERY_DEXCOM_H <= EMERY_BATTERY_Y);
  assert(EMERY_BATTERY_Y + EMERY_BATTERY_H <= EMERY_DISPLAY_H);
  assert((EMERY_PLOT_Y0 + EMERY_PLOT_H - 1) - CGM_Y_LABEL_HALF_OFFSET + 11 <=
         (EMERY_PLOT_Y0 + EMERY_PLOT_H - 1) + 8 - 2);
  assert((EMERY_PLOT_Y0 + EMERY_PLOT_H - 1) + 8 + 12 <= EMERY_DEXCOM_H);

  /* gabbro Quick View: animation ticks (215..259) cap dex_h to GABBRO_DEXCOM_H */
  CompactLayout g250 = layout_compute_compact_gabbro(250);
  assert(g250.dexcom_frame.origin.y == GABBRO_QV_DEXCOM_Y);
  assert(g250.dexcom_frame.size.h == GABBRO_DEXCOM_H);
  assert(g250.plot_y0 == 5);
  assert(g250.plot_h == GABBRO_DEXCOM_H - GABBRO_QV_PLOT_BOTTOM_PAD);
  assert_qv_below_plot_xaxis(&g250);

  /* gabbro Quick View: standard 161px */
  CompactLayout g161 = layout_compute_compact_gabbro(161);
  assert(g161.top_fade.origin.y == 16 && g161.top_fade.size.h == 12);
  assert(g161.time_frame.origin.y == 28 && g161.time_frame.size.h == 41);
  assert(g161.bot_fade.origin.y == 69 && g161.bot_fade.size.h == 9);
  assert(g161.dexcom_frame.origin.y == 79 && g161.dexcom_frame.size.h == 82);
  assert(g161.dexcom_frame.origin.y >= g161.bot_fade.origin.y + g161.bot_fade.size.h + 1);
  assert(g161.plot_x0_centered == 32 && g161.plot_w_centered == 196);
  assert(g161.plot_x0_outside == 36 && g161.plot_w_outside == 192);
  assert(g161.plot_y0 == 5 && g161.plot_h == 57);
  assert(g161.dexcom_frame.origin.y + g161.dexcom_frame.size.h <= 161);
  assert_qv_below_plot_xaxis(&g161);

  /* gabbro Quick View: 140px (just above 135px overshoot threshold) */
  CompactLayout g140 = layout_compute_compact_gabbro(140);
  assert(g140.top_fade.size.h == 12 && g140.bot_fade.size.h == 9);
  assert(g140.time_frame.origin.y == 28 && g140.time_frame.size.h == 41);
  assert(g140.dexcom_frame.origin.y == 79 && g140.dexcom_frame.size.h == 61);
  assert(g140.plot_y0 == 5 && g140.plot_h == 36);
  assert(g140.dexcom_frame.origin.y + g140.dexcom_frame.size.h <= 140);
  assert_qv_below_plot_xaxis(&g140);

  /* gabbro Quick View: 120px overshoot */
  CompactLayout g120 = layout_compute_compact_gabbro(120);
  assert(g120.top_fade.size.h == 0 && g120.bot_fade.size.h == 0);
  assert(g120.time_frame.origin.y == 14 && g120.time_frame.size.h == 41);
  assert(g120.dexcom_frame.origin.y == 55 && g120.dexcom_frame.size.h == 65);
  assert(g120.plot_y0 == 5 && g120.plot_h == 40);
  assert(g120.dexcom_frame.origin.y + g120.dexcom_frame.size.h <= 120);
  assert_qv_below_plot_xaxis(&g120);

  /* gabbro Quick View: extreme < 112px preserves below-plot X-axis padding */
  CompactLayout g90 = layout_compute_compact_gabbro(90);
  assert(g90.dexcom_frame.origin.y == 55 && g90.dexcom_frame.size.h == 35);
  assert(g90.plot_y0 == 5 && g90.plot_h == 10);
  assert_qv_below_plot_xaxis(&g90);

  /* emery Quick View: standard 169px */
  CompactLayout e169 = layout_compute_compact_emery(169);
  assert(e169.top_fade.origin.y == 5 && e169.top_fade.size.h == 15);
  assert(e169.time_frame.origin.y == 20 && e169.time_frame.size.h == 42);
  assert(e169.bot_fade.origin.y == 62 && e169.bot_fade.size.h == 15);
  assert(e169.dexcom_frame.origin.y == 81 && e169.dexcom_frame.size.h == 84);
  assert(e169.dexcom_frame.origin.y >= e169.bot_fade.origin.y + e169.bot_fade.size.h + 4);
  assert(e169.dexcom_frame.origin.y + e169.dexcom_frame.size.h <= 165);
  assert(e169.plot_y0 == 5 && e169.plot_h == 59);
  assert(e169.dexcom_frame.origin.y + e169.dexcom_frame.size.h <= 169);
  assert_qv_below_plot_xaxis(&e169);

  /* emery Quick View: 164px & 165px use squeeze branch and stay inside unobstructed_h */
  CompactLayout e165 = layout_compute_compact_emery(165);
  assert(e165.dexcom_frame.origin.y + e165.dexcom_frame.size.h <= 165);
  assert(e165.plot_y0 == 5 && e165.plot_h == 59);
  assert_qv_below_plot_xaxis(&e165);
  CompactLayout e164 = layout_compute_compact_emery(164);
  assert(e164.dexcom_frame.origin.y + e164.dexcom_frame.size.h <= 164);
  assert(e164.plot_y0 == 5 && e164.plot_h == 59);
  assert_qv_below_plot_xaxis(&e164);

  /* emery Quick View: XL 158px */
  CompactLayout e158 = layout_compute_compact_emery(158);
  assert(e158.top_fade.origin.y == 2 && e158.top_fade.size.h == 14);
  assert(e158.time_frame.origin.y == 16 && e158.time_frame.size.h == 42);
  assert(e158.bot_fade.origin.y == 58 && e158.bot_fade.size.h == 14);
  assert(e158.dexcom_frame.origin.y == 72 && e158.dexcom_frame.size.h == 84);
  assert(e158.plot_y0 == 5 && e158.plot_h == 59);
  assert(e158.dexcom_frame.origin.y + e158.dexcom_frame.size.h <= 158);
  assert_qv_below_plot_xaxis(&e158);

  /* emery Quick View: 130px overshoot */
  CompactLayout e130 = layout_compute_compact_emery(130);
  assert(e130.top_fade.size.h == 0 && e130.bot_fade.size.h == 0);
  assert(e130.time_frame.origin.y == 0 && e130.time_frame.size.h == 42);
  assert(e130.dexcom_frame.origin.y == 42 && e130.dexcom_frame.size.h == 88);
  assert(e130.plot_y0 == 5 && e130.plot_h == 63);
  assert(e130.dexcom_frame.origin.y + e130.dexcom_frame.size.h <= 130);
  assert_qv_below_plot_xaxis(&e130);

  /* emery Quick View: extreme < 90px preserves below-plot X-axis padding */
  CompactLayout e70 = layout_compute_compact_emery(70);
  assert(e70.dexcom_frame.origin.y == 42 && e70.dexcom_frame.size.h == 28);
  assert(e70.plot_y0 == 5 && e70.plot_h == 3);
  assert_qv_below_plot_xaxis(&e70);
}

static void test_launch_refresh_mode(void) {
  const int now = 1700000000;
  const int all_statuses[] = {
    DEXCOM_STATUS_OK,
    DEXCOM_STATUS_SYNC,
    DEXCOM_STATUS_SETUP,
    DEXCOM_STATUS_AUTH_ERR,
    DEXCOM_STATUS_NET_ERR,
    DEXCOM_STATUS_NONE,
    DEXCOM_STATUS_NO_PLUGIN,
    99
  };

  /* bt_connected == false on all statuses -> NONE */
  for (size_t i = 0; i < sizeof(all_statuses) / sizeof(all_statuses[0]); i++) {
    int st = all_statuses[i];
    assert(cgm_launch_refresh_mode(st, true, now, now, false) == CGM_LAUNCH_REFRESH_NONE);
    assert(cgm_launch_refresh_mode(st, true, now - 400, now, false) == CGM_LAUNCH_REFRESH_NONE);
    assert(cgm_launch_refresh_mode(st, true, now - 1000, now, false) == CGM_LAUNCH_REFRESH_NONE);
    assert(cgm_launch_refresh_mode(st, false, 0, now, false) == CGM_LAUNCH_REFRESH_NONE);
  }

  /* DEXCOM_STATUS_SYNC -> OVERLAY */
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_SYNC, false, 0, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_SYNC, true, now, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_SYNC, true, now - 400, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_SYNC, true, now - 1000, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);

  /* DEXCOM_STATUS_OK: fresh -> NONE, 360..599 -> QUIET_PILL, >=600 / invalid -> OVERLAY */
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, now + 60, now, true) == CGM_LAUNCH_REFRESH_NONE);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, now, now, true) == CGM_LAUNCH_REFRESH_NONE);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, now - 20, now, true) == CGM_LAUNCH_REFRESH_NONE);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, now - 359, now, true) == CGM_LAUNCH_REFRESH_NONE);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, now - 360, now, true) == CGM_LAUNCH_REFRESH_QUIET_PILL);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, now - 480, now, true) == CGM_LAUNCH_REFRESH_QUIET_PILL);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, now - 599, now, true) == CGM_LAUNCH_REFRESH_QUIET_PILL);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, now - 600, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, now - 1500, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, now - 3600, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, now - 21600, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, 0, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, false, now, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, now + 61, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);

  /* DEXCOM_STATUS_NET_ERR: fresh -> NONE, stale/missing -> OVERLAY */
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_NET_ERR, true, now + 60, now, true) == CGM_LAUNCH_REFRESH_NONE);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_NET_ERR, true, now, now, true) == CGM_LAUNCH_REFRESH_NONE);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_NET_ERR, true, now - 359, now, true) == CGM_LAUNCH_REFRESH_NONE);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_NET_ERR, true, now - 360, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_NET_ERR, true, now - 600, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_NET_ERR, true, 0, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_NET_ERR, false, now, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_NET_ERR, true, now + 61, now, true) == CGM_LAUNCH_REFRESH_OVERLAY);

  /* Other statuses -> NONE */
  const int none_statuses[] = {
    DEXCOM_STATUS_SETUP,
    DEXCOM_STATUS_AUTH_ERR,
    DEXCOM_STATUS_NONE,
    DEXCOM_STATUS_NO_PLUGIN,
    99
  };
  for (size_t i = 0; i < sizeof(none_statuses) / sizeof(none_statuses[0]); i++) {
    int st = none_statuses[i];
    assert(cgm_launch_refresh_mode(st, true, now, now, true) == CGM_LAUNCH_REFRESH_NONE);
    assert(cgm_launch_refresh_mode(st, true, now - 400, now, true) == CGM_LAUNCH_REFRESH_NONE);
    assert(cgm_launch_refresh_mode(st, true, now - 1000, now, true) == CGM_LAUNCH_REFRESH_NONE);
    assert(cgm_launch_refresh_mode(st, false, 0, now, true) == CGM_LAUNCH_REFRESH_NONE);
  }

  /* INT32_MAX / INT32_MIN signed-overflow safety */
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, INT32_MIN, INT32_MAX, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, INT32_MAX, INT32_MIN, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_NET_ERR, true, INT32_MIN, INT32_MAX, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_NET_ERR, true, INT32_MAX, INT32_MIN, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, INT32_MAX - 359, INT32_MAX, true) == CGM_LAUNCH_REFRESH_NONE);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, INT32_MAX - 360, INT32_MAX, true) == CGM_LAUNCH_REFRESH_QUIET_PILL);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, INT32_MAX - 600, INT32_MAX, true) == CGM_LAUNCH_REFRESH_OVERLAY);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, INT32_MAX, INT32_MAX - 60, true) == CGM_LAUNCH_REFRESH_NONE);
  assert(cgm_launch_refresh_mode(DEXCOM_STATUS_OK, true, INT32_MAX, INT32_MAX - 61, true) == CGM_LAUNCH_REFRESH_OVERLAY);
}

int main(void) {
  test_thresholds_validation_and_sanitize();
  test_map_y();
  test_decode_shift_and_delta_history();
  test_compute_next_anchor();
  test_format_dexcom_value_and_age();
  test_launch_refresh_mode();
  test_window_and_x_labels();
  test_theme_schedule_and_clinical_stripe();
  test_format_time_and_date();
  test_poll_scheduler();
  test_multi_point_delta_history();
  test_dynamic_effective_plot_max();
  test_dynamic_effective_plot_min();
  test_y_axis_strict_alignment_and_share_min();
  test_glucose_units();
  test_layout_and_quick_view();
  printf("All host C unit tests passed!\n");
  return 0;
}
