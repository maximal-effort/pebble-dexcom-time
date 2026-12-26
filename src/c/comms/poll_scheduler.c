#include "poll_scheduler.h"

static void clamp_backward_clock(PollScheduler *s, int32_t now) {
  if (now < s->last_dexcom_req) {
    s->last_dexcom_req = now;
  }
  if (now < s->last_dexcom_reading_ts) {
    s->last_dexcom_reading_ts = now;
  }
  if (now < s->last_weather_fetch) {
    s->last_weather_fetch = now;
  }
  if (now < s->last_weather_req) {
    s->last_weather_req = now;
  }
}

static int32_t double_capped(int32_t val, int32_t max_val) {
  if (val >= max_val) {
    return max_val;
  }
  int32_t next = val * 2;
  return (next > max_val) ? max_val : next;
}

// Overflow-safe due check: treats invalid timestamps and >60s future timestamps (backward RTC jump)
// as immediately due so Dexcom polling can never stall after clock adjustments.
static bool is_dexcom_ts_due(int32_t now, int32_t dexcom_ts) {
  if (dexcom_ts <= 0) {
    return true;
  }
  if (dexcom_ts > now) {
    return ((int64_t)dexcom_ts - (int64_t)now) > 60;
  }
  return ((int64_t)now - (int64_t)dexcom_ts) >= POLL_DEXCOM_SLACK_SEC;
}

static int32_t effective_weather_interval(int local_hour, bool is_charging) {
  bool low_power = is_charging || (local_hour >= 0 && local_hour < 6);
  return low_power ? POLL_WEATHER_LOW_POWER_INTERVAL_SEC : POLL_WEATHER_INTERVAL_SEC;
}

void poll_scheduler_init(PollScheduler *s, int32_t now, int32_t cached_dexcom_ts, int32_t cached_weather_fetch) {
  if (!s) {
    return;
  }
  s->last_dexcom_req = now;
  s->last_dexcom_reading_ts = (cached_dexcom_ts > 0 && cached_dexcom_ts <= now) ? cached_dexcom_ts : 0;
  s->dexcom_backoff_s = POLL_DEXCOM_MIN_BACKOFF_SEC;
  s->dexcom_awaiting_reply = false;
  s->dexcom_send_fail_streak = 0;

  s->last_weather_fetch = (cached_weather_fetch > 0 && cached_weather_fetch <= now) ? cached_weather_fetch : 0;
  s->last_weather_req = now;
  s->weather_backoff_s = POLL_WEATHER_MIN_BACKOFF_SEC;
  s->weather_awaiting_reply = false;
  s->weather_send_fail_streak = 0;

  s->bt_disconnected_at = 0;
}

void poll_scheduler_on_dexcom_result(PollScheduler *s, int32_t now, int status, int32_t reading_ts) {
  if (!s) {
    return;
  }
  clamp_backward_clock(s, now);
  bool was_awaiting = s->dexcom_awaiting_reply;
  s->dexcom_awaiting_reply = false;
  s->dexcom_send_fail_streak = 0;
  // Preserve original request-sent timestamp when reply arrives within 30s so +2s BLE RTT
  // does not push every retry backoff onto the next :00 minute tick.
  if (!(was_awaiting && s->last_dexcom_req > 0 && (now - s->last_dexcom_req) >= 0 && (now - s->last_dexcom_req) <= 30)) {
    s->last_dexcom_req = now;
  }

  if (status == POLL_DEXCOM_OK) {
    int64_t age64 = (int64_t)now - (int64_t)reading_ts;
    bool is_fresh = (reading_ts > s->last_dexcom_reading_ts) &&
                    (age64 >= -60) &&
                    (age64 < POLL_DEXCOM_SLACK_SEC);
    if (is_fresh) {
      s->dexcom_backoff_s = POLL_DEXCOM_MIN_BACKOFF_SEC;
    } else {
      s->dexcom_backoff_s = double_capped(s->dexcom_backoff_s, POLL_DEXCOM_MAX_BACKOFF_SEC);
    }
    if (reading_ts > 0) {
      s->last_dexcom_reading_ts = reading_ts;
    }
  } else if (status == POLL_DEXCOM_NET_ERR || status == POLL_DEXCOM_NONE) {
    s->dexcom_backoff_s = double_capped(s->dexcom_backoff_s, POLL_DEXCOM_MAX_BACKOFF_SEC);
  } else {
    s->dexcom_backoff_s = POLL_DEXCOM_MIN_BACKOFF_SEC;
  }
}

void poll_scheduler_on_weather_result(PollScheduler *s, int32_t now, int status) {
  if (!s) {
    return;
  }
  clamp_backward_clock(s, now);
  bool was_awaiting = s->weather_awaiting_reply;
  s->weather_awaiting_reply = false;
  s->weather_send_fail_streak = 0;
  if (!(was_awaiting && s->last_weather_req > 0 && (now - s->last_weather_req) >= 0 && (now - s->last_weather_req) <= 30)) {
    s->last_weather_req = now;
  }

  if (status == POLL_WEATHER_OK) {
    s->last_weather_fetch = now;
    s->weather_backoff_s = POLL_WEATHER_MIN_BACKOFF_SEC;
  } else if (status == POLL_WEATHER_NET_ERR) {
    s->weather_backoff_s = double_capped(s->weather_backoff_s, POLL_WEATHER_MAX_BACKOFF_SEC);
  } else if (status == POLL_WEATHER_DISABLED) {
    s->weather_backoff_s = POLL_WEATHER_MIN_BACKOFF_SEC;
  }
}

void poll_scheduler_on_send_failed(PollScheduler *s, int mask) {
  if (!s) {
    return;
  }
  if ((mask & POLL_FLAG_DEXCOM) != 0) {
    s->dexcom_awaiting_reply = false;
    if (s->dexcom_send_fail_streak < 255) {
      s->dexcom_send_fail_streak += 1;
    }
    if (s->dexcom_send_fail_streak >= 2) {
      s->dexcom_backoff_s = double_capped(s->dexcom_backoff_s, POLL_DEXCOM_MAX_BACKOFF_SEC);
    }
  }
  if ((mask & POLL_FLAG_WEATHER) != 0) {
    s->weather_awaiting_reply = false;
    if (s->weather_send_fail_streak < 255) {
      s->weather_send_fail_streak += 1;
    }
    if (s->weather_send_fail_streak >= 2) {
      s->weather_backoff_s = double_capped(s->weather_backoff_s, POLL_WEATHER_MAX_BACKOFF_SEC);
    }
  }
}

void poll_scheduler_on_bt_disconnect(PollScheduler *s, int32_t now) {
  if (!s) {
    return;
  }
  clamp_backward_clock(s, now);
  if (s->bt_disconnected_at == 0) {
    s->bt_disconnected_at = now;
  }
  s->dexcom_awaiting_reply = false;
  s->weather_awaiting_reply = false;
}

int poll_scheduler_on_bt_reconnect(PollScheduler *s, int32_t now, int dexcom_status, int32_t dexcom_ts,
                                   int weather_status, int local_hour, bool is_charging) {
  if (!s) {
    return 0;
  }
  clamp_backward_clock(s, now);
  bool reset_backoff = (s->bt_disconnected_at == 0) ||
                       ((now - s->bt_disconnected_at) >= POLL_BT_FLAP_RESET_SEC);
  s->bt_disconnected_at = 0;
  int mask = 0;

  if (dexcom_status != POLL_DEXCOM_SETUP &&
      dexcom_status != POLL_DEXCOM_AUTH_ERR &&
      dexcom_status != POLL_DEXCOM_NO_PLUGIN) {
    // Only reset backoff after a sustained disconnect; rapid BT edge-of-range flaps preserve outage backoff.
    if (reset_backoff) {
      s->dexcom_backoff_s = POLL_DEXCOM_MIN_BACKOFF_SEC;
      s->dexcom_send_fail_streak = 0;
    }
    bool cooldown_ok = (s->last_dexcom_req == 0) || ((now - s->last_dexcom_req) >= POLL_DEXCOM_MIN_BACKOFF_SEC);
    bool needs_dexcom = is_dexcom_ts_due(now, dexcom_ts) ||
                        (dexcom_status == POLL_DEXCOM_NET_ERR) ||
                        (dexcom_status == POLL_DEXCOM_NONE) ||
                        (dexcom_status == POLL_DEXCOM_SYNC);
    if (cooldown_ok && needs_dexcom) {
      mask |= POLL_FLAG_DEXCOM;
      s->last_dexcom_req = now;
      s->dexcom_awaiting_reply = true;
    }
  } else if (reset_backoff) {
    // After a sustained disconnect (>=300s), allow one check in case SETUP/AUTH was resolved offline.
    bool cooldown_ok = (s->last_dexcom_req == 0) || ((now - s->last_dexcom_req) >= POLL_DEXCOM_MIN_BACKOFF_SEC);
    if (cooldown_ok) {
      mask |= POLL_FLAG_DEXCOM;
      s->last_dexcom_req = now;
      s->dexcom_awaiting_reply = true;
    }
  }

  if (weather_status != POLL_WEATHER_DISABLED) {
    if (reset_backoff) {
      s->weather_backoff_s = POLL_WEATHER_MIN_BACKOFF_SEC;
      s->weather_send_fail_streak = 0;
    }
    int32_t weather_interval = effective_weather_interval(local_hour, is_charging);
    bool w_cooldown_ok = (s->last_weather_req == 0) || ((now - s->last_weather_req) >= POLL_WEATHER_MIN_BACKOFF_SEC);
    bool needs_weather = (s->last_weather_fetch <= 0) ||
                         ((now - s->last_weather_fetch) >= weather_interval) ||
                         (weather_status == POLL_WEATHER_NET_ERR) ||
                         (weather_status == POLL_WEATHER_SYNC);
    if (w_cooldown_ok && needs_weather) {
      mask |= POLL_FLAG_WEATHER;
      s->last_weather_req = now;
      s->weather_awaiting_reply = true;
    }
  }

  return mask;
}

int poll_scheduler_tick(PollScheduler *s, int32_t now, bool bt_connected,
                        int dexcom_status, int32_t dexcom_ts, int weather_status,
                        int local_hour, bool is_charging) {
  if (!s) {
    return 0;
  }
  clamp_backward_clock(s, now);

  if (!bt_connected) {
    return 0;
  }

  int mask = 0;

  // 1. Dexcom 24/7 polling (5m30s slack; paused on SETUP, AUTH_ERR & NO_PLUGIN; 60..900s backoff otherwise)
  if (dexcom_status != POLL_DEXCOM_SETUP &&
      dexcom_status != POLL_DEXCOM_AUTH_ERR &&
      dexcom_status != POLL_DEXCOM_NO_PLUGIN) {
    if ((now - s->last_dexcom_req) >= s->dexcom_backoff_s) {
      bool d_due = s->dexcom_awaiting_reply ||
                   (dexcom_status == POLL_DEXCOM_NET_ERR) ||
                   (dexcom_status == POLL_DEXCOM_NONE) ||
                   (dexcom_status == POLL_DEXCOM_SYNC) ||
                   is_dexcom_ts_due(now, dexcom_ts);
      if (d_due) {
        mask |= POLL_FLAG_DEXCOM;
        if (s->dexcom_awaiting_reply) {
          s->dexcom_backoff_s = double_capped(s->dexcom_backoff_s, POLL_DEXCOM_MAX_BACKOFF_SEC);
        }
        s->last_dexcom_req = now;
        s->dexcom_awaiting_reply = true;
      }
    }
  }

  // 2. Weather polling with overnight (00:00..05:59) / charging 2h throttling,
  //    disabled pause (PERMISSION_DENIED / PLUGIN_UNAVAILABLE), and Dexcom radio coalescing.
  if (weather_status != POLL_WEATHER_DISABLED) {
    int32_t weather_interval = effective_weather_interval(local_hour, is_charging);
    int32_t w_req_elapsed = now - s->last_weather_req;
    bool w_routine = (weather_status == POLL_WEATHER_OK) &&
                     !s->weather_awaiting_reply &&
                     (s->last_weather_fetch > 0);
    // Cap NET_ERR retries to the active weather interval (2h overnight/charging)
    int32_t effective_w_backoff = s->weather_backoff_s;
    if (!w_routine && weather_status == POLL_WEATHER_NET_ERR &&
        effective_w_backoff >= POLL_WEATHER_MAX_BACKOFF_SEC &&
        weather_interval > effective_w_backoff) {
      effective_w_backoff = weather_interval;
    }
    // During offline NET_ERR retries, allow Weather within 60s (or 330s when maxed) of backoff to ride Dexcom's wake
    int32_t retry_lead = (effective_w_backoff >= POLL_WEATHER_MAX_BACKOFF_SEC) ? 330 : POLL_DEXCOM_MIN_BACKOFF_SEC;
    bool w_retry_piggyback = !w_routine &&
                             ((mask & POLL_FLAG_DEXCOM) != 0) &&
                             (w_req_elapsed >= (effective_w_backoff - retry_lead)) &&
                             (w_req_elapsed >= POLL_WEATHER_MIN_BACKOFF_SEC);

    if (w_req_elapsed >= effective_w_backoff || w_retry_piggyback) {
      bool w_due = false;
      if (!w_routine) {
        w_due = true;
      } else {
        int32_t w_age = now - s->last_weather_fetch;
        if ((mask & POLL_FLAG_DEXCOM) != 0) {
          // Radio is already waking for Dexcom: piggyback Weather if within half a Dexcom cycle
          // so daytime stays on an exact 30m cadence (instead of shortening to 25m).
          w_due = (w_age >= (weather_interval - POLL_WEATHER_PIGGYBACK_LEAD_SEC));
        } else if (dexcom_status == POLL_DEXCOM_OK && dexcom_ts > 0) {
          // Defer routine Weather up to +360s to ride the upcoming Dexcom radio window
          w_due = (w_age >= (weather_interval + POLL_DEXCOM_SLACK_SEC));
        } else {
          w_due = (w_age >= weather_interval);
        }
      }

      if (w_due) {
        mask |= POLL_FLAG_WEATHER;
        if (s->weather_awaiting_reply) {
          s->weather_backoff_s = double_capped(s->weather_backoff_s, POLL_WEATHER_MAX_BACKOFF_SEC);
        }
        s->last_weather_req = now;
        s->weather_awaiting_reply = true;
      }
    }
  }

  return mask;
}

int32_t poll_scheduler_next_dexcom_delay_sec(const PollScheduler *s, int32_t now, bool bt_connected,
                                             int dexcom_status, int32_t dexcom_ts) {
  if (!s || !bt_connected || dexcom_status != POLL_DEXCOM_OK || dexcom_ts <= 0) {
    return 0;
  }
  if (s->dexcom_awaiting_reply || s->dexcom_backoff_s != POLL_DEXCOM_MIN_BACKOFF_SEC) {
    return 0;
  }
  int64_t target = (int64_t)dexcom_ts + (int64_t)POLL_DEXCOM_SAFETY_NET_SEC;
  int64_t backoff_floor = (int64_t)s->last_dexcom_req + (int64_t)s->dexcom_backoff_s;
  if (backoff_floor > target) {
    target = backoff_floor;
  }
  int64_t delay = target - (int64_t)now;
  if (delay <= 0 || delay > 600) {
    return 0;
  }
  return (int32_t)delay;
}
