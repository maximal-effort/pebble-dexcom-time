#include "fb_band_cache.h"
#include <stdlib.h>
#include <string.h>

void fb_band_cache_init(FbBandCache *c, int16_t y0, int16_t height) {
  if (!c) {
    return;
  }
  memset(c, 0, sizeof(*c));
  c->y0 = y0;
  c->height = height;
}

void fb_band_cache_invalidate(FbBandCache *c) {
  if (!c) {
    return;
  }
  c->valid = false;
}

void fb_band_cache_set_bypass(FbBandCache *c, bool bypass) {
  if (!c || c->bypass == bypass) {
    return;
  }
  if (c->bypass && !bypass) {
    c->valid = false;
  }
  c->bypass = bypass;
}

void fb_band_cache_deinit(FbBandCache *c) {
  if (!c) {
    return;
  }
  free(c->pixels);
  free(c->row_offsets);
  free(c->row_min_x);
  free(c->row_max_x);
  memset(c, 0, sizeof(*c));
}

bool fb_band_cache_blit(FbBandCache *c, GContext *ctx, GColor bg, bool is_dark) {
  if (!c || c->bypass || !c->valid || !c->pixels || !c->row_offsets || !c->row_min_x || !c->row_max_x) {
    return false;
  }
  if (c->cached_bg_argb != bg.argb || c->cached_is_dark != is_dark) {
    return false;
  }

  GBitmap *fb = graphics_capture_frame_buffer(ctx);
  if (!fb) {
    return false;
  }
  GRect fb_bounds = gbitmap_get_bounds(fb);
  bool ok = true;

  for (int i = 0; i < c->height; i++) {
    int y = c->y0 + i;
    if (y < 0 || y >= fb_bounds.size.h) {
      if (c->row_min_x[i] <= c->row_max_x[i]) {
        ok = false;
        break;
      }
      continue;
    }
    GBitmapDataRowInfo rinfo = gbitmap_get_data_row_info(fb, y);
    if (rinfo.min_x != c->row_min_x[i] || rinfo.max_x != c->row_max_x[i]) {
      ok = false;
      break;
    }
    if (rinfo.min_x <= rinfo.max_x) {
      size_t span = (size_t)(rinfo.max_x - rinfo.min_x + 1);
      memcpy(rinfo.data + rinfo.min_x, c->pixels + c->row_offsets[i], span);
    }
  }

  graphics_release_frame_buffer(ctx, fb);
  if (!ok) {
    c->valid = false;
  }
  return ok;
}

void fb_band_cache_capture(FbBandCache *c, GContext *ctx, GColor bg, bool is_dark) {
  if (!c || c->bypass || c->height <= 0) {
    return;
  }

  GBitmap *fb = graphics_capture_frame_buffer(ctx);
  if (!fb) {
    return;
  }
  GRect fb_bounds = gbitmap_get_bounds(fb);

  if (!c->pixels || !c->row_offsets || !c->row_min_x || !c->row_max_x) {
    free(c->pixels);
    free(c->row_offsets);
    free(c->row_min_x);
    free(c->row_max_x);
    c->pixels = NULL;
    c->row_offsets = NULL;
    c->row_min_x = NULL;
    c->row_max_x = NULL;

    size_t off_sz = (size_t)c->height * sizeof(uint16_t);
    size_t bound_sz = (size_t)c->height * sizeof(int16_t);
    c->row_offsets = malloc(off_sz);
    c->row_min_x = malloc(bound_sz);
    c->row_max_x = malloc(bound_sz);
    if (!c->row_offsets || !c->row_min_x || !c->row_max_x) {
      free(c->row_offsets);
      free(c->row_min_x);
      free(c->row_max_x);
      c->row_offsets = NULL;
      c->row_min_x = NULL;
      c->row_max_x = NULL;
      graphics_release_frame_buffer(ctx, fb);
      return;
    }

    size_t total = 0;
    for (int i = 0; i < c->height; i++) {
      int y = c->y0 + i;
      c->row_offsets[i] = (uint16_t)total;
      if (y < 0 || y >= fb_bounds.size.h) {
        c->row_min_x[i] = 1;
        c->row_max_x[i] = 0;
        continue;
      }
      GBitmapDataRowInfo rinfo = gbitmap_get_data_row_info(fb, y);
      c->row_min_x[i] = rinfo.min_x;
      c->row_max_x[i] = rinfo.max_x;
      if (rinfo.min_x <= rinfo.max_x) {
        total += (size_t)(rinfo.max_x - rinfo.min_x + 1);
      }
    }

    if (total == 0 || total > UINT16_MAX) {
      free(c->row_offsets);
      free(c->row_min_x);
      free(c->row_max_x);
      c->row_offsets = NULL;
      c->row_min_x = NULL;
      c->row_max_x = NULL;
      graphics_release_frame_buffer(ctx, fb);
      return;
    }

    c->pixels = malloc(total);
    if (!c->pixels) {
      free(c->row_offsets);
      free(c->row_min_x);
      free(c->row_max_x);
      c->row_offsets = NULL;
      c->row_min_x = NULL;
      c->row_max_x = NULL;
      graphics_release_frame_buffer(ctx, fb);
      return;
    }
  }

  for (int i = 0; i < c->height; i++) {
    int y = c->y0 + i;
    if (y < 0 || y >= fb_bounds.size.h) {
      continue;
    }
    GBitmapDataRowInfo rinfo = gbitmap_get_data_row_info(fb, y);
    if (rinfo.min_x != c->row_min_x[i] || rinfo.max_x != c->row_max_x[i]) {
      c->valid = false;
      graphics_release_frame_buffer(ctx, fb);
      return;
    }
    if (rinfo.min_x <= rinfo.max_x) {
      size_t span = (size_t)(rinfo.max_x - rinfo.min_x + 1);
      memcpy(c->pixels + c->row_offsets[i], rinfo.data + rinfo.min_x, span);
    }
  }

  c->cached_bg_argb = bg.argb;
  c->cached_is_dark = is_dark;
  c->valid = true;
  graphics_release_frame_buffer(ctx, fb);
}
