#pragma once
#include <stdbool.h>
#include <stddef.h>
#ifdef PBL_SDK_3
#include <pebble.h>
#else
#include <time.h>
#endif

void format_time_12h_24h(const struct tm *tick_time, bool is_24h, char *out, size_t out_size);
void format_date_strings(const struct tm *tick_time, char *day_out, size_t day_size,
                         char *month_day_out, size_t month_day_size);
