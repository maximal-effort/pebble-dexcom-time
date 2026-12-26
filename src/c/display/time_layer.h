#pragma once
#include <pebble.h>

void time_layer_init(Layer *window_layer);
void time_layer_deinit(void);
void time_layer_update(const struct tm *tick_time);
void time_layer_set_stripe_state(int clinical_state);
void time_layer_mark_dirty_all(void);
