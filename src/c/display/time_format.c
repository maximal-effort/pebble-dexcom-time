#include "time_format.h"
#include <stdio.h>

void format_time_12h_24h(const struct tm *tick_time, bool is_24h, char *out, size_t out_size) {
  if (!out || out_size == 0) {
    return;
  }
  out[0] = '\0';
  if (!tick_time) {
    return;
  }

  int min = tick_time->tm_min;
  if (min < 0) min = 0;
  if (min > 59) min = min % 60;

  int hour24 = tick_time->tm_hour;
  if (hour24 < 0) {
    hour24 = ((hour24 % 24) + 24) % 24;
  } else if (hour24 >= 24) {
    hour24 = hour24 % 24;
  }

  if (is_24h) {
    snprintf(out, out_size, "%02d:%02d", hour24, min);
  } else {
    int hour12 = hour24 % 12;
    if (hour12 == 0) {
      hour12 = 12;
    }
    snprintf(out, out_size, "%d:%02d", hour12, min);
  }
}

static const char * const s_weekdays[7] = {
  "SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"
};

static const char * const s_months[12] = {
  "JAN", "FEB", "MAR", "APR", "MAY", "JUN",
  "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"
};

void format_date_strings(const struct tm *tick_time, char *day_out, size_t day_size,
                         char *month_day_out, size_t month_day_size) {
  if (day_out && day_size > 0) {
    day_out[0] = '\0';
  }
  if (month_day_out && month_day_size > 0) {
    month_day_out[0] = '\0';
  }
  if (!tick_time) {
    return;
  }

  if (day_out && day_size > 0) {
    int wday = tick_time->tm_wday;
    if (wday < 0 || wday > 6) {
      wday = 0;
    }
    snprintf(day_out, day_size, "%s", s_weekdays[wday]);
  }

  if (month_day_out && month_day_size > 0) {
    int mon = tick_time->tm_mon;
    if (mon < 0 || mon > 11) {
      mon = 0;
    }
    int mday = tick_time->tm_mday;
    if (mday < 1) mday = 1;
    if (mday > 31) mday = 31;
    snprintf(month_day_out, month_day_size, "%s %d", s_months[mon], mday);
  }
}
