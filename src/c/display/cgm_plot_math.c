#include "cgm_plot_math.h"
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

bool cgm_is_valid_bin(uint16_t v) {
  return (v != CGM_MISSING_VALUE) && (v != 0) && (v <= 1000);
}

int32_t cgm_mgdl_to_mmol10(int32_t mgdl) {
  if (mgdl <= 0) {
    return 0;
  }
  return (int32_t)(((int64_t)mgdl * 100000 + 90091) / 180182);
}

int32_t cgm_mmol10_to_mgdl(int32_t mmol10) {
  if (mmol10 <= 0) {
    return 0;
  }
  return (int32_t)(((int64_t)mmol10 * 180182 + 50000) / 100000);
}

uint8_t cgm_sanitize_glucose_unit(int unit) {
  return (unit == (int)CGM_UNIT_MMOL) ? CGM_UNIT_MMOL : CGM_UNIT_MGDL;
}

int32_t cgm_compute_effective_plot_min_unit(const uint16_t shifted_history[CGM_MAX_HISTORY_LEN],
                                            int window_bins,
                                            int32_t plot_min,
                                            int32_t target_min,
                                            int32_t plot_max,
                                            bool dynamic_min,
                                            uint8_t unit) {
  if (!dynamic_min || plot_max <= plot_min) {
    return plot_min;
  }

  if (unit == CGM_UNIT_MMOL) {
    int32_t baseline = (target_min < plot_max)
      ? target_min
      : cgm_mmol10_to_mgdl(cgm_mgdl_to_mmol10(plot_max) - 10);
    if (baseline < plot_min) {
      baseline = plot_min;
    }
    if (plot_min >= baseline) {
      return plot_min;
    }
    if (!shifted_history || window_bins < 1) {
      return baseline;
    }
    int wb = window_bins;
    if (wb < 6) wb = 6;
    if (wb > CGM_MAX_HISTORY_LEN) wb = CGM_MAX_HISTORY_LEN;
    int start_idx = CGM_MAX_HISTORY_LEN - wb;
    bool found = false;
    int32_t trough = INT32_MAX;
    for (int i = 0; i < wb; i++) {
      uint16_t v = shifted_history[start_idx + i];
      if (cgm_is_valid_bin(v) && (int32_t)v < trough) {
        trough = (int32_t)v;
        found = true;
      }
    }
    if (!found) {
      return baseline;
    }
    int32_t baseline_m10 = cgm_mgdl_to_mmol10(baseline);
    int32_t plot_min_m10 = cgm_mgdl_to_mmol10(plot_min);
    int32_t trough_m10 = cgm_mgdl_to_mmol10(trough);
    if (trough >= baseline || trough_m10 >= baseline_m10) {
      return baseline;
    }
    if (trough <= plot_min || trough_m10 <= plot_min_m10) {
      return plot_min;
    }
    int32_t step_m10 = (trough_m10 / 10) * 10;
    int32_t eff = cgm_mmol10_to_mgdl(step_m10);
    if (eff < plot_min) eff = plot_min;
    if (eff > baseline) eff = baseline;
    return eff;
  }

  int32_t ceil_min = (target_min < plot_max)
    ? target_min
    : (((int64_t)plot_max - (int64_t)plot_min > 10) ? (plot_max - 10) : plot_min);
  if (plot_min >= ceil_min) {
    return plot_min;
  }
  if (!shifted_history || window_bins < 1) {
    return ceil_min;
  }
  int wb = (window_bins > CGM_MAX_HISTORY_LEN) ? CGM_MAX_HISTORY_LEN : window_bins;
  int start_idx = CGM_MAX_HISTORY_LEN - wb;
  bool found = false;
  int32_t min_val = INT32_MAX;
  for (int i = 0; i < wb; i++) {
    uint16_t v = shifted_history[start_idx + i];
    if (cgm_is_valid_bin(v) && (int32_t)v < min_val) {
      min_val = (int32_t)v;
      found = true;
    }
  }
  if (!found || min_val >= ceil_min) {
    return ceil_min;
  }
  if (min_val <= plot_min) {
    return plot_min;
  }
  int32_t rounded = (min_val / 10) * 10;
  if (rounded < plot_min) rounded = plot_min;
  if (rounded > ceil_min) rounded = ceil_min;
  return rounded;
}

int32_t cgm_compute_effective_plot_min(const uint16_t shifted_history[CGM_MAX_HISTORY_LEN],
                                       int window_bins,
                                       int32_t plot_min,
                                       int32_t target_min,
                                       int32_t plot_max,
                                       bool dynamic_min) {
  return cgm_compute_effective_plot_min_unit(shifted_history, window_bins, plot_min, target_min, plot_max, dynamic_min,
                                             CGM_UNIT_MGDL);
}

int32_t cgm_compute_effective_plot_max_unit(const uint16_t shifted_history[CGM_MAX_HISTORY_LEN],
                                            int window_bins,
                                            int32_t plot_min,
                                            int32_t target_max,
                                            int32_t plot_max,
                                            bool dynamic_max,
                                            uint8_t unit) {
  if (unit == CGM_UNIT_MMOL) {
    if (!dynamic_max || plot_max <= plot_min) {
      return plot_max;
    }
    int32_t baseline = (target_max > plot_min)
      ? target_max
      : cgm_mmol10_to_mgdl(cgm_mgdl_to_mmol10(plot_min) + 10);
    if (baseline > plot_max) {
      baseline = plot_max;
    }
    if (plot_max <= baseline) {
      return plot_max;
    }
    if (!shifted_history || window_bins < 1) {
      return baseline;
    }
    int wb = window_bins;
    if (wb < 6) wb = 6;
    if (wb > CGM_MAX_HISTORY_LEN) wb = CGM_MAX_HISTORY_LEN;
    int start_idx = CGM_MAX_HISTORY_LEN - wb;
    int32_t peak = 0;
    for (int i = 0; i < wb; i++) {
      uint16_t v = shifted_history[start_idx + i];
      if (cgm_is_valid_bin(v) && (int32_t)v > peak) {
        peak = (int32_t)v;
      }
    }
    int32_t baseline_m10 = cgm_mgdl_to_mmol10(baseline);
    int32_t plot_max_m10 = cgm_mgdl_to_mmol10(plot_max);
    int32_t peak_m10 = cgm_mgdl_to_mmol10(peak);
    if (peak == 0 || peak <= baseline || peak_m10 <= baseline_m10) {
      return baseline;
    }
    if (peak >= plot_max || peak_m10 >= plot_max_m10) {
      return plot_max;
    }
    int32_t step_m10 = ((peak_m10 + 9) / 10) * 10;
    int32_t step_mgdl = cgm_mmol10_to_mgdl(step_m10);
    if (step_mgdl < baseline) step_mgdl = baseline;
    if (step_mgdl > plot_max) step_mgdl = plot_max;
    return step_mgdl;
  }

  int32_t floor_max = target_max;
  if (floor_max <= plot_min) {
    floor_max = plot_min + 10;
    if (floor_max > plot_max) {
      floor_max = plot_max;
    }
  }
  if (!dynamic_max || plot_max <= floor_max) {
    return plot_max;
  }
  if (!shifted_history || window_bins < 1) {
    return floor_max;
  }
  if (window_bins > CGM_MAX_HISTORY_LEN) {
    window_bins = CGM_MAX_HISTORY_LEN;
  }

  int start_idx = CGM_MAX_HISTORY_LEN - window_bins;
  int32_t max_val = 0;
  for (int i = 0; i < window_bins; i++) {
    uint16_t v = shifted_history[start_idx + i];
    if (cgm_is_valid_bin(v) && (int32_t)v > max_val) {
      max_val = (int32_t)v;
    }
  }

  if (max_val <= floor_max) {
    return floor_max;
  }
  if (max_val >= plot_max) {
    return plot_max;
  }

  int32_t rounded = ((max_val + 9) / 10) * 10;
  if (rounded > plot_max) {
    rounded = plot_max;
  }
  if (rounded < floor_max) {
    rounded = floor_max;
  }
  return rounded;
}

int32_t cgm_compute_effective_plot_max(const uint16_t shifted_history[CGM_MAX_HISTORY_LEN],
                                       int window_bins,
                                       int32_t plot_min,
                                       int32_t target_max,
                                       int32_t plot_max,
                                       bool dynamic_max) {
  return cgm_compute_effective_plot_max_unit(shifted_history, window_bins, plot_min, target_max, plot_max, dynamic_max,
                                             CGM_UNIT_MGDL);
}

void cgm_compute_y_axis_layout(CgmYAxisLayout *out,
                               int32_t eff_plot_min,
                               int32_t target_min,
                               int32_t target_max,
                               int32_t eff_plot_max,
                               int plot_y0,
                               int plot_h,
                               int asc16,
                               uint8_t unit) {
  if (!out) {
    return;
  }
  const int32_t vals[4] = {
    eff_plot_max,
    target_max,
    target_min,
    eff_plot_min
  };
  int half_off = (asc16 - 2) / 2;
  for (int i = 0; i < 4; i++) {
    out->y_ideals[i] = cgm_map_y((int)vals[i], eff_plot_min, eff_plot_max, plot_y0, plot_h);
    out->label_y[i] = out->y_ideals[i] - half_off;
    cgm_format_threshold_label(vals[i], unit, out->labels[i], sizeof(out->labels[i]));
    out->label_show[i] = false;
  }

  int y_plot_max = out->y_ideals[0];
  int y_tgt_max  = out->y_ideals[1];
  int y_tgt_min  = out->y_ideals[2];
  int y_plot_min = out->y_ideals[3];

  bool show_tgt_max = (target_max >= eff_plot_min) && (target_max <= eff_plot_max);
  bool show_tgt_min = (target_min >= eff_plot_min) && (target_min <= eff_plot_max);
  out->show_tgt_max = show_tgt_max;
  out->show_tgt_min = show_tgt_min;

  bool share_max_tgt_max = show_tgt_max &&
                           ((eff_plot_max == target_max) ||
                            ((y_tgt_max - y_plot_max) < CGM_SHARE_MAX_GAP_PX) ||
                            (strcmp(out->labels[0], out->labels[1]) == 0));
  bool share_max_tgt_min = show_tgt_min &&
                           ((eff_plot_max == target_min) ||
                            ((y_tgt_min - y_plot_max) < CGM_SHARE_MAX_GAP_PX) ||
                            (strcmp(out->labels[0], out->labels[2]) == 0));
  out->share_max = share_max_tgt_max || share_max_tgt_min;
  out->y_grid_top = share_max_tgt_max ? y_tgt_max : (share_max_tgt_min ? y_tgt_min : y_plot_max);

  bool share_min_tgt_min = show_tgt_min &&
                           ((eff_plot_min == target_min) ||
                            ((y_plot_min - y_tgt_min) < CGM_SHARE_MIN_GAP_PX) ||
                            (strcmp(out->labels[3], out->labels[2]) == 0));
  bool share_min_tgt_max = show_tgt_max &&
                           ((eff_plot_min == target_max) ||
                            ((y_plot_min - y_tgt_max) < CGM_SHARE_MIN_GAP_PX) ||
                            (strcmp(out->labels[3], out->labels[1]) == 0));
  out->share_min = share_min_tgt_min || share_min_tgt_max;
  out->y_grid_bot = share_min_tgt_min ? y_tgt_min : (share_min_tgt_max ? y_tgt_max : y_plot_min);

  int min_sep = asc16 + 2;
  bool dedup_tgt = show_tgt_max && show_tgt_min &&
                   (strcmp(out->labels[1], out->labels[2]) == 0);
  if (show_tgt_max) {
    out->label_show[1] = true;
  }
  if (show_tgt_min && !dedup_tgt &&
      (!out->label_show[1] || abs(out->label_y[2] - out->label_y[1]) >= min_sep)) {
    out->label_show[2] = true;
  }
  if (!out->share_max) {
    bool ok = true;
    if (out->label_show[1] && abs(out->label_y[0] - out->label_y[1]) < min_sep) ok = false;
    if (out->label_show[2] && abs(out->label_y[0] - out->label_y[2]) < min_sep) ok = false;
    out->label_show[0] = ok;
  }
  if (!out->share_min) {
    bool ok = true;
    if (out->label_show[1] && abs(out->label_y[3] - out->label_y[1]) < min_sep) ok = false;
    if (out->label_show[2] && abs(out->label_y[3] - out->label_y[2]) < min_sep) ok = false;
    if (out->label_show[0] && abs(out->label_y[3] - out->label_y[0]) < min_sep) ok = false;
    out->label_show[3] = ok;
  }
}

bool cgm_is_off_chart(int val, int32_t plot_min, int32_t plot_max, uint8_t unit) {
  if (val <= 39 || val >= 401) {
    return true;
  }
  if (unit == CGM_UNIT_MMOL) {
    int32_t v10 = cgm_mgdl_to_mmol10(val);
    return (v10 < cgm_mgdl_to_mmol10(plot_min)) || (v10 > cgm_mgdl_to_mmol10(plot_max));
  }
  return ((int32_t)val < plot_min) || ((int32_t)val > plot_max);
}

bool cgm_thresholds_valid(int32_t plot_min, int32_t target_min, int32_t target_max, int32_t plot_max) {
  return (plot_min >= CGM_THRESHOLD_MIN) &&
         (plot_min < plot_max) &&
         (plot_max <= CGM_THRESHOLD_MAX) &&
         (target_min >= CGM_THRESHOLD_MIN) &&
         (target_min < target_max) &&
         (target_max <= CGM_THRESHOLD_MAX);
}

void cgm_thresholds_sanitize(CgmThresholds *out, int32_t plot_min, int32_t target_min, int32_t target_max, int32_t plot_max) {
  if (!out) {
    return;
  }
  if (cgm_thresholds_valid(plot_min, target_min, target_max, plot_max)) {
    out->plot_min = plot_min;
    out->target_min = target_min;
    out->target_max = target_max;
    out->plot_max = plot_max;
  } else {
    out->plot_min = CGM_DEFAULT_PLOT_MIN;
    out->target_min = CGM_DEFAULT_TARGET_MIN;
    out->target_max = CGM_DEFAULT_TARGET_MAX;
    out->plot_max = CGM_DEFAULT_PLOT_MAX;
  }
}

int cgm_sanitize_window_min(int window_min) {
  if (window_min < CGM_MIN_WINDOW_MIN || window_min > CGM_MAX_WINDOW_MIN) {
    return CGM_DEFAULT_WINDOW_MIN;
  }
  int snapped = ((window_min + (CGM_WINDOW_STEP_MIN / 2)) / CGM_WINDOW_STEP_MIN) * CGM_WINDOW_STEP_MIN;
  if (snapped < CGM_MIN_WINDOW_MIN) return CGM_MIN_WINDOW_MIN;
  if (snapped > CGM_MAX_WINDOW_MIN) return CGM_MAX_WINDOW_MIN;
  return snapped;
}

static void format_hours_tick(int mins, char out[8]) {
  if (mins <= 0) {
    snprintf(out, 8, "0");
    return;
  }
  int hrs = mins / 60;
  int rem = mins % 60;
  if (hrs > 24) hrs = 24;
  if (rem == 0) {
    snprintf(out, 8, "-%dh", hrs);
  } else if (rem == 30) {
    snprintf(out, 8, "-%d.5h", hrs);
  } else {
    int hundredths = (rem * 100 + 30) / 60;
    if (hundredths > 99) hundredths = 99;
    snprintf(out, 8, "-%d.%02dh", hrs, hundredths);
  }
}

void cgm_format_x_axis_labels(int window_min, char left_out[8], char mid_out[8], char right_out[8]) {
  int w = cgm_sanitize_window_min(window_min);
  if (left_out) {
    format_hours_tick(w, left_out);
  }
  if (mid_out) {
    format_hours_tick(w / 2, mid_out);
  }
  if (right_out) {
    snprintf(right_out, 8, "0");
  }
}

int cgm_map_y(int val, int32_t plot_min, int32_t plot_max, int plot_y0, int plot_h) {
  if (plot_h < 2 || plot_max <= plot_min) {
    return plot_y0 + (plot_h > 0 ? plot_h - 1 : 0);
  }
  int32_t clamped = val;
  if (clamped < plot_min) {
    clamped = plot_min;
  } else if (clamped > plot_max) {
    clamped = plot_max;
  }
  uint32_t den = (uint32_t)plot_max - (uint32_t)plot_min;
  uint32_t delta = (uint32_t)clamped - (uint32_t)plot_min;
  uint32_t span = (uint32_t)(plot_h - 1);
  int offset;
  if (den <= 1000000u && span <= 2000u) {
    offset = (int)(((delta * span) + (den / 2u)) / den);
  } else {
    uint64_t num = (uint64_t)delta * (uint64_t)span;
    offset = (int)((num + (uint64_t)(den / 2u)) / (uint64_t)den);
  }
  return plot_y0 + plot_h - 1 - offset;
}

size_t cgm_decode_history_bytes(const uint8_t *bytes, size_t byte_len, uint16_t out[CGM_MAX_HISTORY_LEN]) {
  if (out) {
    for (size_t i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
      out[i] = CGM_MISSING_VALUE;
    }
  }
  if (!bytes || !out || (byte_len & 1u) != 0) {
    return 0;
  }
  if (byte_len >= 2) {
    uint16_t first = (uint16_t)bytes[0] | ((uint16_t)bytes[1] << 8);
    if (first == CGM_DELTA_HISTORY_MAGIC) {
      return 0;
    }
  }
  size_t count = byte_len / 2;
  if (count < 6 || count > CGM_MAX_HISTORY_LEN) {
    return 0;
  }
  // Decode left-aligned into out[0..count-1] so callers indexing by length cannot over-read.
  for (size_t i = 0; i < count; i++) {
    out[i] = (uint16_t)bytes[2 * i] | ((uint16_t)bytes[2 * i + 1] << 8);
  }
  return count;
}

size_t cgm_decode_delta_history_bytes(const uint8_t *bytes, size_t byte_len, uint16_t out[CGM_MAX_DELTA_BINS]) {
  if (!bytes || !out || byte_len < 4 || (byte_len & 1u) != 0) {
    return 0;
  }
  uint16_t magic = (uint16_t)bytes[0] | ((uint16_t)bytes[1] << 8);
  if (magic != CGM_DELTA_HISTORY_MAGIC) {
    return 0;
  }
  size_t count = (byte_len / 2) - 1;
  if (count < 1 || count > CGM_MAX_DELTA_BINS) {
    return 0;
  }
  for (size_t i = 0; i < count; i++) {
    out[i] = (uint16_t)bytes[2 * (i + 1)] | ((uint16_t)bytes[2 * (i + 1) + 1] << 8);
  }
  return count;
}

static void shift_history_by_bins(const uint16_t in[CGM_MAX_HISTORY_LEN], int shift_bins,
                                  uint16_t out[CGM_MAX_HISTORY_LEN]) {
  for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
    int src = i + shift_bins;
    out[i] = (src >= 0 && src < CGM_MAX_HISTORY_LEN) ? in[src] : CGM_MISSING_VALUE;
  }
}

int cgm_compute_shift_bins(int anchor_ts, int now_ts) {
  if (anchor_ts <= 0 || now_ts <= anchor_ts) {
    return 0;
  }
  int64_t diff64 = (int64_t)now_ts - (int64_t)anchor_ts;
  if (diff64 >= (int64_t)CGM_MAX_HISTORY_LEN * 300) {
    return CGM_MAX_HISTORY_LEN;
  }
  int shift_bins = (int)(((int32_t)diff64 + 150) / 300);
  if (shift_bins > CGM_MAX_HISTORY_LEN) {
    shift_bins = CGM_MAX_HISTORY_LEN;
  }
  return shift_bins;
}

// Wall-clock display shift aligned with the reading lattice:
// - While the latest reading occupies the rightmost bin (anchor == reading) and is fresh (< 360s),
//   hold shift = 0 so normal 5m cycles never shift early or drop the live ring.
// - Once overdue (>= 360s) or already shifted (anchor > reading), shift cleanly by floor(diff / 300).
int cgm_compute_display_shift(int anchor_ts, int reading_ts, int now_ts) {
  if (anchor_ts <= 0 || now_ts <= anchor_ts) {
    return 0;
  }
  int64_t diff64 = (int64_t)now_ts - (int64_t)anchor_ts;
  if (diff64 >= (int64_t)CGM_MAX_HISTORY_LEN * 300) {
    return CGM_MAX_HISTORY_LEN;
  }
  int32_t diff = (int32_t)diff64;
  if (reading_ts > 0 && anchor_ts == reading_ts && diff < CGM_FRESH_HOLD_SEC) {
    return 0;
  }
  int shift_bins = (int)(diff / 300);
  if (shift_bins > CGM_MAX_HISTORY_LEN) {
    shift_bins = CGM_MAX_HISTORY_LEN;
  }
  return shift_bins;
}

bool cgm_compute_next_anchor(int timestamp, int now, int *out_anchor) {
  if (!out_anchor || timestamp <= 0 || (int64_t)timestamp > (int64_t)now + 300) {
    return false;
  }
  int bin_shift = cgm_compute_display_shift(timestamp, timestamp, now);
  int64_t anchor64 = (int64_t)timestamp + (int64_t)bin_shift * 300;
  if (anchor64 > (int64_t)INT32_MAX) {
    anchor64 = (int64_t)INT32_MAX;
  } else if (anchor64 < 0) {
    anchor64 = 0;
  }
  *out_anchor = (int)anchor64;
  return true;
}

int cgm_shift_history(const uint16_t in[CGM_MAX_HISTORY_LEN], int anchor_ts, int now_ts, uint16_t out[CGM_MAX_HISTORY_LEN]) {
  if (!out) {
    return 0;
  }
  if (!in) {
    for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
      out[i] = CGM_MISSING_VALUE;
    }
    return 0;
  }
  int shift_bins = cgm_compute_shift_bins(anchor_ts, now_ts);
  shift_history_by_bins(in, shift_bins, out);
  return shift_bins;
}

int cgm_shift_history_display(const uint16_t in[CGM_MAX_HISTORY_LEN], int anchor_ts, int reading_ts, int now_ts,
                              uint16_t out[CGM_MAX_HISTORY_LEN]) {
  if (!out) {
    return 0;
  }
  if (!in) {
    for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
      out[i] = CGM_MISSING_VALUE;
    }
    return 0;
  }
  int shift_bins = cgm_compute_display_shift(anchor_ts, reading_ts, now_ts);
  shift_history_by_bins(in, shift_bins, out);
  return shift_bins;
}

void cgm_append_delta_reading(uint16_t history[CGM_MAX_HISTORY_LEN], int prev_anchor_ts, int new_anchor_ts,
                              int reading_ts, int value) {
  if (!history) {
    return;
  }
  if (prev_anchor_ts <= 0 || new_anchor_ts < prev_anchor_ts) {
    for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
      history[i] = CGM_MISSING_VALUE;
    }
  } else if (new_anchor_ts > prev_anchor_ts) {
    uint16_t shifted[CGM_MAX_HISTORY_LEN];
    cgm_shift_history(history, prev_anchor_ts, new_anchor_ts, shifted);
    memcpy(history, shifted, sizeof(shifted));
  }

  if (reading_ts > 0 && value >= 1) {
    int offset = (reading_ts <= new_anchor_ts) ? cgm_compute_shift_bins(reading_ts, new_anchor_ts) : 0;
    int idx = CGM_MAX_HISTORY_LEN - 1 - offset;
    if (idx >= 0 && idx < CGM_MAX_HISTORY_LEN) {
      int clamped = (value > 1000) ? 1000 : value;
      history[idx] = (uint16_t)clamped;
    }
  }
}

void cgm_apply_delta_history(uint16_t history[CGM_MAX_HISTORY_LEN], int prev_anchor_ts, int new_anchor_ts,
                             int reading_ts, const uint16_t *delta_vals, size_t delta_count) {
  if (!history) {
    return;
  }
  if (prev_anchor_ts <= 0 || new_anchor_ts < prev_anchor_ts) {
    for (int i = 0; i < CGM_MAX_HISTORY_LEN; i++) {
      history[i] = CGM_MISSING_VALUE;
    }
  } else if (new_anchor_ts > prev_anchor_ts) {
    uint16_t shifted[CGM_MAX_HISTORY_LEN];
    cgm_shift_history(history, prev_anchor_ts, new_anchor_ts, shifted);
    memcpy(history, shifted, sizeof(shifted));
  }

  if (!delta_vals || delta_count == 0 || reading_ts <= 0) {
    return;
  }
  for (size_t j = 0; j < delta_count; j++) {
    int ts_j = reading_ts - (int)(delta_count - 1 - j) * 300;
    int offset = (ts_j <= new_anchor_ts) ? cgm_compute_shift_bins(ts_j, new_anchor_ts) : 0;
    int idx = CGM_MAX_HISTORY_LEN - 1 - offset;
    if (idx >= 0 && idx < CGM_MAX_HISTORY_LEN) {
      uint16_t v = delta_vals[j];
      if (cgm_is_valid_bin(v)) {
        history[idx] = v;
      } else {
        history[idx] = CGM_MISSING_VALUE;
      }
    }
  }
}

void cgm_format_dexcom_value_unit(int value, uint8_t unit, char *out, size_t out_size) {
  if (!out || out_size == 0) {
    return;
  }
  if (value <= 39) {
    snprintf(out, out_size, "LOW");
  } else if (value >= 401) {
    snprintf(out, out_size, "HIGH");
  } else if (unit == CGM_UNIT_MMOL) {
    int32_t m10 = cgm_mgdl_to_mmol10(value);
    snprintf(out, out_size, "%d.%d", (int)(m10 / 10), (int)(m10 % 10));
  } else {
    snprintf(out, out_size, "%d", value);
  }
}

void cgm_format_dexcom_value(int value, char *out, size_t out_size) {
  cgm_format_dexcom_value_unit(value, CGM_UNIT_MGDL, out, out_size);
}

void cgm_format_threshold_label(int32_t mgdl, uint8_t unit, char *out, size_t out_size) {
  if (!out || out_size == 0) {
    return;
  }
  if (unit == CGM_UNIT_MMOL) {
    int32_t m10 = cgm_mgdl_to_mmol10(mgdl);
    if (m10 % 10 == 0) {
      snprintf(out, out_size, "%d", (int)(m10 / 10));
    } else {
      snprintf(out, out_size, "%d.%d", (int)(m10 / 10), (int)(m10 % 10));
    }
  } else {
    snprintf(out, out_size, "%d", (int)mgdl);
  }
}

// Omit elapsed age completely while fresh (< 360s = 6 min), then show "6M".."59M" / "1H+".
void cgm_format_dexcom_age(int timestamp, int now, char *out, size_t out_size) {
  if (!out || out_size == 0) {
    return;
  }
  if (timestamp <= 0) {
    snprintf(out, out_size, "WAIT");
    return;
  }
  int64_t age64 = (int64_t)now - (int64_t)timestamp;
  if (age64 < -60) {
    snprintf(out, out_size, "WAIT");
    return;
  }
  if (age64 < 0) {
    age64 = 0;
  }
  if (age64 < CGM_FRESH_HOLD_SEC) {
    out[0] = '\0';
  } else if (age64 < 3600) {
    snprintf(out, out_size, "%dM", (int)((int32_t)age64 / 60));
  } else {
    snprintf(out, out_size, "1H+");
  }
}

CgmLaunchRefreshMode cgm_launch_refresh_mode(int status, bool has_valid_reading,
                                             int reading_ts, int now_ts, bool bt_connected) {
  if (!bt_connected) {
    return CGM_LAUNCH_REFRESH_NONE;
  }
  int64_t age64 = (int64_t)now_ts - (int64_t)reading_ts;
  if (status == DEXCOM_STATUS_SYNC) {
    return CGM_LAUNCH_REFRESH_OVERLAY;
  }
  if (status == DEXCOM_STATUS_OK) {
    if (!has_valid_reading || reading_ts <= 0 || age64 < -60 || age64 >= CGM_TREND_MAX_AGE_SEC) {
      return CGM_LAUNCH_REFRESH_OVERLAY;
    }
    if (age64 >= CGM_FRESH_HOLD_SEC) {
      return CGM_LAUNCH_REFRESH_QUIET_PILL;
    }
    return CGM_LAUNCH_REFRESH_NONE;
  }
  if (status == DEXCOM_STATUS_NET_ERR) {
    if (!has_valid_reading || reading_ts <= 0 || age64 < -60 || age64 >= CGM_FRESH_HOLD_SEC) {
      return CGM_LAUNCH_REFRESH_OVERLAY;
    }
    return CGM_LAUNCH_REFRESH_NONE;
  }
  return CGM_LAUNCH_REFRESH_NONE;
}
