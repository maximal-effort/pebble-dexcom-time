#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define CGM_MAX_HISTORY_LEN    72
#define CGM_MAX_DELTA_BINS     12
#define CGM_DELTA_HISTORY_MAGIC 0xFFFEu
#define CGM_DEFAULT_WINDOW_MIN 120
#define CGM_MIN_WINDOW_MIN     30
#define CGM_MAX_WINDOW_MIN     360
#define CGM_WINDOW_STEP_MIN    30

#define CGM_MISSING_VALUE      0xFFFF
#define CGM_PLOT_Y0            5
#define CGM_PLOT_H             60
#define CGM_PLOT_Y_MAX         (CGM_PLOT_Y0 + CGM_PLOT_H - 1)
#define CGM_SHARE_MAX_GAP_PX   2
#define CGM_SHARE_MIN_GAP_PX   3
#define CGM_Y_LABEL_HALF_OFFSET 5
#define CGM_FRESH_HOLD_SEC     360
#define CGM_TREND_MAX_AGE_SEC  600

typedef enum {
  DEXCOM_STATUS_OK = 0,
  DEXCOM_STATUS_SYNC = 1,
  DEXCOM_STATUS_SETUP = 2,
  DEXCOM_STATUS_AUTH_ERR = 3,
  DEXCOM_STATUS_NET_ERR = 4,
  DEXCOM_STATUS_NONE = 5,
  DEXCOM_STATUS_NO_PLUGIN = 6
} DexcomStatus;

typedef enum {
  CGM_LAUNCH_REFRESH_NONE = 0,
  CGM_LAUNCH_REFRESH_QUIET_PILL = 1,
  CGM_LAUNCH_REFRESH_OVERLAY = 2
} CgmLaunchRefreshMode;

#define CGM_THRESHOLD_MIN      40
#define CGM_THRESHOLD_MAX      400

#define CGM_UNIT_MGDL          0u
#define CGM_UNIT_MMOL          1u

#define CGM_DEFAULT_PLOT_MIN   60
#define CGM_DEFAULT_TARGET_MIN 80
#define CGM_DEFAULT_TARGET_MAX 180
#define CGM_DEFAULT_PLOT_MAX   240

typedef struct {
  int32_t plot_min;
  int32_t target_min;
  int32_t target_max;
  int32_t plot_max;
} CgmThresholds;

typedef struct {
  int y_ideals[4];
  int label_y[4];
  bool show_tgt_max;
  bool show_tgt_min;
  bool share_max;
  bool share_min;
  int y_grid_top;
  int y_grid_bot;
  bool label_show[4];
  char labels[4][16];
} CgmYAxisLayout;

bool cgm_is_valid_bin(uint16_t v);
int32_t cgm_mgdl_to_mmol10(int32_t mgdl);
int32_t cgm_mmol10_to_mgdl(int32_t mmol10);
uint8_t cgm_sanitize_glucose_unit(int unit);
int32_t cgm_compute_effective_plot_min_unit(const uint16_t shifted_history[CGM_MAX_HISTORY_LEN],
                                            int window_bins,
                                            int32_t plot_min,
                                            int32_t target_min,
                                            int32_t plot_max,
                                            bool dynamic_min,
                                            uint8_t unit);
int32_t cgm_compute_effective_plot_min(const uint16_t shifted_history[CGM_MAX_HISTORY_LEN],
                                       int window_bins,
                                       int32_t plot_min,
                                       int32_t target_min,
                                       int32_t plot_max,
                                       bool dynamic_min);
int32_t cgm_compute_effective_plot_max_unit(const uint16_t shifted_history[CGM_MAX_HISTORY_LEN],
                                            int window_bins,
                                            int32_t plot_min,
                                            int32_t target_max,
                                            int32_t plot_max,
                                            bool dynamic_max,
                                            uint8_t unit);
int32_t cgm_compute_effective_plot_max(const uint16_t shifted_history[CGM_MAX_HISTORY_LEN],
                                       int window_bins,
                                       int32_t plot_min,
                                       int32_t target_max,
                                       int32_t plot_max,
                                       bool dynamic_max);
void cgm_compute_y_axis_layout(CgmYAxisLayout *out,
                               int32_t eff_plot_min,
                               int32_t target_min,
                               int32_t target_max,
                               int32_t eff_plot_max,
                               int plot_y0,
                               int plot_h,
                               int asc16,
                               uint8_t unit);
bool cgm_is_off_chart(int val, int32_t plot_min, int32_t plot_max, uint8_t unit);
bool cgm_thresholds_valid(int32_t plot_min, int32_t target_min, int32_t target_max, int32_t plot_max);
void cgm_thresholds_sanitize(CgmThresholds *out, int32_t plot_min, int32_t target_min, int32_t target_max, int32_t plot_max);
int cgm_sanitize_window_min(int window_min);
void cgm_format_x_axis_labels(int window_min, char left_out[8], char mid_out[8], char right_out[8]);
int cgm_map_y(int val, int32_t plot_min, int32_t plot_max, int plot_y0, int plot_h);
size_t cgm_decode_history_bytes(const uint8_t *bytes, size_t byte_len, uint16_t out[CGM_MAX_HISTORY_LEN]);
size_t cgm_decode_delta_history_bytes(const uint8_t *bytes, size_t byte_len, uint16_t out[CGM_MAX_DELTA_BINS]);
int cgm_compute_shift_bins(int anchor_ts, int now_ts);
int cgm_compute_display_shift(int anchor_ts, int reading_ts, int now_ts);
bool cgm_compute_next_anchor(int timestamp, int now, int *out_anchor);
int cgm_shift_history(const uint16_t in[CGM_MAX_HISTORY_LEN], int anchor_ts, int now_ts, uint16_t out[CGM_MAX_HISTORY_LEN]);
int cgm_shift_history_display(const uint16_t in[CGM_MAX_HISTORY_LEN], int anchor_ts, int reading_ts, int now_ts,
                              uint16_t out[CGM_MAX_HISTORY_LEN]);
void cgm_append_delta_reading(uint16_t history[CGM_MAX_HISTORY_LEN], int prev_anchor_ts, int new_anchor_ts,
                              int reading_ts, int value);
void cgm_apply_delta_history(uint16_t history[CGM_MAX_HISTORY_LEN], int prev_anchor_ts, int new_anchor_ts,
                             int reading_ts, const uint16_t *delta_vals, size_t delta_count);
void cgm_format_dexcom_value_unit(int value, uint8_t unit, char *out, size_t out_size);
void cgm_format_dexcom_value(int value, char *out, size_t out_size);
void cgm_format_threshold_label(int32_t mgdl, uint8_t unit, char *out, size_t out_size);
void cgm_format_dexcom_age(int timestamp, int now, char *out, size_t out_size);
CgmLaunchRefreshMode cgm_launch_refresh_mode(int status, bool has_valid_reading,
                                             int reading_ts, int now_ts, bool bt_connected);
