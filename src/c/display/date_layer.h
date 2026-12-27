#pragma once
#include <pebble.h>
#include <stdbool.h>

void date_layer_init(Layer *window_layer);
void date_layer_deinit(void);
void date_layer_update(const struct tm *tick_time);
void date_layer_set_hidden(bool hidden);
void date_layer_mark_dirty(void);
