#include <pebble.h>
#include "comms/app_message.h"
#include "comms/poll_scheduler.h"
#include "display/fonts.h"
#include "display/time_layer.h"
#include "display/date_layer.h"
#include "display/battery_layer.h"
#include "display/weather_layer.h"
#include "display/dexcom_layer.h"
#include "display/layout.h"
#include "display/theme.h"

static Window *s_main_window;
static bool s_bt_connected = true;
static int s_last_unobstructed_h = -1;
static PollScheduler s_scheduler;
static AppTimer *s_dexcom_poll_timer = NULL;

static void apply_unobstructed_layout(Layer *window_layer) {
  if (!window_layer) {
    return;
  }
  GRect unobstructed = layer_get_unobstructed_bounds(window_layer);
  int h = unobstructed.size.h;
  if (h <= 0 || h == s_last_unobstructed_h) {
    return;
  }
  s_last_unobstructed_h = h;

  if (h < LAYOUT_DISPLAY_H) {
    CompactLayout c = layout_compute_compact(h);
    date_layer_set_hidden(true);
    weather_layer_set_hidden(true);
    battery_layer_set_hidden(true);
    time_layer_set_compact_layout(c.top_fade, c.time_frame, c.bot_fade, true);
    dexcom_layer_set_compact_layout(c.dexcom_frame,
                                    c.plot_x0_centered, c.plot_w_centered,
                                    c.plot_x0_outside, c.plot_w_outside,
                                    c.plot_y0, c.plot_h, true);
  } else {
    date_layer_set_hidden(false);
    weather_layer_set_hidden(false);
    battery_layer_set_hidden(false);
    time_layer_set_compact_layout(LAYOUT_STRIPE_TOP_FRAME, LAYOUT_TIME_FRAME,
                                  LAYOUT_STRIPE_BOT_FRAME, false);
    dexcom_layer_set_compact_layout(LAYOUT_DEXCOM_FRAME,
                                    LAYOUT_PLOT_X0_CENTERED, LAYOUT_PLOT_W_CENTERED,
                                    LAYOUT_PLOT_X0_OUTSIDE, LAYOUT_PLOT_W_OUTSIDE,
                                    LAYOUT_PLOT_Y0, LAYOUT_PLOT_H, false);
  }
}

static void unobstructed_change_cb(AnimationProgress progress, void *context) {
  (void)progress;
  (void)context;
  if (s_main_window) {
    apply_unobstructed_layout(window_get_root_layer(s_main_window));
  }
}

static void unobstructed_did_change_cb(void *context) {
  (void)context;
  if (s_main_window) {
    apply_unobstructed_layout(window_get_root_layer(s_main_window));
  }
}

static void cancel_dexcom_safety_timer(void) {
  if (s_dexcom_poll_timer) {
    app_timer_cancel(s_dexcom_poll_timer);
    s_dexcom_poll_timer = NULL;
  }
}

static void dexcom_poll_timer_cb(void *ctx);

static void schedule_dexcom_safety_timer(void) {
  cancel_dexcom_safety_timer();
  time_t now_t = time(NULL);
  int32_t delay_s = poll_scheduler_next_dexcom_delay_sec(
    &s_scheduler,
    (int32_t)now_t,
    s_bt_connected,
    dexcom_layer_get_status(),
    (int32_t)dexcom_layer_get_last_timestamp()
  );
  if (delay_s > 0) {
    s_dexcom_poll_timer = app_timer_register((uint32_t)delay_s * 1000u, dexcom_poll_timer_cb, NULL);
  }
}

static void dexcom_poll_timer_cb(void *ctx) {
  (void)ctx;
  s_dexcom_poll_timer = NULL;
  time_t now_t = time(NULL);
  struct tm *lt = localtime(&now_t);
  int local_hour = lt ? lt->tm_hour : 12;
  int last_ts = dexcom_layer_get_last_timestamp();
  int mask = poll_scheduler_tick(
    &s_scheduler,
    (int32_t)now_t,
    s_bt_connected,
    dexcom_layer_get_status(),
    (int32_t)last_ts,
    weather_layer_get_status(),
    local_hour,
    battery_layer_is_charging()
  );
  if (mask != 0) {
    if (!request_data_from_phone(mask, dexcom_layer_get_delta_timestamp())) {
      poll_scheduler_on_send_failed(&s_scheduler, mask);
    }
  }
  schedule_dexcom_safety_timer();
}

static void apply_theme_refresh(void) {
  if (s_main_window) {
    window_set_background_color(s_main_window, theme_current()->bg);
  }
  date_layer_mark_dirty();
  weather_layer_mark_dirty();
  time_layer_mark_dirty_all();
  dexcom_layer_mark_dirty();
  battery_layer_mark_dirty();
}

static void on_theme_config(int mode, int dark_start_hr, int dark_end_hr) {
  time_t now_t = time(NULL);
  struct tm *lt = localtime(&now_t);
  int local_hour = lt ? lt->tm_hour : 12;
  if (theme_set_config(mode, dark_start_hr, dark_end_hr, local_hour)) {
    apply_theme_refresh();
  }
}

static void on_comms_result(bool has_dexcom, int dexcom_status, int dexcom_ts,
                            bool has_weather, int weather_status) {
  int32_t now = (int32_t)time(NULL);
  if (has_dexcom) {
    poll_scheduler_on_dexcom_result(&s_scheduler, now, dexcom_status, (int32_t)dexcom_ts);
  }
  if (has_weather) {
    poll_scheduler_on_weather_result(&s_scheduler, now, weather_status);
  }
  if (has_dexcom || has_weather) {
    schedule_dexcom_safety_timer();
  }
}

static void on_comms_send_failed(int mask) {
  poll_scheduler_on_send_failed(&s_scheduler, mask);
  schedule_dexcom_safety_timer();
}

static void battery_handler(BatteryChargeState charge_state) {
  battery_layer_update(charge_state);
}

static void bt_handler(bool connected) {
  s_bt_connected = connected;
  dexcom_layer_set_bt_connected(connected);
  weather_layer_set_bt_connected(connected);

  if (connected) {
    time_t now_t = time(NULL);
    struct tm *lt = localtime(&now_t);
    int local_hour = lt ? lt->tm_hour : 12;
    int last_ts = dexcom_layer_get_last_timestamp();
    int mask = poll_scheduler_on_bt_reconnect(
      &s_scheduler,
      (int32_t)now_t,
      dexcom_layer_get_status(),
      (int32_t)last_ts,
      weather_layer_get_status(),
      local_hour,
      battery_layer_is_charging()
    );
    if (mask != 0) {
      if (!request_data_from_phone(mask, dexcom_layer_get_delta_timestamp())) {
        poll_scheduler_on_send_failed(&s_scheduler, mask);
      }
    }
    schedule_dexcom_safety_timer();
  } else {
    poll_scheduler_on_bt_disconnect(&s_scheduler, (int32_t)time(NULL));
    cancel_dexcom_safety_timer();
  }
}

static void tick_handler(struct tm *tick_time, TimeUnits units_changed) {
  time_t now = time(NULL);
  (void)units_changed;

  if (tick_time && theme_update_for_hour(tick_time->tm_hour)) {
    apply_theme_refresh();
  }

  time_layer_update(tick_time);
  date_layer_update(tick_time);
  dexcom_layer_update_age((int)now);
  weather_layer_check_ttl(now);

  int last_ts = dexcom_layer_get_last_timestamp();
  int mask = poll_scheduler_tick(
    &s_scheduler,
    (int32_t)now,
    s_bt_connected,
    dexcom_layer_get_status(),
    (int32_t)last_ts,
    weather_layer_get_status(),
    tick_time ? tick_time->tm_hour : 12,
    battery_layer_is_charging()
  );
  if (mask != 0) {
    if (!request_data_from_phone(mask, dexcom_layer_get_delta_timestamp())) {
      poll_scheduler_on_send_failed(&s_scheduler, mask);
    }
  }
  schedule_dexcom_safety_timer();
}

static void main_window_load(Window *window) {
  Layer *window_layer = window_get_root_layer(window);
  time_t now = time(NULL);
  struct tm *lt = localtime(&now);
  int local_hour = lt ? lt->tm_hour : 12;

  theme_init(local_hour);
  window_set_background_color(window, theme_current()->bg);

  app_fonts_init();
  date_layer_init(window_layer);
  weather_layer_init(window_layer);
  time_layer_init(window_layer);
  dexcom_layer_init(window_layer);
  battery_layer_init(window_layer);

  s_last_unobstructed_h = -1;
  apply_unobstructed_layout(window_layer);
}

static void main_window_unload(Window *window) {
  (void)window;
  battery_layer_deinit();
  dexcom_layer_deinit();
  time_layer_deinit();
  weather_layer_deinit();
  date_layer_deinit();
  app_fonts_deinit();
}

static void init(void) {
  s_main_window = window_create();
  window_set_window_handlers(s_main_window, (WindowHandlers) {
    .load = main_window_load,
    .unload = main_window_unload
  });
  window_stack_push(s_main_window, false);

  comms_init();
  comms_set_result_callback(on_comms_result);
  comms_set_send_failed_callback(on_comms_send_failed);
  comms_set_theme_callback(on_theme_config);

  time_t now = time(NULL);
  poll_scheduler_init(
    &s_scheduler,
    (int32_t)now,
    (int32_t)dexcom_layer_get_last_timestamp(),
    (int32_t)weather_layer_get_last_fetch_time()
  );

  struct tm *tick_time = localtime(&now);
  time_layer_update(tick_time);
  date_layer_update(tick_time);

  battery_state_service_subscribe(battery_handler);
  battery_layer_update(battery_state_service_peek());

  connection_service_subscribe((ConnectionHandlers) {
    .pebble_app_connection_handler = bt_handler
  });
  s_bt_connected = connection_service_peek_pebble_app_connection();
  dexcom_layer_set_bt_connected(s_bt_connected);
  weather_layer_set_bt_connected(s_bt_connected);

  tick_timer_service_subscribe(MINUTE_UNIT, tick_handler);
  unobstructed_area_service_subscribe((UnobstructedAreaHandlers) {
    .change = unobstructed_change_cb,
    .did_change = unobstructed_did_change_cb
  }, NULL);
  schedule_dexcom_safety_timer();
}

static void deinit(void) {
  cancel_dexcom_safety_timer();
  unobstructed_area_service_unsubscribe();
  connection_service_unsubscribe();
  battery_state_service_unsubscribe();
  tick_timer_service_unsubscribe();
  comms_deinit();
  window_destroy(s_main_window);
}

int main(void) {
  init();
  app_event_loop();
  deinit();
}
