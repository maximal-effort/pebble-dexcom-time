#pragma once

#include <stdbool.h>
#include <stdint.h>

#define THEME_MODE_LIGHT         0
#define THEME_MODE_DARK          1
#define THEME_MODE_AUTO          2

#define THEME_DEFAULT_DARK_START 20
#define THEME_DEFAULT_DARK_END   7

#define CLINICAL_STRIPE_NONE         (-1)
#define CLINICAL_STRIPE_GREEN        0
#define CLINICAL_STRIPE_LIGHT_BLUE   1
#define CLINICAL_STRIPE_INTENSE_BLUE 2
#define CLINICAL_STRIPE_ORANGE       3
#define CLINICAL_STRIPE_RED          4

bool theme_resolve_is_dark(int mode, int dark_start_hr, int dark_end_hr, int local_hour);
int cgm_clinical_state_unit(int bg_val, int trend, int32_t target_min, int32_t target_max, uint8_t unit);
int cgm_clinical_state(int bg_val, int trend, int32_t target_min, int32_t target_max);
