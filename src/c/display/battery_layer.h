#pragma once
#include <pebble.h>
#include <stdbool.h>

void battery_layer_init(Layer *window_layer);
void battery_layer_deinit(void);
void battery_layer_update(BatteryChargeState charge_state);
void battery_layer_set_hidden(bool hidden);
void battery_layer_mark_dirty(void);
bool battery_layer_is_charging(void);
