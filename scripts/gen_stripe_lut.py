#!/usr/bin/env python3
"""Standalone generator for src/c/display/stripe_lut.h.

Emits the locked production clinical time-stripe LUT for Pebble Round 2 (gabbro, 64-color RGB222 MIP):
  - Engine: BEST-PR (CK2-F on dense 3ch ramps + Q5-F on sparse ramps)
  - Contrast model: MIP-OKLab CR = 8.0:1 (frontlight / balanced indoor) with alpha_crosstalk = 0.43
  - Fade span: C (17 rows per side, 50% linear + 50% smoothstep)
  - Zero-collision 12x6 periodic bitmasks (pat 1 & 2 strictly core-seam feathering at s >= 0.90)
"""
import os
import time
import numpy as np

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_PATH = os.path.join(REPO_ROOT, "src", "c", "display", "stripe_lut.h")

CR_EFF = 8.0
NUM_ROWS = 17
CURVE_MODE = "cubic"
ALPHA_CROSSTALK = 0.43
WY = np.array([0.2126, 0.7152, 0.0722], dtype=np.float64)
A_MAT = (1.0 - ALPHA_CROSSTALK) * np.eye(3, dtype=np.float64) + ALPHA_CROSSTALK * np.outer(np.ones(3), WY)

# (name, (r,g,b) stripe, (r,g,b) bg) where r,g,b in {0,1,2,3}
CLINICAL_PAIRS = [
    ("L-GRN", (0, 2, 0), (3, 3, 3)),  # 0: Light IslamicGreen -> White
    ("L-LBL", (0, 2, 3), (3, 3, 3)),  # 1: Light VividCerulean -> White
    ("L-IBL", (0, 0, 3), (3, 3, 3)),  # 2: Light Blue -> White
    ("L-ORG", (3, 2, 0), (3, 3, 3)),  # 3: Light ChromeYellow -> White
    ("L-RED", (2, 0, 0), (3, 3, 3)),  # 4: Light DarkCandyAppleRed -> White
    ("D-GRN", (0, 3, 0), (0, 0, 0)),  # 5: Dark Green -> Black
    ("D-LBL", (1, 3, 3), (0, 0, 0)),  # 6: Dark ElectricBlue -> Black
    ("D-IBL", (0, 1, 3), (0, 0, 0)),  # 7: Dark BlueMoon -> Black
    ("D-ORG", (3, 2, 0), (0, 0, 0)),  # 8: Dark ChromeYellow -> Black
    ("D-RED", (3, 0, 0), (0, 0, 0)),  # 9: Dark Red -> Black
]

# Exact 12x6 periodic bitmasks (LCM(2,3,4)=12 wide x LCM(2,3)=6 tall)
PAT12_MASKS = [
    [0x000, 0x000, 0x000, 0x000, 0x000, 0x000],  # 0: 0/12  solid c0
    [0x002, 0x080, 0x008, 0x020, 0x002, 0x080],  # 1: 1/12  8.3% zero-collision core-only whisper
    [0x208, 0x820, 0x082, 0x410, 0x208, 0x820],  # 2: 2/12  16.7% zero-collision core-only stagger
    [0x111, 0x444, 0x111, 0x444, 0x111, 0x444],  # 3: 3/12  25% 4x2 quincunx (24.2 cpd)
    [0x249, 0x924, 0x492, 0x249, 0x924, 0x492],  # 4: 4/12  33.3% 3x3 tri-lattice (22.9 cpd)
    [0x555, 0xAAA, 0x555, 0xAAA, 0x555, 0xAAA],  # 5: 6/12  50% 2x2 checker (34.3 cpd)
    [0xDB6, 0x6DB, 0xB6D, 0xDB6, 0x6DB, 0xB6D],  # 6: 8/12  66.7% 3x3 tri-lattice (22.9 cpd)
    [0xEEE, 0xBBB, 0xEEE, 0xBBB, 0xEEE, 0xBBB],  # 7: 9/12  75% 4x2 quincunx (24.2 cpd)
]

PAT_POP = [0, 1, 2, 3, 4, 6, 8, 9]
for _pat_id, _rows in enumerate(PAT12_MASKS):
    assert len(_rows) == 6
    for _m in _rows:
        assert 0 <= _m <= 0xFFF, f"Mask out of 12-bit range: {_m:#x}"
        assert _m.bit_count() == PAT_POP[_pat_id], f"Bad popcount at pat={_pat_id}: {_m:#x}"

DENSE_RAMPS = {"L-GRN", "L-LBL", "L-IBL", "L-RED", "D-LBL"}

CK2_F_CFG = {
    "pats": [0, 1, 2, 5],
    "vis": {0: 0.0, 1: 0.08, 2: 0.08, 5: 0.05},
    "hue_smooth": False,
    "relax_offaxis": False,
}

Q5_F_CFG = {
    "pats": [0, 1, 2, 3, 5, 7],
    "vis": {0: 0.0, 1: 0.08, 2: 0.08, 3: 0.09, 5: 0.04, 7: 0.09},
    "hue_smooth": True,
    "relax_offaxis": True,
}


def srgb_to_linear(c: np.ndarray) -> np.ndarray:
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def linear_to_oklab(rgb: np.ndarray) -> np.ndarray:
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
    m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
    s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b
    l_ = np.cbrt(np.maximum(l, 0.0))
    m_ = np.cbrt(np.maximum(m, 0.0))
    s_ = np.cbrt(np.maximum(s, 0.0))
    L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_
    a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_
    b_ = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
    return np.stack([L, a, b_], axis=-1)


def u_to_mip_oklab(u: np.ndarray, cr_eff: float) -> np.ndarray:
    r_floor = 1.0 / cr_eff
    eff = r_floor + (1.0 - r_floor) * (u @ A_MAT.T)
    return linear_to_oklab(eff)


def solve_axial_u(target_L: float, ch: int, cr_eff: float) -> np.ndarray:
    """Binary search single active primary channel u_ch in [0, 1] matching target MIP-OKLab L."""
    lo, hi = 0.0, 1.0
    u = np.zeros(3, dtype=np.float64)
    for _ in range(48):
        mid = 0.5 * (lo + hi)
        u[:] = 0.0
        u[ch] = mid
        L_mid = float(u_to_mip_oklab(u, cr_eff)[0])
        if L_mid < target_L:
            lo = mid
        else:
            hi = mid
    u[:] = 0.0
    u[ch] = 0.5 * (lo + hi)
    return u


def build_palette():
    u_lv = srgb_to_linear(np.array([0.0, 1.0 / 3.0, 2.0 / 3.0, 1.0], dtype=np.float64))
    argbs = []
    u_pal = []
    rgb_codes = []
    for r in range(4):
        for g in range(4):
            for b in range(4):
                argbs.append(0xC0 | (r << 4) | (g << 2) | b)
                u_pal.append([u_lv[r], u_lv[g], u_lv[b]])
                rgb_codes.append((r, g, b))
    return np.array(argbs, dtype=np.uint8), np.array(u_pal, dtype=np.float64), rgb_codes


def idx_of(rgb222: tuple) -> int:
    return (rgb222[0] << 4) | (rgb222[1] << 2) | rgb222[2]


def fade_curve(step: int, num_rows: int, mode: str) -> float:
    """step=0 is outermost (closest to bg), step=num_rows-1 is closest to solid stripe."""
    t = float(step + 1) / float(num_rows + 1)
    if mode == "cubic":
        return 0.5 * t + 0.5 * (t * t * (3.0 - 2.0 * t))
    s = t * t * t * (t * (t * 6.0 - 15.0) + 10.0)
    if s < 0.015:
        return 0.0
    if s > 0.985:
        return 1.0
    return s


def build_candidate_pool(name, st_rgb, bg_rgb, cr_eff, argbs, u_pal, ok_pal, rgb_codes, cfg):
    si = idx_of(st_rgb)
    bi = idx_of(bg_rgb)
    ok_st = ok_pal[si]
    ok_bg = ok_pal[bi]
    codes_arr = np.array(rgb_codes, dtype=np.int32)

    ab_vec = ok_st[1:3] - ok_bg[1:3]
    ab_norm = float(np.linalg.norm(ab_vec))
    ab_dir = ab_vec / ab_norm if ab_norm > 1e-9 else np.zeros(2, dtype=np.float64)

    relax_offaxis = cfg["relax_offaxis"]
    if not relax_offaxis and name in ("D-GRN", "D-RED"):
        ch = 1 if name == "D-GRN" else 0
        valid_verts = [i for i, c in enumerate(rgb_codes) if all(c[k] == 0 for k in range(3) if k != ch)]
    else:
        pad = 1 if (relax_offaxis and name in ("D-GRN", "D-RED", "D-IBL")) else 0
        lo = np.maximum(0, np.minimum(np.array(st_rgb), np.array(bg_rgb)))
        hi = np.minimum(3, np.maximum(np.array(st_rgb), np.array(bg_rgb)) + pad)
        valid_verts = []
        for i, c in enumerate(rgb_codes):
            ca = np.array(c, dtype=np.int32)
            if np.all(ca >= lo) and np.all(ca <= hi):
                v_ab = ok_pal[i, 1:3] - ok_bg[1:3]
                dot_val = float(np.dot(v_ab, ab_dir))
                perp_v = float(abs(v_ab[0] * ab_dir[1] - v_ab[1] * ab_dir[0]))
                if dot_val >= -0.012 and (pad == 0 or perp_v <= 0.045):
                    valid_verts.append(i)

    assert si in valid_verts and bi in valid_verts, f"Endpoints missing in {name}"
    valid_arr = np.array(valid_verts, dtype=np.int32)

    c0_list, c1_list, pat_list = [], [], []
    ok_mix_list, pen_list, is_solid_list, eo_list = [], [], [], []

    for v in valid_verts:
        c0_list.append(v)
        c1_list.append(v)
        pat_list.append(0)
        ok_mix_list.append(ok_pal[v])
        pen_list.append(0.0)
        is_solid_list.append(True)
        eo_list.append(False)

    allowed_pats = cfg["pats"]
    vis_map = cfg["vis"]
    nz_pats = [p for p in allowed_pats if p != 0]

    for a_idx in range(len(valid_arr)):
        vi = int(valid_arr[a_idx])
        for b_idx in range(a_idx + 1, len(valid_arr)):
            vj = int(valid_arr[b_idx])
            if int(np.max(np.abs(codes_arr[vi] - codes_arr[vj]))) != 1:
                continue
            ok_dist = float(np.linalg.norm(ok_pal[vi] - ok_pal[vj]))
            pair_chroma_dist = float(np.hypot(ok_pal[vi, 1] - ok_pal[vj, 1], ok_pal[vi, 2] - ok_pal[vj, 2]))

            for p in nz_pats:
                is_eo = p in (1, 2)
                if p == 5:
                    u_mix = 0.5 * u_pal[vi] + 0.5 * u_pal[vj]
                    c0_list.append(vi)
                    c1_list.append(vj)
                    pat_list.append(p)
                    ok_mix_list.append(u_to_mip_oklab(u_mix, cr_eff))
                    pen_list.append(vis_map[p] * ok_dist + 0.15 * pair_chroma_dist)
                    is_solid_list.append(False)
                    eo_list.append(False)
                elif p in (1, 2, 3, 4):
                    alpha = PAT_POP[p] / 12.0
                    for v0, v1 in ((vi, vj), (vj, vi)):
                        if is_eo and (v0 != si):
                            continue
                        u_mix = (1.0 - alpha) * u_pal[v0] + alpha * u_pal[v1]
                        c0_list.append(v0)
                        c1_list.append(v1)
                        pat_list.append(p)
                        ok_mix_list.append(u_to_mip_oklab(u_mix, cr_eff))
                        pen_list.append(vis_map[p] * ok_dist + 0.15 * pair_chroma_dist)
                        is_solid_list.append(False)
                        eo_list.append(is_eo)
                else:
                    comp = 4 if p == 6 else 3
                    if comp in nz_pats:
                        continue
                    alpha = PAT_POP[p] / 12.0
                    for v0, v1 in ((vi, vj), (vj, vi)):
                        u_mix = (1.0 - alpha) * u_pal[v0] + alpha * u_pal[v1]
                        c0_list.append(v0)
                        c1_list.append(v1)
                        pat_list.append(p)
                        ok_mix_list.append(u_to_mip_oklab(u_mix, cr_eff))
                        pen_list.append(vis_map[p] * ok_dist + 0.15 * pair_chroma_dist)
                        is_solid_list.append(False)
                        eo_list.append(False)

    ok_mix_arr = np.array(ok_mix_list, dtype=np.float64)
    sat_arr = (ok_mix_arr[:, 1] - ok_bg[1]) * ab_dir[0] + (ok_mix_arr[:, 2] - ok_bg[2]) * ab_dir[1]
    perp_arr = np.abs((ok_mix_arr[:, 1] - ok_bg[1]) * ab_dir[1] - (ok_mix_arr[:, 2] - ok_bg[2]) * ab_dir[0])

    return {
        "c0_idx": np.array(c0_list, dtype=np.int32),
        "c1_idx": np.array(c1_list, dtype=np.int32),
        "c0_argb": argbs[c0_list],
        "c1_argb": argbs[c1_list],
        "pat": np.array(pat_list, dtype=np.uint8),
        "ok_mix": ok_mix_arr,
        "pen": np.array(pen_list, dtype=np.float64),
        "is_solid": np.array(is_solid_list, dtype=bool),
        "edge_only": np.array(eo_list, dtype=bool),
        "chroma": np.hypot(ok_mix_arr[:, 1], ok_mix_arr[:, 2]),
        "sat": sat_arr,
        "perp": perp_arr,
        "L": ok_mix_arr[:, 0],
        "si": si,
        "bi": bi,
        "ok_st": ok_st,
        "ok_bg": ok_bg,
    }


def solve_dp_ramp(name, pool, num_rows, curve_mode, cr_eff, hue_smooth):
    K = len(pool["pat"])
    L = pool["L"]
    ch = pool["chroma"]
    sat = pool["sat"]
    perp = pool["perp"]
    ok_mix = pool["ok_mix"]
    pen = pool["pen"]
    c0_idx = pool["c0_idx"]
    is_solid = pool["is_solid"]
    edge_only = pool["edge_only"]
    si = pool["si"]
    bi = pool["bi"]
    ok_st = pool["ok_st"]
    ok_bg = pool["ok_bg"]

    is_darkening = bool(ok_st[0] < ok_bg[0])
    if is_darkening:
        mono_ok = L[None, :] <= (L[:, None] + 1e-6)
    else:
        mono_ok = L[None, :] >= (L[:, None] - 1e-6)

    same_solid = is_solid[:, None] & is_solid[None, :] & (c0_idx[:, None] == c0_idx[None, :])
    same_state = np.eye(K, dtype=bool)
    same_eo = edge_only[:, None] & edge_only[None, :] & same_state

    if hue_smooth:
        diff_ok = ok_mix[None, :, :] - ok_mix[:, None, :]
        dE2 = np.sum(diff_ok * diff_ok, axis=-1)
        dAB = np.hypot(diff_ok[:, :, 1], diff_ok[:, :, 2])
        sat_drop = np.maximum(0.0, (sat[:, None] - sat[None, :]) - 0.008)
        trans_cost = (
            2.5 * dE2
            + 0.55 * dAB
            + 2.5 * sat_drop
            + np.where(same_solid, 0.03, 0.0)
            + np.where(same_state, 0.004, 0.0)
            + np.where(same_eo, 0.05, 0.0)
        )
    else:
        dE2 = None
        trans_cost = (
            0.15 * np.abs(ch[None, :] - ch[:, None])
            + np.where(same_solid, 0.03, 0.0)
            + np.where(same_eo, 0.05, 0.0)
        )
    trans_cost = np.where(mono_ok, trans_cost, np.inf)

    bg_solid_idx = None
    st_solid_idx = None
    for k in range(K):
        if is_solid[k] and c0_idx[k] == bi:
            bg_solid_idx = k
        if is_solid[k] and c0_idx[k] == si:
            st_solid_idx = k
    assert bg_solid_idx is not None and st_solid_idx is not None

    dp = np.full((num_rows, K), np.inf, dtype=np.float64)
    bp = np.full((num_rows, K), -1, dtype=np.int32)

    for r in range(num_rows):
        s = fade_curve(r, num_rows, curve_mode)
        ok_tgt = (1.0 - s) * ok_bg + s * ok_st
        if name == "D-GRN":
            u_tgt = solve_axial_u(float(ok_tgt[0]), 1, cr_eff)
            ok_tgt = u_to_mip_oklab(u_tgt, cr_eff)
        elif name == "D-RED":
            u_tgt = solve_axial_u(float(ok_tgt[0]), 0, cr_eff)
            ok_tgt = u_to_mip_oklab(u_tgt, cr_eff)

        err_tot = np.linalg.norm(ok_mix - ok_tgt[None, :], axis=-1)
        err_ch = np.hypot(ok_mix[:, 1] - ok_tgt[1], ok_mix[:, 2] - ok_tgt[2])
        if hue_smooth:
            row_cost = err_tot + 0.35 * err_ch + 0.90 * perp + pen
        else:
            row_cost = err_tot + 0.45 * err_ch + pen

        if s > 0.015:
            row_cost[bg_solid_idx] += 0.06
        if s < 0.985:
            row_cost[st_solid_idx] += 0.06

        if not (s >= 0.90):
            row_cost = np.where(edge_only, np.inf, row_cost)

        if r == 0:
            if hue_smooth:
                dp[0] = np.where(mono_ok[bg_solid_idx], row_cost + 2.5 * dE2[bg_solid_idx], np.inf)
            else:
                dp[0] = np.where(mono_ok[bg_solid_idx], row_cost, np.inf)
            bp[0] = -1
        else:
            prev_plus = dp[r - 1][:, None] + trans_cost
            best_prev = np.argmin(prev_plus, axis=0)
            best_val = prev_plus[best_prev, np.arange(K)]
            dp[r] = best_val + row_cost
            bp[r] = best_prev

    if hue_smooth:
        final_costs = np.where(mono_ok[:, st_solid_idx], dp[num_rows - 1] + 2.5 * dE2[:, st_solid_idx], np.inf)
    else:
        final_costs = np.where(mono_ok[:, st_solid_idx], dp[num_rows - 1], np.inf)
    cur = int(np.argmin(final_costs))
    assert np.isfinite(final_costs[cur]), f"DP infeasible for {name} N={num_rows} CR={cr_eff}"

    seq = [0] * num_rows
    for r in range(num_rows - 1, -1, -1):
        seq[r] = cur
        cur = int(bp[r, cur])

    # Strict lightness monotonicity assertion including endpoints
    L_seq = [float(L[k]) for k in seq]
    if is_darkening:
        assert L_seq[0] <= float(ok_bg[0]) + 1e-6, f"bg->r0 reversal in {name}"
        assert float(ok_st[0]) <= L_seq[-1] + 1e-6, f"rN->st reversal in {name}"
        for r in range(1, num_rows):
            assert L_seq[r] <= L_seq[r - 1] + 1e-6, f"Monotonicity violated in {name} r={r}"
    else:
        assert L_seq[0] >= float(ok_bg[0]) - 1e-6, f"bg->r0 reversal in {name}"
        assert float(ok_st[0]) >= L_seq[-1] - 1e-6, f"rN->st reversal in {name}"
        for r in range(1, num_rows):
            assert L_seq[r] >= L_seq[r - 1] - 1e-6, f"Monotonicity violated in {name} r={r}"

    pts = np.vstack([ok_bg, ok_mix[seq], ok_st])
    dEs = np.linalg.norm(np.diff(pts, axis=0), axis=-1)
    core_dE = float(dEs[-1])
    max_perp = float(max(perp[k] for k in seq))
    rows = [(int(pool["c0_argb"][k]), int(pool["c1_argb"][k]), int(pool["pat"][k])) for k in seq]
    return rows, core_dE, max_perp


def main():
    t0 = time.perf_counter()
    argbs, u_pal, rgb_codes = build_palette()
    ok_pal = u_to_mip_oklab(u_pal, CR_EFF)

    ramp_rows = []
    for c_idx, (cname, st_rgb, bg_rgb) in enumerate(CLINICAL_PAIRS):
        cfg = CK2_F_CFG if cname in DENSE_RAMPS else Q5_F_CFG
        pool = build_candidate_pool(cname, st_rgb, bg_rgb, CR_EFF, argbs, u_pal, ok_pal, rgb_codes, cfg)
        rows, core_dE, max_perp = solve_dp_ramp(cname, pool, NUM_ROWS, CURVE_MODE, CR_EFF, cfg["hue_smooth"])
        if cname == "D-ORG":
            assert max_perp <= 0.016, f"D-ORG hue drift too high: {max_perp:.4f}"
        if cname == "D-IBL":
            assert core_dE <= 0.012, f"D-IBL core_dE too high: {core_dE:.4f}"
        if cname == "D-GRN":
            assert core_dE <= 0.020, f"D-GRN core_dE too high: {core_dE:.4f}"
        ramp_rows.append(rows)
        print(f"  [{c_idx:2d} {cname}] core_dE={core_dE:.4f} max_perp={max_perp:.4f}")

    lines = [
        "#pragma once",
        "#include <stdint.h>",
        "",
        "// Auto-generated by scripts/gen_stripe_lut.py",
        "// Locked BEST-PR (CK2-F dense + Q5-F sparse), MIP-OKLab CR=8.0:1, 17-row cubic fade.",
        "// Flash footprint: 96 B masks + 510 B ramp LUT = 606 bytes total.",
        "",
        "typedef struct {",
        "  uint8_t c0;  // Pebble GColor8 argb (0xC0 | RR GG BB)",
        "  uint8_t c1;  // Pebble GColor8 argb (0xC0 | RR GG BB)",
        "  uint8_t pat; // 0..7 index into k_stripe_pat12_mask",
        "} StripeDitherRow;",
        "",
        "static const uint16_t k_stripe_pat12_mask[8][6] = {",
    ]
    labels = [
        "0/12 solid c0",
        "1/12 8.3% core-only whisper",
        "2/12 16.7% core-only 6x2 stagger",
        "3/12 25% 4x2 quincunx (24.2 cpd)",
        "4/12 33.3% 3x3 tri-lattice (22.9 cpd)",
        "6/12 50% 2x2 checker (34.3 cpd)",
        "8/12 66.7% 3x3 tri-lattice (22.9 cpd)",
        "9/12 75% 4x2 quincunx (24.2 cpd)",
    ]
    for p, mrows in enumerate(PAT12_MASKS):
        hex_str = ", ".join(f"0x{m:03X}" for m in mrows)
        lines.append(f"  {{ {hex_str} }}, // {labels[p]}")
    lines.append("};")
    lines.append("")
    lines.append("// Indices 0..4: Light (GRN, LBL, IBL, ORG, RED); 5..9: Dark (GRN, LBL, IBL, ORG, RED)")
    lines.append(f"static const StripeDitherRow k_stripe_c17[{len(CLINICAL_PAIRS)}][{NUM_ROWS}] = {{")
    for c_idx, (cname, _, _) in enumerate(CLINICAL_PAIRS):
        row_str = ", ".join(f"{{0x{c0:02X},0x{c1:02X},{pat}}}" for c0, c1, pat in ramp_rows[c_idx])
        lines.append(f"  /* {c_idx:2d} {cname} */ {{ {row_str} }},")
    lines.append("};")
    lines.append("")

    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))

    dt = time.perf_counter() - t0
    print(f"Generated {OUT_PATH} in {dt:.2f}s ({os.path.getsize(OUT_PATH)} bytes)")


if __name__ == "__main__":
    main()
