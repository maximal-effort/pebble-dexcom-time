#include "theme_logic.h"
#include "cgm_plot_math.h"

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

int cgm_clinical_state_unit(int bg_val, int trend, int32_t target_min, int32_t target_max, uint8_t unit) {
  if (bg_val < 1 || trend < 1 || trend > 7) {
    return CLINICAL_STRIPE_NONE;
  }
  bool is_high = false;
  bool is_low = false;
  if (unit == CGM_UNIT_MMOL) {
    if (bg_val >= 401) {
      is_high = true;
    } else if (bg_val <= 39) {
      is_low = true;
    } else {
      int32_t v10 = cgm_mgdl_to_mmol10(bg_val);
      is_high = (v10 > cgm_mgdl_to_mmol10(target_max));
      is_low = (v10 < cgm_mgdl_to_mmol10(target_min));
    }
  } else {
    is_high = ((int32_t)bg_val > target_max);
    is_low = ((int32_t)bg_val < target_min);
  }
  if (is_high) {
    return (trend <= 4) ? CLINICAL_STRIPE_INTENSE_BLUE : CLINICAL_STRIPE_GREEN;
  }
  if (is_low) {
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

int cgm_clinical_state(int bg_val, int trend, int32_t target_min, int32_t target_max) {
  return cgm_clinical_state_unit(bg_val, trend, target_min, target_max, CGM_UNIT_MGDL);
}
