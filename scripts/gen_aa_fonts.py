#!/usr/bin/env python3
"""Compile static Rubik TTFs into compact 2-bit (4-level) anti-aliased .aaf Pebble raw resources."""
import math
import os
import struct
import freetype

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FONTS_DIR = os.path.join(REPO_ROOT, "resources", "fonts")

MAGIC = 0x4146  # 'FA' LE

SPECS = [
    ("rubik_62.aaf",     "Rubik-Bold.ttf",   62, "0123456789.? "),
    ("rubik_56.aaf",     "Rubik-Bold.ttf",   56, "0123456789.? "),
    ("rubik_44.aaf",     "Rubik-Bold.ttf",   44, "0123456789HIGHLOW.? "),
    ("rubik_52.aaf",     "Rubik-Bold.ttf",   52, "0123456789:.?"),
    ("rubik_22.aaf",     "Rubik-Bold.ttf",   22, "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ\u00b0%/-? "),
    ("rubik_18.aaf",     "Rubik-Bold.ttf",   18, "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ\u00b0%/- "),
    ("rubik_16.aaf",     "Rubik-Bold.ttf",   16, "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ\u00b0%/-.+ h"),
    ("rubik_16_med.aaf", "Rubik-Medium.ttf", 16, "0123456789.\u00b0% "),
]

OUTLINE_SPECS = [
    ("rubik_52_outline.aaf", "Rubik-Bold.ttf", 52, "0123456789:", 2.5),
]


def quantize_alpha(coverage: int) -> int:
    # 0=transparent, 1=33% fg, 2=67% fg, 3=100% fg
    if coverage <= 42:
        return 0
    if coverage <= 127:
        return 1
    if coverage <= 212:
        return 2
    return 3


def pack_aaf(out_name: str, line_height: int, cap_ascent: int, glyph_items: list) -> int:
    """glyph_items: list of (cp, bx, by, w, h, adv, row_bytes, packed_rows_bytes)."""
    payload = bytearray()
    glyph_records = []
    base_data_offset = 8 + len(glyph_items) * 12

    for cp, bx, by, w, h, adv, row_bytes, raw_payload in glyph_items:
        data_offset = base_data_offset + len(payload)
        payload.extend(raw_payload)
        glyph_records.append((cp, bx, by, w, h, adv, row_bytes, data_offset))

    out_bytes = bytearray()
    out_bytes.extend(struct.pack("<HBBHH", MAGIC, line_height & 0xFF, cap_ascent & 0xFF, len(glyph_records), 0))
    for cp, bx, by, w, h, adv, rb, doff in glyph_records:
        out_bytes.extend(struct.pack("<HbbBBBBI", cp, bx, by, w, h, adv, rb, doff))
    out_bytes.extend(payload)

    out_path = os.path.join(FONTS_DIR, out_name)
    with open(out_path, "wb") as f:
        f.write(out_bytes)
    print(f"{out_name:22s} ascent={cap_ascent:2d}  glyphs={len(glyph_records):2d}  size={len(out_bytes):5d} B")
    return len(out_bytes)


def pack_bitmap_2bit(gray_rows: list, w: int, h: int) -> tuple:
    row_bytes = (w + 3) // 4
    buf = bytearray()
    if w > 0 and h > 0:
        for row in range(h):
            packed = bytearray(row_bytes)
            src = gray_rows[row]
            for col in range(w):
                q = quantize_alpha(src[col])
                packed[col >> 2] |= (q << ((col & 3) * 2))
            buf.extend(packed)
    return row_bytes, buf


def compile_aaf(out_name: str, ttf_name: str, px_size: int, charset: str) -> int:
    ttf_path = os.path.join(FONTS_DIR, ttf_name)
    face = freetype.Face(ttf_path)
    face.set_pixel_sizes(0, px_size)

    face.load_char("0", freetype.FT_LOAD_RENDER)
    cap_ascent = max(1, face.glyph.bitmap_top)
    line_height = max(cap_ascent + 2, int(round(face.size.height / 64.0)))

    codepoints = sorted({ord(ch) for ch in charset})
    glyph_items = []
    for cp in codepoints:
        face.load_char(chr(cp), freetype.FT_LOAD_RENDER | freetype.FT_LOAD_TARGET_NORMAL)
        g = face.glyph
        bm = g.bitmap
        w = bm.width
        h = bm.rows
        bx = max(-128, min(127, g.bitmap_left))
        by = max(-128, min(127, g.bitmap_top))
        adv = max(0, min(255, int(round(g.advance.x / 64.0))))
        if cp == ord(".") and px_size in (62, 56, 52, 44):
            bx = 1
            adv = max(0, min(255, w + 2))
        gray_rows = [bm.buffer[r * bm.pitch : r * bm.pitch + w] for r in range(h)]
        rb, data = pack_bitmap_2bit(gray_rows, w, h)
        glyph_items.append((cp, bx, by, w, h, adv, rb, data))

    return pack_aaf(out_name, line_height, cap_ascent, glyph_items)


def compile_aaf_outline(out_name: str, ttf_name: str, px_size: int, charset: str, radius: float = 2.5) -> int:
    """Compile a 4-level AA circular-dilated stroke mask locked to the exact base glyph metrics."""
    ttf_path = os.path.join(FONTS_DIR, ttf_name)
    face = freetype.Face(ttf_path)
    face.set_pixel_sizes(0, px_size)

    face.load_char("0", freetype.FT_LOAD_RENDER)
    cap_ascent = max(1, face.glyph.bitmap_top)
    line_height = max(cap_ascent + 2, int(round(face.size.height / 64.0)))

    pad = int(math.ceil(radius + 0.5))
    offsets = []
    for dy in range(-pad, pad + 1):
        for dx in range(-pad, pad + 1):
            w_val = min(1.0, max(0.0, (radius + 0.5) - math.hypot(dx, dy)))
            if w_val > 0.0:
                offsets.append((dy, dx, w_val))

    codepoints = sorted({ord(ch) for ch in charset})
    glyph_items = []
    for cp in codepoints:
        face.load_char(chr(cp), freetype.FT_LOAD_RENDER | freetype.FT_LOAD_TARGET_NORMAL)
        g = face.glyph
        bm = g.bitmap
        w = bm.width
        h = bm.rows
        orig_bx = g.bitmap_left
        orig_by = g.bitmap_top
        adv = max(0, min(255, int(round(g.advance.x / 64.0))))

        if w == 0 or h == 0:
            rb, data = pack_bitmap_2bit([], 0, 0)
            glyph_items.append((cp, max(-128, min(127, orig_bx)), max(-128, min(127, orig_by)), 0, 0, adv, rb, data))
            continue

        ow = w + 2 * pad
        oh = h + 2 * pad
        padded = [[0.0] * ow for _ in range(oh)]
        for r in range(h):
            rs = r * bm.pitch
            dst = padded[r + pad]
            for c in range(w):
                dst[c + pad] = bm.buffer[rs + c] / 255.0

        dilated = [[0] * ow for _ in range(oh)]
        for y in range(oh):
            row_out = dilated[y]
            for x in range(ow):
                best = 0.0
                for dy, dx, wt in offsets:
                    sy = y + dy
                    sx = x + dx
                    if 0 <= sy < oh and 0 <= sx < ow:
                        val = padded[sy][sx] * wt
                        if val > best:
                            best = val
                row_out[x] = int(round(best * 255.0))

        bx = max(-128, min(127, orig_bx - pad))
        by = max(-128, min(127, orig_by + pad))
        rb, data = pack_bitmap_2bit(dilated, ow, oh)
        glyph_items.append((cp, bx, by, ow, oh, adv, rb, data))

    return pack_aaf(out_name, line_height, cap_ascent, glyph_items)


if __name__ == "__main__":
    total = 0
    for spec in SPECS:
        total += compile_aaf(*spec)
    for spec in OUTLINE_SPECS:
        total += compile_aaf_outline(*spec)
    print(f"TOTAL: {total} bytes ({total / 1024.0:.1f} KB)")
