#pragma once

#include <pebble.h>

typedef struct AaFont AaFont;

AaFont *aa_font_load(uint32_t resource_id);
void aa_font_unload(AaFont *font);

int aa_font_get_ascent(const AaFont *font);
int aa_font_get_line_height(const AaFont *font);
int aa_font_measure_width(const AaFont *font, const char *utf8);

// Draw 4-level anti-aliased text in layer-local coordinates, clipped strictly to the layer frame.
void aa_font_draw_text(GContext *ctx, const Layer *layer, const AaFont *font, const char *utf8,
                       GRect box, GTextAlignment align, GColor fg);

// Fast path for uniform solid backgrounds: precomputes a 4-entry color LUT (no FB read / division).
void aa_font_draw_text_solid(GContext *ctx, const Layer *layer, const AaFont *font, const char *utf8,
                             GRect box, GTextAlignment align, GColor fg, GColor solid_bg);

// Draw using an already-captured framebuffer so callers pay only one capture/release per layer.
void aa_font_draw_text_fb(GBitmap *fb, GRect fb_bounds, const Layer *layer, const AaFont *font,
                          const char *utf8, GRect box, GTextAlignment align, GColor fg);
void aa_font_draw_text_fb_solid(GBitmap *fb, GRect fb_bounds, const Layer *layer, const AaFont *font,
                                const char *utf8, GRect box, GTextAlignment align, GColor fg,
                                GColor solid_bg);

// Draw a 1px halo clearance in halo_bg behind opaque glyph strokes, then render crisp 4-level AA fg.
void aa_font_draw_text_halo(GContext *ctx, const Layer *layer, const AaFont *font, const char *utf8,
                            GRect box, GTextAlignment align, GColor fg, GColor halo_bg);
void aa_font_draw_text_halo_fb(GBitmap *fb, GRect fb_bounds, const Layer *layer, const AaFont *font,
                               const char *utf8, GRect box, GTextAlignment align, GColor fg,
                               GColor halo_bg);
