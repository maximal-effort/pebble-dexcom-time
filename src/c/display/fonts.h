#pragma once
#include "aa_font.h"

void app_fonts_init(void);
void app_fonts_deinit(void);

AaFont *app_font_hero_large(void);
#if !defined(PBL_PLATFORM_EMERY)
AaFont *app_font_rubik_62(void);
#endif
AaFont *app_font_rubik_44(void);
AaFont *app_font_rubik_52(void);
AaFont *app_font_rubik_52_outline(void);
AaFont *app_font_rubik_22(void);
AaFont *app_font_rubik_18(void);
AaFont *app_font_rubik_16(void);
AaFont *app_font_rubik_16_med(void);
