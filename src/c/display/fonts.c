#include "fonts.h"

static AaFont *s_rubik_62 = NULL;
static AaFont *s_rubik_44 = NULL;
static AaFont *s_rubik_52 = NULL;
static AaFont *s_rubik_52_outline = NULL;
static AaFont *s_rubik_22 = NULL;
static AaFont *s_rubik_18 = NULL;
static AaFont *s_rubik_16 = NULL;
static AaFont *s_rubik_16_med = NULL;

void app_fonts_init(void) {
  s_rubik_62         = aa_font_load(RESOURCE_ID_AAF_RUBIK_62);
  s_rubik_44         = NULL; // Lazy-loaded only for LOW/HIGH or wide hero fallback
  s_rubik_52         = aa_font_load(RESOURCE_ID_AAF_RUBIK_52);
  s_rubik_52_outline = aa_font_load(RESOURCE_ID_AAF_RUBIK_52_OUTLINE);
  s_rubik_22         = aa_font_load(RESOURCE_ID_AAF_RUBIK_22);
  s_rubik_18         = aa_font_load(RESOURCE_ID_AAF_RUBIK_18);
  s_rubik_16         = aa_font_load(RESOURCE_ID_AAF_RUBIK_16);
  s_rubik_16_med     = aa_font_load(RESOURCE_ID_AAF_RUBIK_16_MED);
}

void app_fonts_deinit(void) {
  aa_font_unload(s_rubik_62);         s_rubik_62 = NULL;
  aa_font_unload(s_rubik_44);         s_rubik_44 = NULL;
  aa_font_unload(s_rubik_52);         s_rubik_52 = NULL;
  aa_font_unload(s_rubik_52_outline); s_rubik_52_outline = NULL;
  aa_font_unload(s_rubik_22);         s_rubik_22 = NULL;
  aa_font_unload(s_rubik_18);         s_rubik_18 = NULL;
  aa_font_unload(s_rubik_16);         s_rubik_16 = NULL;
  aa_font_unload(s_rubik_16_med);     s_rubik_16_med = NULL;
}

AaFont *app_font_rubik_62(void)         { return s_rubik_62; }
AaFont *app_font_rubik_44(void) {
  if (!s_rubik_44) {
    s_rubik_44 = aa_font_load(RESOURCE_ID_AAF_RUBIK_44);
  }
  return s_rubik_44;
}
AaFont *app_font_rubik_52(void)         { return s_rubik_52; }
AaFont *app_font_rubik_52_outline(void) { return s_rubik_52_outline; }
AaFont *app_font_rubik_22(void)         { return s_rubik_22; }
AaFont *app_font_rubik_18(void)         { return s_rubik_18; }
AaFont *app_font_rubik_16(void)         { return s_rubik_16; }
AaFont *app_font_rubik_16_med(void)     { return s_rubik_16_med; }
