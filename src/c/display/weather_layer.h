#pragma once
#include <pebble.h>
#include <stdbool.h>

typedef enum {
  WEATHER_STATUS_OK = 0,
  WEATHER_STATUS_SYNC = 1,
  WEATHER_STATUS_NET_ERR = 2,
  WEATHER_STATUS_DISABLED = 3
} WeatherStatus;

void weather_layer_init(Layer *window_layer);
void weather_layer_deinit(void);
void weather_layer_update(int temp, int icon_code, int is_day, int max_temp, int min_temp);
void weather_layer_set_status(int status);
void weather_layer_set_bt_connected(bool connected);
void weather_layer_check_ttl(time_t now);
void weather_layer_set_hidden(bool hidden);
void weather_layer_mark_dirty(void);
int weather_layer_get_last_fetch_time(void);
int weather_layer_get_status(void);
