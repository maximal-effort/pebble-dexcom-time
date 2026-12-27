#pragma once

#include <pebble.h>
#include <stdbool.h>
#include <stdint.h>

typedef struct {
  int16_t y0;
  int16_t height;
  uint8_t *pixels;
  uint16_t *row_offsets;
  int16_t *row_min_x;
  int16_t *row_max_x;
  uint8_t cached_bg_argb;
  bool cached_is_dark;
  bool valid;
  bool bypass;
} FbBandCache;

void fb_band_cache_init(FbBandCache *c, int16_t y0, int16_t height);
void fb_band_cache_invalidate(FbBandCache *c);
void fb_band_cache_set_bypass(FbBandCache *c, bool bypass);
void fb_band_cache_deinit(FbBandCache *c);

bool fb_band_cache_blit(FbBandCache *c, GContext *ctx, GColor bg, bool is_dark);
void fb_band_cache_capture(FbBandCache *c, GContext *ctx, GColor bg, bool is_dark);
