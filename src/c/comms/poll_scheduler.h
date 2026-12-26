#pragma once

#include <stdbool.h>
#include <stdint.h>

#define POLL_FLAG_DEXCOM                     (1 << 0)
#define POLL_FLAG_WEATHER                    (1 << 1)

#define POLL_DEXCOM_SLACK_SEC                360
#define POLL_DEXCOM_SAFETY_NET_SEC           370
#define POLL_DEXCOM_MIN_BACKOFF_SEC          60
#define POLL_DEXCOM_MAX_BACKOFF_SEC          900

#define POLL_WEATHER_INTERVAL_SEC            1800
#define POLL_WEATHER_LOW_POWER_INTERVAL_SEC  7200
#define POLL_WEATHER_PIGGYBACK_LEAD_SEC      150
#define POLL_WEATHER_MIN_BACKOFF_SEC         120
#define POLL_WEATHER_MAX_BACKOFF_SEC         1800

#define POLL_BT_FLAP_RESET_SEC               300

typedef enum {
  POLL_DEXCOM_OK = 0,
  POLL_DEXCOM_SYNC = 1,
  POLL_DEXCOM_SETUP = 2,
  POLL_DEXCOM_AUTH_ERR = 3,
  POLL_DEXCOM_NET_ERR = 4,
  POLL_DEXCOM_NONE = 5,
  POLL_DEXCOM_NO_PLUGIN = 6
} PollDexcomStatus;

typedef enum {
  POLL_WEATHER_OK = 0,
  POLL_WEATHER_SYNC = 1,
  POLL_WEATHER_NET_ERR = 2,
  POLL_WEATHER_DISABLED = 3
} PollWeatherStatus;

typedef struct {
  int32_t last_dexcom_req;
  int32_t last_dexcom_reading_ts;
  int32_t dexcom_backoff_s;
  bool dexcom_awaiting_reply;
  uint8_t dexcom_send_fail_streak;

  int32_t last_weather_fetch;
  int32_t last_weather_req;
  int32_t weather_backoff_s;
  bool weather_awaiting_reply;
  uint8_t weather_send_fail_streak;

  int32_t bt_disconnected_at;
} PollScheduler;

void poll_scheduler_init(PollScheduler *s, int32_t now, int32_t cached_dexcom_ts, int32_t cached_weather_fetch);
void poll_scheduler_on_dexcom_result(PollScheduler *s, int32_t now, int status, int32_t reading_ts);
void poll_scheduler_on_weather_result(PollScheduler *s, int32_t now, int status);
void poll_scheduler_on_send_failed(PollScheduler *s, int mask);
void poll_scheduler_on_bt_disconnect(PollScheduler *s, int32_t now);
int poll_scheduler_on_bt_reconnect(PollScheduler *s, int32_t now, int dexcom_status, int32_t dexcom_ts,
                                   int weather_status, int local_hour, bool is_charging);
int poll_scheduler_tick(PollScheduler *s, int32_t now, bool bt_connected,
                        int dexcom_status, int32_t dexcom_ts, int weather_status,
                        int local_hour, bool is_charging);
int32_t poll_scheduler_next_dexcom_delay_sec(const PollScheduler *s, int32_t now, bool bt_connected,
                                             int dexcom_status, int32_t dexcom_ts);
