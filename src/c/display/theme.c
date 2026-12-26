#include "theme.h"

#define THEME_CONFIG_MAGIC 0x54484D31u

typedef struct {
  uint32_t magic;
  int32_t mode;
  int32_t dark_start_hr;
  int32_t dark_end_hr;
} ThemePersist;

static ThemePersist s_config = {
  .magic = THEME_CONFIG_MAGIC,
  .mode = THEME_MODE_LIGHT,
  .dark_start_hr = THEME_DEFAULT_DARK_START,
  .dark_end_hr = THEME_DEFAULT_DARK_END,
};

static WatchTheme s_theme;

static void build_theme(bool is_dark) {
  if (!is_dark) {
    s_theme = (WatchTheme) {
      .is_dark       = false,
      .bg            = GColorWhite,
      .ink_primary   = GColorBlack,
      .ink_secondary = GColorDarkGray,
      .stripe_colors = {
        GColorIslamicGreen, GColorVividCerulean, GColorBlue,
        GColorChromeYellow, GColorDarkCandyAppleRed,
      },
      .grid_color    = GColorDarkGray,
      .target_line   = GColorIslamicGreen,
      .wm_color      = GColorDarkGray,
      .alert         = GColorRed,
      .status_warn   = GColorOrange,
      .status_error  = GColorRed,
      .batt_fill     = GColorIslamicGreen,
      .batt_border   = GColorDarkGray,
      .cloud_outline = GColorBlack,
      .cloud_fill    = GColorWhite,
      .sun_fill      = GColorChromeYellow,
      .rain_color    = GColorBlueMoon,
      .curve_ink     = GColorBlack,
    };
    return;
  }
  s_theme = (WatchTheme) {
    .is_dark       = true,
    .bg            = GColorBlack,
    .ink_primary   = GColorWhite,
    .ink_secondary = GColorLightGray,
    .stripe_colors = {
      GColorGreen, GColorElectricBlue, GColorBlueMoon,
      GColorChromeYellow, GColorRed,
    },
    .grid_color    = GColorDarkGray,
    .target_line   = GColorGreen,
    .wm_color      = GColorDarkGray,
    .alert         = GColorRed,
    .status_warn   = GColorChromeYellow,
    .status_error  = GColorRed,
    .batt_fill     = GColorGreen,
    .batt_border   = GColorLightGray,
    .cloud_outline = GColorWhite,
    .cloud_fill    = GColorOxfordBlue,
    .sun_fill      = GColorYellow,
    .rain_color    = GColorVividCerulean,
    .curve_ink     = GColorWhite,
  };
}

void theme_init(int local_hour) {
  ThemePersist saved;
  if (persist_read_data(PERSIST_KEY_THEME_CONFIG, &saved, sizeof(saved)) == (int)sizeof(saved) &&
      saved.magic == THEME_CONFIG_MAGIC &&
      saved.mode >= THEME_MODE_LIGHT && saved.mode <= THEME_MODE_AUTO &&
      saved.dark_start_hr >= 0 && saved.dark_start_hr <= 23 &&
      saved.dark_end_hr >= 0 && saved.dark_end_hr <= 23) {
    s_config = saved;
  } else {
    s_config = (ThemePersist) {
      .magic = THEME_CONFIG_MAGIC,
      .mode = THEME_MODE_LIGHT,
      .dark_start_hr = THEME_DEFAULT_DARK_START,
      .dark_end_hr = THEME_DEFAULT_DARK_END,
    };
  }
  build_theme(theme_resolve_is_dark(s_config.mode, s_config.dark_start_hr, s_config.dark_end_hr, local_hour));
}

bool theme_set_config(int mode, int dark_start_hr, int dark_end_hr, int local_hour) {
  if (mode < THEME_MODE_LIGHT || mode > THEME_MODE_AUTO) {
    mode = THEME_MODE_LIGHT;
  }
  if (dark_start_hr < 0) dark_start_hr = 0;
  if (dark_start_hr > 23) dark_start_hr = 23;
  if (dark_end_hr < 0) dark_end_hr = 0;
  if (dark_end_hr > 23) dark_end_hr = 23;

  bool changed_cfg = (s_config.mode != mode) ||
                     (s_config.dark_start_hr != dark_start_hr) ||
                     (s_config.dark_end_hr != dark_end_hr);
  if (changed_cfg) {
    s_config.magic = THEME_CONFIG_MAGIC;
    s_config.mode = mode;
    s_config.dark_start_hr = dark_start_hr;
    s_config.dark_end_hr = dark_end_hr;
    persist_write_data(PERSIST_KEY_THEME_CONFIG, &s_config, sizeof(s_config));
  }

  bool next_dark = theme_resolve_is_dark(s_config.mode, s_config.dark_start_hr, s_config.dark_end_hr, local_hour);
  if (next_dark != s_theme.is_dark) {
    build_theme(next_dark);
    return true;
  }
  return false;
}

bool theme_update_for_hour(int local_hour) {
  bool next_dark = theme_resolve_is_dark(s_config.mode, s_config.dark_start_hr, s_config.dark_end_hr, local_hour);
  if (next_dark != s_theme.is_dark) {
    build_theme(next_dark);
    return true;
  }
  return false;
}

const WatchTheme *theme_current(void) {
  return &s_theme;
}
