#include <pebble.h>
#include "app_message.h"
#include "poll_scheduler.h"
#include "../display/cgm_plot_math.h"
#include "../display/weather_layer.h"
#include "../display/dexcom_layer.h"

_Static_assert(REQUEST_FLAG_DEXCOM == POLL_FLAG_DEXCOM, "REQUEST_FLAG_DEXCOM mismatch");
_Static_assert(REQUEST_FLAG_WEATHER == POLL_FLAG_WEATHER, "REQUEST_FLAG_WEATHER mismatch");
_Static_assert((int)DEXCOM_STATUS_OK == (int)POLL_DEXCOM_OK &&
               (int)DEXCOM_STATUS_SYNC == (int)POLL_DEXCOM_SYNC &&
               (int)DEXCOM_STATUS_SETUP == (int)POLL_DEXCOM_SETUP &&
               (int)DEXCOM_STATUS_AUTH_ERR == (int)POLL_DEXCOM_AUTH_ERR &&
               (int)DEXCOM_STATUS_NET_ERR == (int)POLL_DEXCOM_NET_ERR &&
               (int)DEXCOM_STATUS_NONE == (int)POLL_DEXCOM_NONE &&
               (int)DEXCOM_STATUS_NO_PLUGIN == (int)POLL_DEXCOM_NO_PLUGIN, "DexcomStatus enum mismatch");
_Static_assert((int)WEATHER_STATUS_OK == (int)POLL_WEATHER_OK &&
               (int)WEATHER_STATUS_SYNC == (int)POLL_WEATHER_SYNC &&
               (int)WEATHER_STATUS_NET_ERR == (int)POLL_WEATHER_NET_ERR &&
               (int)WEATHER_STATUS_DISABLED == (int)POLL_WEATHER_DISABLED, "WeatherStatus enum mismatch");

static CommsResultCallback s_result_callback = NULL;
static CommsSendFailedCallback s_send_failed_callback = NULL;
static CommsThemeCallback s_theme_callback = NULL;
static int s_last_outbox_mask = 0;

static bool tuple_get_int32(const Tuple *t, int32_t *out) {
  if (!t || !out) {
    return false;
  }
  if (t->type == TUPLE_INT) {
    switch (t->length) {
      case 1: *out = (int32_t)t->value->int8; return true;
      case 2: *out = (int32_t)t->value->int16; return true;
      case 4: *out = t->value->int32; return true;
      default: return false;
    }
  } else if (t->type == TUPLE_UINT) {
    switch (t->length) {
      case 1: *out = (int32_t)t->value->uint8; return true;
      case 2: *out = (int32_t)t->value->uint16; return true;
      case 4:
        if (t->value->uint32 > (uint32_t)INT32_MAX) {
          return false;
        }
        *out = (int32_t)t->value->uint32;
        return true;
      default: return false;
    }
  }
  return false;
}

static void inbox_received_callback(DictionaryIterator *iterator, void *context) {
  (void)context;
  bool has_dexcom = false;
  int dexcom_status_res = DEXCOM_STATUS_SYNC;
  int dexcom_ts_res = 0;
  bool has_weather = false;
  int weather_status_res = WEATHER_STATUS_SYNC;

  // 0. Theme config (Light / Dark / Auto Schedule)
  Tuple *theme_mode_t  = dict_find(iterator, MESSAGE_KEY_THEME_MODE);
  Tuple *theme_start_t = dict_find(iterator, MESSAGE_KEY_THEME_DARK_START);
  Tuple *theme_end_t   = dict_find(iterator, MESSAGE_KEY_THEME_DARK_END);
  int32_t t_mode = 0, t_start = 20, t_end = 7;
  if (theme_mode_t && tuple_get_int32(theme_mode_t, &t_mode)) {
    if (theme_start_t) (void)tuple_get_int32(theme_start_t, &t_start);
    if (theme_end_t)   (void)tuple_get_int32(theme_end_t, &t_end);
    if (s_theme_callback) {
      s_theme_callback((int)t_mode, (int)t_start, (int)t_end);
    }
  }

  // 1. Weather fields
  Tuple *weather_status_t   = dict_find(iterator, MESSAGE_KEY_WEATHER_STATUS);
  Tuple *weather_temp_t     = dict_find(iterator, MESSAGE_KEY_WEATHER_TEMP);
  Tuple *weather_icon_t     = dict_find(iterator, MESSAGE_KEY_WEATHER_ICON);
  Tuple *weather_is_day_t   = dict_find(iterator, MESSAGE_KEY_WEATHER_IS_DAY);
  Tuple *weather_max_temp_t = dict_find(iterator, MESSAGE_KEY_WEATHER_MAX_TEMP);
  Tuple *weather_min_temp_t = dict_find(iterator, MESSAGE_KEY_WEATHER_MIN_TEMP);

  bool weather_status_non_ok = false;
  int32_t w_status = WEATHER_STATUS_OK;
  if (weather_status_t && tuple_get_int32(weather_status_t, &w_status)) {
    if (w_status != WEATHER_STATUS_OK) {
      int normalized_w = (w_status >= WEATHER_STATUS_OK && w_status <= WEATHER_STATUS_DISABLED)
        ? (int)w_status : WEATHER_STATUS_NET_ERR;
      weather_status_non_ok = true;
      weather_layer_set_status(normalized_w);
      has_weather = true;
      weather_status_res = normalized_w;
    }
  }

  int32_t temp = 0;
  int32_t icon = 0;
  if (!weather_status_non_ok &&
      tuple_get_int32(weather_temp_t, &temp) &&
      tuple_get_int32(weather_icon_t, &icon)) {
    int32_t is_day = 1;
    int32_t max_temp = -999;
    int32_t min_temp = -999;
    if (weather_is_day_t) {
      (void)tuple_get_int32(weather_is_day_t, &is_day);
    }
    if (weather_max_temp_t) {
      (void)tuple_get_int32(weather_max_temp_t, &max_temp);
    }
    if (weather_min_temp_t) {
      (void)tuple_get_int32(weather_min_temp_t, &min_temp);
    }
    weather_layer_update((int)temp, (int)icon, (int)is_day, (int)max_temp, (int)min_temp);
    has_weather = true;
    weather_status_res = WEATHER_STATUS_OK;
  }

  // 2. CGM thresholds & X-axis window
  Tuple *plot_min_t   = dict_find(iterator, MESSAGE_KEY_CGM_PLOT_MIN);
  Tuple *target_min_t = dict_find(iterator, MESSAGE_KEY_CGM_TARGET_MIN);
  Tuple *target_max_t = dict_find(iterator, MESSAGE_KEY_CGM_TARGET_MAX);
  Tuple *plot_max_t   = dict_find(iterator, MESSAGE_KEY_CGM_PLOT_MAX);
  Tuple *win_min_t    = dict_find(iterator, MESSAGE_KEY_CGM_PLOT_WINDOW_MIN);
  Tuple *dyn_max_t    = dict_find(iterator, MESSAGE_KEY_CGM_PLOT_DYNAMIC_MAX);
  Tuple *dyn_min_t    = dict_find(iterator, MESSAGE_KEY_CGM_PLOT_DYNAMIC_MIN);
  Tuple *unit_t       = dict_find(iterator, MESSAGE_KEY_CGM_GLUCOSE_UNIT);

  int32_t p_min = 0, t_min = 0, t_max = 0, p_max = 0;
  bool has_thresh = tuple_get_int32(plot_min_t, &p_min) &&
                    tuple_get_int32(target_min_t, &t_min) &&
                    tuple_get_int32(target_max_t, &t_max) &&
                    tuple_get_int32(plot_max_t, &p_max);
  int32_t win_min = 0;
  bool has_win = (win_min_t != NULL) && tuple_get_int32(win_min_t, &win_min);
  int32_t dyn_max = 0;
  bool has_dyn = (dyn_max_t != NULL) && tuple_get_int32(dyn_max_t, &dyn_max);
  int32_t dyn_min = 0;
  bool has_dyn_min = (dyn_min_t != NULL) && tuple_get_int32(dyn_min_t, &dyn_min);
  int32_t unit_raw = 0;
  bool has_unit = (unit_t != NULL) && tuple_get_int32(unit_t, &unit_raw);
  if (has_thresh || has_win || has_dyn || has_dyn_min || has_unit) {
    dexcom_layer_apply_config(has_thresh, p_min, t_min, t_max, p_max,
                              has_win, (int)win_min,
                              has_dyn, dyn_max != 0,
                              has_dyn_min, dyn_min != 0,
                              has_unit, cgm_sanitize_glucose_unit((int)unit_raw));
  }

  // 3. Dexcom fields & variable-length full (6..72 bins) or multi-point delta (1..12 bins) history
  Tuple *dexcom_status_t = dict_find(iterator, MESSAGE_KEY_DEXCOM_STATUS);
  Tuple *dexcom_val_t    = dict_find(iterator, MESSAGE_KEY_DEXCOM_VALUE);
  Tuple *dexcom_trend_t  = dict_find(iterator, MESSAGE_KEY_DEXCOM_TREND);
  Tuple *dexcom_ts_t     = dict_find(iterator, MESSAGE_KEY_DEXCOM_TIMESTAMP);
  Tuple *dexcom_hist_t   = dict_find(iterator, MESSAGE_KEY_DEXCOM_HISTORY);

  uint16_t history[CGM_MAX_HISTORY_LEN];
  uint16_t delta_history[CGM_MAX_DELTA_BINS];
  size_t history_len = 0;
  bool is_delta_history = false;
  bool history_corrupt = false;
  if (dexcom_hist_t != NULL) {
    if (dexcom_hist_t->type == TUPLE_BYTE_ARRAY) {
      size_t delta_len = cgm_decode_delta_history_bytes(dexcom_hist_t->value->data, dexcom_hist_t->length, delta_history);
      if (delta_len > 0) {
        history_len = delta_len;
        is_delta_history = true;
      } else {
        history_len = cgm_decode_history_bytes(dexcom_hist_t->value->data, dexcom_hist_t->length, history);
        if (history_len == 0) {
          history_corrupt = true;
        }
      }
    } else {
      history_corrupt = true;
    }
  }

  int32_t d_status = DEXCOM_STATUS_OK;
  bool has_status_tuple = tuple_get_int32(dexcom_status_t, &d_status);
  int32_t d_val = 0, d_trend = 0, d_ts = 0;
  bool has_reading_tuples = tuple_get_int32(dexcom_val_t, &d_val) &&
                            tuple_get_int32(dexcom_trend_t, &d_trend) &&
                            tuple_get_int32(dexcom_ts_t, &d_ts);

  if (has_status_tuple && d_status != DEXCOM_STATUS_OK) {
    int normalized_d = (d_status >= DEXCOM_STATUS_OK && d_status <= DEXCOM_STATUS_NO_PLUGIN)
      ? (int)d_status : DEXCOM_STATUS_NET_ERR;
    dexcom_layer_set_status(normalized_d);
    has_dexcom = true;
    dexcom_status_res = normalized_d;
    dexcom_ts_res = 0;
  } else if (has_reading_tuples && !history_corrupt) {
    const uint16_t *hist_ptr = NULL;
    if (history_len > 0) {
      hist_ptr = is_delta_history ? delta_history : history;
    }
    bool accepted = dexcom_layer_update_data_ex(
      (int)d_val,
      (int)d_trend,
      (int)d_ts,
      hist_ptr,
      history_len,
      is_delta_history
    );
    if (accepted) {
      has_dexcom = true;
      dexcom_status_res = DEXCOM_STATUS_OK;
      dexcom_ts_res = (int)d_ts;
    }
  }

  if (s_result_callback) {
    s_result_callback(has_dexcom, dexcom_status_res, dexcom_ts_res, has_weather, weather_status_res);
  }
}

static void inbox_dropped_callback(AppMessageResult reason, void *context) {
  (void)reason;
  (void)context;
  APP_LOG(APP_LOG_LEVEL_ERROR, "Inbox dropped: %d", (int)reason);
}

static void outbox_failed_callback(DictionaryIterator *iterator, AppMessageResult reason, void *context) {
  (void)iterator;
  (void)reason;
  (void)context;
  APP_LOG(APP_LOG_LEVEL_ERROR, "Outbox failed: %d", (int)reason);
  int mask = s_last_outbox_mask;
  s_last_outbox_mask = 0;
  if (mask != 0 && s_send_failed_callback) {
    s_send_failed_callback(mask);
  }
}

static void outbox_sent_callback(DictionaryIterator *iterator, void *context) {
  (void)iterator;
  (void)context;
  s_last_outbox_mask = 0;
}

void comms_init(void) {
  app_message_register_inbox_received(inbox_received_callback);
  app_message_register_inbox_dropped(inbox_dropped_callback);
  app_message_register_outbox_failed(outbox_failed_callback);
  app_message_register_outbox_sent(outbox_sent_callback);

  // Right-sized for coalesced thresholds + window + theme + weather + dexcom + 144B (6h) history
  const int inbox_size = 448;
  const int outbox_size = 64;
  app_message_open(inbox_size, outbox_size);
}

void comms_deinit(void) {
  s_result_callback = NULL;
  s_send_failed_callback = NULL;
  s_theme_callback = NULL;
  s_last_outbox_mask = 0;
  app_message_deregister_callbacks();
}

void comms_set_result_callback(CommsResultCallback cb) {
  s_result_callback = cb;
}

void comms_set_send_failed_callback(CommsSendFailedCallback cb) {
  s_send_failed_callback = cb;
}

void comms_set_theme_callback(CommsThemeCallback cb) {
  s_theme_callback = cb;
}

bool request_data_from_phone(int mask, int dexcom_last_ts) {
  if (mask == 0) {
    return false;
  }

  DictionaryIterator *iter = NULL;
  AppMessageResult res = app_message_outbox_begin(&iter);
  if (res != APP_MSG_OK || !iter) {
    APP_LOG(APP_LOG_LEVEL_WARNING, "Outbox begin failed: %d", (int)res);
    return false;
  }

  int32_t value = (int32_t)mask;
  if (dict_write_int32(iter, MESSAGE_KEY_REQUEST_DATA, value) != DICT_OK) {
    return false;
  }
  if ((mask & REQUEST_FLAG_DEXCOM) != 0 && dexcom_last_ts > 0) {
    if (dict_write_int32(iter, MESSAGE_KEY_DEXCOM_TIMESTAMP, (int32_t)dexcom_last_ts) != DICT_OK) {
      return false;
    }
  }
  if (dict_write_end(iter) == 0) {
    return false;
  }
  AppMessageResult send_res = app_message_outbox_send();
  if (send_res != APP_MSG_OK) {
    APP_LOG(APP_LOG_LEVEL_WARNING, "Outbox send failed: %d", (int)send_res);
    return false;
  }
  s_last_outbox_mask = mask;
  return true;
}
