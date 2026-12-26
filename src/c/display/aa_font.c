#include "aa_font.h"
#include <stdlib.h>

#define AAF_MAGIC 0x4146u

typedef struct __attribute__((packed)) {
  uint16_t magic;
  uint8_t line_height;
  uint8_t ascent;
  uint16_t glyph_count;
  uint16_t flags;
} AaFontHeader;

typedef struct __attribute__((packed)) {
  uint16_t codepoint;
  int8_t bearing_x;
  int8_t bearing_y;
  uint8_t width;
  uint8_t height;
  uint8_t advance_x;
  uint8_t row_bytes;
  uint32_t data_offset;
} AaGlyphEntry;

struct AaFont {
  uint8_t *raw;
  size_t raw_size;
  uint8_t line_height;
  uint8_t ascent;
  uint16_t glyph_count;
  const AaGlyphEntry *glyphs;
};

static uint16_t decode_utf8_next(const char **p) {
  const uint8_t *s = (const uint8_t *)(*p);
  if (*s == 0) {
    return 0;
  }
  if (s[0] < 0x80) {
    *p += 1;
    return s[0];
  }
  if ((s[0] & 0xE0) == 0xC0 && s[1] != 0) {
    uint16_t cp = (uint16_t)(((s[0] & 0x1F) << 6) | (s[1] & 0x3F));
    *p += 2;
    return cp;
  }
  if ((s[0] & 0xF0) == 0xE0 && s[1] != 0 && s[2] != 0) {
    uint16_t cp = (uint16_t)(((s[0] & 0x0F) << 12) | ((s[1] & 0x3F) << 6) | (s[2] & 0x3F));
    *p += 3;
    return cp;
  }
  *p += 1;
  return '?';
}

static const AaGlyphEntry *find_glyph(const AaFont *font, uint16_t cp) {
  int lo = 0;
  int hi = (int)font->glyph_count - 1;
  while (lo <= hi) {
    int mid = lo + (hi - lo) / 2;
    uint16_t gcp = font->glyphs[mid].codepoint;
    if (gcp == cp) {
      return &font->glyphs[mid];
    } else if (gcp < cp) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return NULL;
}

static inline uint8_t blend_rgb222(uint8_t bg_argb, uint8_t fg_argb, uint8_t alpha) {
  if (alpha == 3) {
    return (uint8_t)(fg_argb | 0xC0u);
  }
  GColor8 bg = { .argb = bg_argb };
  GColor8 fg = { .argb = fg_argb };
  GColor8 out;
  out.a = 3;
  if (alpha == 2) {
    out.r = (uint8_t)((bg.r + fg.r * 2 + 1) / 3);
    out.g = (uint8_t)((bg.g + fg.g * 2 + 1) / 3);
    out.b = (uint8_t)((bg.b + fg.b * 2 + 1) / 3);
  } else {
    out.r = (uint8_t)((bg.r * 2 + fg.r + 1) / 3);
    out.g = (uint8_t)((bg.g * 2 + fg.g + 1) / 3);
    out.b = (uint8_t)((bg.b * 2 + fg.b + 1) / 3);
  }
  return out.argb;
}

AaFont *aa_font_load(uint32_t resource_id) {
  ResHandle h = resource_get_handle(resource_id);
  size_t sz = resource_size(h);
  if (sz < sizeof(AaFontHeader)) {
    return NULL;
  }
  uint8_t *raw = malloc(sz);
  if (!raw) {
    return NULL;
  }
  size_t got = resource_load(h, raw, sz);
  if (got != sz) {
    free(raw);
    return NULL;
  }
  const AaFontHeader *hdr = (const AaFontHeader *)raw;
  if (hdr->magic != AAF_MAGIC) {
    free(raw);
    return NULL;
  }
  size_t table_end = sizeof(AaFontHeader) + (size_t)hdr->glyph_count * sizeof(AaGlyphEntry);
  if (table_end > sz) {
    free(raw);
    return NULL;
  }
  const AaGlyphEntry *glyphs = (const AaGlyphEntry *)(raw + sizeof(AaFontHeader));
  for (uint16_t i = 0; i < hdr->glyph_count; i++) {
    const AaGlyphEntry *g = &glyphs[i];
    if (g->width == 0 || g->height == 0) {
      continue;
    }
    uint32_t min_rb = ((uint32_t)g->width + 3u) >> 2;
    if ((uint32_t)g->row_bytes < min_rb) {
      free(raw);
      return NULL;
    }
    size_t bytes_needed = (size_t)g->height * (size_t)g->row_bytes;
    if ((size_t)g->data_offset > sz || bytes_needed > sz - (size_t)g->data_offset) {
      free(raw);
      return NULL;
    }
  }
  AaFont *font = malloc(sizeof(AaFont));
  if (!font) {
    free(raw);
    return NULL;
  }
  font->raw = raw;
  font->raw_size = sz;
  font->line_height = hdr->line_height;
  font->ascent = hdr->ascent;
  font->glyph_count = hdr->glyph_count;
  font->glyphs = glyphs;
  return font;
}

void aa_font_unload(AaFont *font) {
  if (!font) {
    return;
  }
  free(font->raw);
  free(font);
}

int aa_font_get_ascent(const AaFont *font) {
  return font ? font->ascent : 0;
}

int aa_font_get_line_height(const AaFont *font) {
  return font ? font->line_height : 0;
}

int aa_font_measure_width(const AaFont *font, const char *utf8) {
  if (!font || !utf8) {
    return 0;
  }
  int w = 0;
  const char *p = utf8;
  uint16_t cp;
  while ((cp = decode_utf8_next(&p)) != 0) {
    const AaGlyphEntry *g = find_glyph(font, cp);
    if (g) {
      w += g->advance_x;
    }
  }
  return w;
}

static void draw_string_pass(GBitmap *fb, GRect fb_bounds, GRect clip, const AaFont *font,
                             const char *utf8, int start_x, int baseline_y, GColor fg,
                             bool halo_pass, const uint8_t solid_lut[4]) {
  const int clip_x0 = clip.origin.x;
  const int clip_x1 = clip.origin.x + clip.size.w - 1;
  const int clip_y0 = (clip.origin.y > 0) ? clip.origin.y : 0;
  const int clip_y1 = (clip.origin.y + clip.size.h - 1 < fb_bounds.size.h - 1)
                        ? (clip.origin.y + clip.size.h - 1)
                        : (fb_bounds.size.h - 1);
  if (clip_x0 > clip_x1 || clip_y0 > clip_y1) {
    return;
  }

  const char *p = utf8;
  int pen_x = start_x;
  uint16_t cp;
  uint8_t fg_argb = (uint8_t)(fg.argb | 0xC0u);

  while ((cp = decode_utf8_next(&p)) != 0) {
    const AaGlyphEntry *g = find_glyph(font, cp);
    if (!g) {
      continue;
    }
    if (g->width > 0 && g->height > 0 &&
        (uint32_t)g->row_bytes >= (((uint32_t)g->width + 3u) >> 2) &&
        (size_t)g->data_offset <= font->raw_size &&
        (size_t)g->height * (size_t)g->row_bytes <= font->raw_size - (size_t)g->data_offset) {
      const uint8_t *gdata = font->raw + g->data_offset;
      int gx0 = pen_x + g->bearing_x;
      int gy0 = baseline_y - g->bearing_y;

      for (int row = 0; row < g->height; row++) {
        int dy = gy0 + row;
        const uint8_t *src_row = gdata + row * g->row_bytes;

        if (!halo_pass) {
          if (dy < clip_y0 || dy > clip_y1) {
            continue;
          }
          GBitmapDataRowInfo rinfo = gbitmap_get_data_row_info(fb, dy);
          int x_lo = (rinfo.min_x > clip_x0) ? rinfo.min_x : clip_x0;
          int x_hi = (rinfo.max_x < clip_x1) ? rinfo.max_x : clip_x1;
          if (solid_lut) {
            for (int col = 0; col < g->width; col++) {
              uint8_t alpha = (uint8_t)((src_row[col >> 2] >> ((col & 3) * 2)) & 0x03u);
              if (alpha == 0) {
                continue;
              }
              int dx = gx0 + col;
              if (dx >= x_lo && dx <= x_hi) {
                rinfo.data[dx] = solid_lut[alpha];
              }
            }
          } else {
            for (int col = 0; col < g->width; col++) {
              uint8_t alpha = (uint8_t)((src_row[col >> 2] >> ((col & 3) * 2)) & 0x03u);
              if (alpha == 0) {
                continue;
              }
              int dx = gx0 + col;
              if (dx >= x_lo && dx <= x_hi) {
                rinfo.data[dx] = blend_rgb222(rinfo.data[dx], fg_argb, alpha);
              }
            }
          }
        } else {
          // 1px halo ring around stroke pixels (alpha >= 2).
          // Hoist the 3 row-info lookups out of the column loop.
          uint8_t *row_data[3] = { NULL, NULL, NULL };
          int row_x_lo[3] = { 0, 0, 0 };
          int row_x_hi[3] = { -1, -1, -1 };
          bool any_row = false;
          for (int oy = -1; oy <= 1; oy++) {
            int hy = dy + oy;
            if (hy < clip_y0 || hy > clip_y1) {
              continue;
            }
            GBitmapDataRowInfo rinfo = gbitmap_get_data_row_info(fb, hy);
            int x_lo = (rinfo.min_x > clip_x0) ? rinfo.min_x : clip_x0;
            int x_hi = (rinfo.max_x < clip_x1) ? rinfo.max_x : clip_x1;
            if (x_lo <= x_hi) {
              row_data[oy + 1] = rinfo.data;
              row_x_lo[oy + 1] = x_lo;
              row_x_hi[oy + 1] = x_hi;
              any_row = true;
            }
          }
          if (!any_row) {
            continue;
          }
          for (int col = 0; col < g->width; col++) {
            uint8_t alpha = (uint8_t)((src_row[col >> 2] >> ((col & 3) * 2)) & 0x03u);
            if (alpha < 2) {
              continue;
            }
            int cx = gx0 + col;
            for (int r = 0; r < 3; r++) {
              uint8_t *rd = row_data[r];
              if (!rd) {
                continue;
              }
              int x_lo = row_x_lo[r];
              int x_hi = row_x_hi[r];
              int hx0 = (cx - 1 > x_lo) ? (cx - 1) : x_lo;
              int hx1 = (cx + 1 < x_hi) ? (cx + 1) : x_hi;
              for (int hx = hx0; hx <= hx1; hx++) {
                rd[hx] = fg_argb;
              }
            }
          }
        }
      }
    }
    pen_x += g->advance_x;
  }
}

static int compute_start_x(const AaFont *font, const char *utf8, GRect box, GTextAlignment align) {
  if (align == GTextAlignmentLeft) {
    return box.origin.x;
  }
  int tw = aa_font_measure_width(font, utf8);
  if (align == GTextAlignmentCenter) {
    return box.origin.x + (box.size.w - tw) / 2;
  } else if (align == GTextAlignmentRight) {
    return box.origin.x + box.size.w - tw;
  }
  return box.origin.x;
}

static void build_solid_lut(uint8_t lut[4], GColor fg, GColor solid_bg) {
  uint8_t fg_argb = (uint8_t)(fg.argb | 0xC0u);
  uint8_t bg_argb = (uint8_t)(solid_bg.argb | 0xC0u);
  lut[0] = bg_argb;
  lut[1] = blend_rgb222(bg_argb, fg_argb, 1);
  lut[2] = blend_rgb222(bg_argb, fg_argb, 2);
  lut[3] = fg_argb;
}

void aa_font_draw_text_fb(GBitmap *fb, GRect fb_bounds, const Layer *layer, const AaFont *font,
                          const char *utf8, GRect box, GTextAlignment align, GColor fg) {
  if (!fb || !font || !utf8 || !*utf8) {
    return;
  }
  GRect clip = layer ? layer_get_frame(layer) : fb_bounds;
  int ox = layer ? clip.origin.x : 0;
  int oy = layer ? clip.origin.y : 0;
  int start_x = ox + compute_start_x(font, utf8, box, align);
  int baseline_y = oy + box.origin.y + font->ascent;
  draw_string_pass(fb, fb_bounds, clip, font, utf8, start_x, baseline_y, fg, false, NULL);
}

void aa_font_draw_text_fb_solid(GBitmap *fb, GRect fb_bounds, const Layer *layer, const AaFont *font,
                                const char *utf8, GRect box, GTextAlignment align, GColor fg,
                                GColor solid_bg) {
  if (!fb || !font || !utf8 || !*utf8) {
    return;
  }
  uint8_t lut[4];
  build_solid_lut(lut, fg, solid_bg);
  GRect clip = layer ? layer_get_frame(layer) : fb_bounds;
  int ox = layer ? clip.origin.x : 0;
  int oy = layer ? clip.origin.y : 0;
  int start_x = ox + compute_start_x(font, utf8, box, align);
  int baseline_y = oy + box.origin.y + font->ascent;
  draw_string_pass(fb, fb_bounds, clip, font, utf8, start_x, baseline_y, fg, false, lut);
}

void aa_font_draw_text_halo_fb(GBitmap *fb, GRect fb_bounds, const Layer *layer, const AaFont *font,
                               const char *utf8, GRect box, GTextAlignment align, GColor fg,
                               GColor halo_bg) {
  if (!fb || !font || !utf8 || !*utf8) {
    return;
  }
  GRect clip = layer ? layer_get_frame(layer) : fb_bounds;
  int ox = layer ? clip.origin.x : 0;
  int oy = layer ? clip.origin.y : 0;
  int start_x = ox + compute_start_x(font, utf8, box, align);
  int baseline_y = oy + box.origin.y + font->ascent;
  draw_string_pass(fb, fb_bounds, clip, font, utf8, start_x, baseline_y, halo_bg, true, NULL);
  draw_string_pass(fb, fb_bounds, clip, font, utf8, start_x, baseline_y, fg, false, NULL);
}

void aa_font_draw_text(GContext *ctx, const Layer *layer, const AaFont *font, const char *utf8,
                       GRect box, GTextAlignment align, GColor fg) {
  if (!font || !utf8 || !*utf8) {
    return;
  }
  GBitmap *fb = graphics_capture_frame_buffer(ctx);
  if (!fb) {
    return;
  }
  GRect fb_bounds = gbitmap_get_bounds(fb);
  aa_font_draw_text_fb(fb, fb_bounds, layer, font, utf8, box, align, fg);
  graphics_release_frame_buffer(ctx, fb);
}

void aa_font_draw_text_solid(GContext *ctx, const Layer *layer, const AaFont *font, const char *utf8,
                             GRect box, GTextAlignment align, GColor fg, GColor solid_bg) {
  if (!font || !utf8 || !*utf8) {
    return;
  }
  GBitmap *fb = graphics_capture_frame_buffer(ctx);
  if (!fb) {
    return;
  }
  GRect fb_bounds = gbitmap_get_bounds(fb);
  aa_font_draw_text_fb_solid(fb, fb_bounds, layer, font, utf8, box, align, fg, solid_bg);
  graphics_release_frame_buffer(ctx, fb);
}

void aa_font_draw_text_halo(GContext *ctx, const Layer *layer, const AaFont *font, const char *utf8,
                            GRect box, GTextAlignment align, GColor fg, GColor halo_bg) {
  if (!font || !utf8 || !*utf8) {
    return;
  }
  GBitmap *fb = graphics_capture_frame_buffer(ctx);
  if (!fb) {
    return;
  }
  GRect fb_bounds = gbitmap_get_bounds(fb);
  aa_font_draw_text_halo_fb(fb, fb_bounds, layer, font, utf8, box, align, fg, halo_bg);
  graphics_release_frame_buffer(ctx, fb);
}
