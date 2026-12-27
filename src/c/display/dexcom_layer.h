#pragma once

#include <pebble.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum {
  DEXCOM_STATUS_OK = 0,
  DEXCOM_STATUS_SYNC = 1,
  DEXCOM_STATUS_SETUP = 2,
  DEXCOM_STATUS_AUTH_ERR = 3,
  DEXCOM_STATUS_NET_ERR = 4,
  DEXCOM_STATUS_NONE = 5,
  DEXCOM_STATUS_NO_PLUGIN = 6
} DexcomStatus;

void dexcom_layer_init(Layer *window_layer);
void dexcom_layer_deinit(void);
bool dexcom_layer_update_data(int value, int trend, int timestamp, const uint16_t *history, size_t len);
bool dexcom_layer_update_data_ex(int value, int trend, int timestamp, const uint16_t *history, size_t len, bool is_delta_history);
void dexcom_layer_set_thresholds(int32_t plot_min, int32_t target_min, int32_t target_max, int32_t plot_max);
void dexcom_layer_set_window_min(int window_min);
void dexcom_layer_set_dynamic_max(bool enabled);
void dexcom_layer_set_glucose_unit(uint8_t unit);
void dexcom_layer_apply_config(bool has_thresh, int32_t plot_min, int32_t target_min, int32_t target_max, int32_t plot_max,
                               bool has_win, int window_min, bool has_dyn, bool dynamic_max,
                               bool has_unit, uint8_t glucose_unit);
void dexcom_layer_set_status(int status);
void dexcom_layer_set_bt_connected(bool connected);
void dexcom_layer_update_age(int now);
void dexcom_layer_set_compact_layout(GRect frame, int plot_x0_c, int plot_w_c, int plot_x0_o, int plot_w_o,
                                     int plot_y0, int plot_h, bool compact);
void dexcom_layer_mark_dirty(void);
int dexcom_layer_get_last_timestamp(void);
int dexcom_layer_get_delta_timestamp(void);
int dexcom_layer_get_status(void);
int dexcom_layer_get_clinical_state(void);
