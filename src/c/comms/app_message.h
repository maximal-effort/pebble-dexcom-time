#pragma once
#include <pebble.h>
#include <stdbool.h>

#define REQUEST_FLAG_DEXCOM  (1 << 0)
#define REQUEST_FLAG_WEATHER (1 << 1)

typedef void (*CommsResultCallback)(bool has_dexcom, int dexcom_status, int dexcom_ts,
                                    bool has_weather, int weather_status);
typedef void (*CommsSendFailedCallback)(int mask);
typedef void (*CommsThemeCallback)(int mode, int dark_start_hr, int dark_end_hr);

void comms_init(void);
void comms_deinit(void);
void comms_set_result_callback(CommsResultCallback cb);
void comms_set_send_failed_callback(CommsSendFailedCallback cb);
void comms_set_theme_callback(CommsThemeCallback cb);
bool request_data_from_phone(int mask, int dexcom_last_ts);
