#include "theme_logic.h"

static int clamp_hour(int hr) {
  if (hr < 0) return 0;
  if (hr > 23) return 23;
  return hr;
}

bool theme_resolve_is_dark(int mode, int dark_start_hr, int dark_end_hr, int local_hour) {
  if (mode == THEME_MODE_DARK) {
    return true;
  }
  if (mode != THEME_MODE_AUTO) {
    return false;
  }
  int start = clamp_hour(dark_start_hr);
  int end = clamp_hour(dark_end_hr);
  int h = clamp_hour(local_hour);
  if (start == end) {
    return false;
  }
  if (start < end) {
    return (h >= start && h < end);
  }
  return (h >= start || h < end);
}

int cgm_clinical_state(int bg_val, int trend, int32_t target_min, int32_t target_max) {
  if (bg_val < 1 || trend < 1 || trend > 7) {
    return CLINICAL_STRIPE_NONE;
  }
  if (bg_val > target_max) {
    return (trend <= 4) ? CLINICAL_STRIPE_INTENSE_BLUE : CLINICAL_STRIPE_GREEN;
  }
  if (bg_val < target_min) {
    return (trend >= 4) ? CLINICAL_STRIPE_RED : CLINICAL_STRIPE_GREEN;
  }
  switch (trend) {
    case 1: return CLINICAL_STRIPE_INTENSE_BLUE; // DoubleUp
    case 2: return CLINICAL_STRIPE_LIGHT_BLUE;   // SingleUp
    case 3:                                      // FortyFiveUp
    case 4:                                      // Flat
    case 5: return CLINICAL_STRIPE_GREEN;        // FortyFiveDown
    case 6: return CLINICAL_STRIPE_ORANGE;       // SingleDown
    case 7: return CLINICAL_STRIPE_RED;          // DoubleDown
    default: return CLINICAL_STRIPE_NONE;
  }
}
