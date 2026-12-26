#pragma once
#include <pebble.h>
#include <stdbool.h>
#include "theme.h"

void weather_icon_draw(GContext *ctx, int cx, int cy, int wmo_code, bool is_day, const WatchTheme *t);
