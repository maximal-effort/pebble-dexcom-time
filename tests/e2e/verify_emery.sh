#!/usr/bin/env bash
set -euo pipefail

OUT_DIR="${1:-/tmp/emery_e2e}"
mkdir -p "$OUT_DIR"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"

# Dynamically resolve MessageKeys from package.json (starting at 10000) so key shifts never drift
eval "$(python3 -c '
import json
pkg = json.load(open("package.json"))
for idx, name in enumerate(pkg["pebble"]["messageKeys"]):
    print(f"KEY_{name}={10000 + idx}")
')"

encode_history_hex() {
  python3 -c '
import sys, struct
vals = [int(x) for x in sys.argv[1:]]
assert 6 <= len(vals) <= 72, f"Expected 6..72 bins, got {len(vals)}"
print("".join(struct.pack("<H", v & 0xFFFF).hex() for v in vals))
' "$@"
}

verify_png() {
  local path="$1"
  local check_mode="${2:-basic}"
  if [[ ! -s "$path" ]]; then
    echo "ERROR: Missing or empty screenshot: $path" >&2
    exit 1
  fi
  python3 - "$path" "$check_mode" <<'PY'
import sys, struct, zlib

path, mode = sys.argv[1], sys.argv[2]
with open(path, "rb") as f:
    data = f.read()
assert data[:8] == b"\x89PNG\r\n\x1a\n", f"Invalid PNG header in {path}"
assert len(data) > 1500, f"Screenshot {path} too small ({len(data)} bytes)"

pos = 8
w = h = bit_depth = color_type = 0
palette = None
idat = bytearray()
while pos < len(data):
    length = struct.unpack(">I", data[pos:pos+4])[0]
    ctype = data[pos+4:pos+8]
    chunk = data[pos+8:pos+8+length]
    pos += 12 + length
    if ctype == b"IHDR":
        w, h, bit_depth, color_type = struct.unpack(">IIBB", chunk[:10])
    elif ctype == b"PLTE":
        palette = [tuple(chunk[i:i+3]) for i in range(0, len(chunk), 3)]
    elif ctype == b"IDAT":
        idat.extend(chunk)
    elif ctype == b"IEND":
        break

assert (w, h) == (200, 228), f"Expected 200x228 emery screenshot, got {w}x{h}"
raw = zlib.decompress(bytes(idat))
bpp = {2: 3, 6: 4, 3: 1}[color_type]
stride = w * bpp
pixels = []
prev = bytearray(stride)
idx = 0
for y in range(h):
    ftype = raw[idx]; idx += 1
    row = bytearray(raw[idx:idx+stride]); idx += stride
    if ftype == 1:
        for i in range(bpp, stride): row[i] = (row[i] + row[i-bpp]) & 0xFF
    elif ftype == 2:
        for i in range(stride): row[i] = (row[i] + prev[i]) & 0xFF
    elif ftype == 3:
        for i in range(stride):
            a = row[i-bpp] if i >= bpp else 0
            row[i] = (row[i] + ((a + prev[i]) >> 1)) & 0xFF
    elif ftype == 4:
        for i in range(stride):
            a = row[i-bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i-bpp] if i >= bpp else 0
            p = a + b - c
            pa, pb, pc = abs(p-a), abs(p-b), abs(p-c)
            pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
            row[i] = (row[i] + pr) & 0xFF
    prev = row
    if color_type == 3:
        pixels.append([palette[b] for b in row])
    else:
        pixels.append([(row[i], row[i+1], row[i+2]) for i in range(0, stride, bpp)])

def count_color(x0, y0, x1, y1, pred):
    c = 0
    for yy in range(y0, y1):
        for xx in range(x0, x1):
            if pred(*pixels[yy][xx]):
                c += 1
    return c

# MIP color-profile tolerant dominant-channel predicates
is_white = lambda r,g,b: r >= 235 and g >= 235 and b >= 235
is_black = lambda r,g,b: r <= 45 and g <= 45 and b <= 45
is_red   = lambda r,g,b: (r - g) >= 55 and (r - b) >= 55 and r >= 130 and g <= 145
is_green = lambda r,g,b: (g - r) >= 35 and (g - b) >= 35 and g >= 120
is_blue  = lambda r,g,b: (b - r) >= 35 and b >= 110
is_org   = lambda r,g,b: r >= 180 and g >= 130 and (r - b) >= 55 and (r - g) <= 105
is_warn  = lambda r,g,b: (r - b) >= 40 and r >= 150 and g >= 70 and r > g
is_dark_curve = lambda r,g,b: r <= 55 and g <= 55 and b <= 55

# Emery full-screen sample boxes:
#   bg:     (88, 0, 108, 4)
#   stripe: (2, 63, 20, 97)  (left of 12:48 digits)
#   plot:   (26, 124, 193, 193)
#   batt:   (55, 208, 145, 224)
bg_white = count_color(88, 0, 108, 4, is_white)
bg_black = count_color(88, 0, 108, 4, is_black)
stripe_green = count_color(2, 63, 20, 97, is_green)
stripe_blue  = count_color(2, 63, 20, 97, is_blue)
stripe_org   = count_color(2, 63, 20, 97, is_org)
stripe_red   = count_color(2, 63, 20, 97, is_red)
plot_red     = count_color(26, 124, 193, 193, is_red)
plot_black   = count_color(26, 124, 193, 193, is_dark_curve)
plot_warn    = count_color(40, 130, 165, 190, is_warn)
batt_red     = count_color(55, 208, 145, 224, is_red)
batt_ink_w   = count_color(55, 208, 145, 224, lambda r, g, b: r <= 120 and g <= 120 and b <= 120)

# Emery QV top stripe scan (left edge x=2..20, y=0..68 covers normal, squeeze, and overshoot)
def find_stripe_y(pred):
    return [y for y in range(0, 68) if count_color(2, y, 20, y+1, pred) >= 14]

if mode == "light_setup":
    assert bg_white >= 60, f"Expected light white bg in {path}, got {bg_white}"
    assert stripe_green + stripe_blue + stripe_org + stripe_red == 0, f"Expected NO stripe on SETUP in {path}"
    assert plot_warn >= 15, f"Expected amber/orange SETUP label in {path}, got {plot_warn}"
elif mode == "light_green":
    assert bg_white >= 60 and stripe_green >= 350, f"Expected light green stripe in {path} (bg={bg_white}, g={stripe_green})"
    assert plot_red == 0, f"Expected zero off-chart red pixels in {path}, got {plot_red}"
elif mode == "light_green_recovered":
    assert bg_white >= 60 and stripe_green >= 350, f"Expected recovered light green stripe in {path} (bg={bg_white}, g={stripe_green})"
    assert plot_red == 0, f"Expected zero off-chart red pixels in {path}, got {plot_red}"
    assert batt_ink_w >= 40, f"Expected restored battery indicator in {path}, got {batt_ink_w}"
elif mode == "light_no_bt":
    assert bg_white >= 60 and stripe_green >= 350, f"Expected light green stripe preserved on NO BT in {path} (bg={bg_white}, g={stripe_green})"
    no_bt_red = count_color(120, 155, 196, 198, is_red)
    assert no_bt_red >= 80, f"Expected red NO BT pill in {path}, got {no_bt_red}"
elif mode == "light_green_oob":
    assert bg_white >= 60 and stripe_green >= 350, f"Expected light green stripe in {path} (bg={bg_white}, g={stripe_green})"
    assert plot_red >= 12, f"Expected off-chart red dots (>plot_max) in {path}, got {plot_red}"
elif mode == "light_blue":
    assert bg_white >= 60 and stripe_blue >= 350, f"Expected light blue stripe in {path} (b={stripe_blue})"
elif mode == "light_blue_oob_stale":
    assert bg_white >= 60 and stripe_blue >= 350, f"Expected light intense blue stripe in {path} (b={stripe_blue})"
    assert plot_red >= 30, f"Expected off-chart red dots + red stale age in {path}, got {plot_red}"
elif mode == "light_blue_oob_stale_lowbatt":
    assert bg_white >= 60 and stripe_blue >= 350, f"Expected light intense blue stripe in {path} (b={stripe_blue})"
    assert plot_red >= 30, f"Expected off-chart red dots + red stale age in {path}, got {plot_red}"
    assert batt_red >= 20, f"Expected red 15% battery in {path}, got {batt_red}"
elif mode == "light_nostripe_oob_stale":
    assert bg_white >= 60, f"Expected light white bg in {path}, got {bg_white}"
    assert stripe_green + stripe_blue + stripe_org + stripe_red == 0, f"Expected NO stripe on >=10m expired-trend stale reading in {path}"
    assert plot_red >= 30, f"Expected off-chart red dots + red stale age in {path}, got {plot_red}"
elif mode == "light_org":
    assert bg_white >= 60 and stripe_org >= 350, f"Expected light orange stripe in {path} (o={stripe_org})"
    assert plot_red == 0, f"Expected zero off-chart red pixels in {path}, got {plot_red}"
elif mode == "light_red_oob":
    assert bg_white >= 60 and stripe_red >= 350, f"Expected light red stripe in {path} (r={stripe_red})"
    assert plot_red >= 15, f"Expected off-chart red dots (<60) in {path}, got {plot_red}"
elif mode == "dark_blue":
    assert bg_black >= 60 and stripe_blue >= 350, f"Expected dark blue stripe in {path} (bg={bg_black}, b={stripe_blue})"
elif mode == "dark_blue_oob_stale":
    assert bg_black >= 60 and stripe_blue >= 350, f"Expected dark blue stripe in {path} (bg={bg_black}, b={stripe_blue})"
    assert plot_red >= 30, f"Expected off-chart red dots + red stale age in {path}, got {plot_red}"
elif mode == "dark_green":
    assert bg_black >= 60 and stripe_green >= 350, f"Expected dark green stripe in {path} (bg={bg_black}, g={stripe_green})"
    assert plot_red == 0, f"Expected zero off-chart red pixels in {path}, got {plot_red}"
elif mode == "dark_red_oob":
    assert bg_black >= 60 and stripe_red >= 350, f"Expected dark red stripe in {path} (bg={bg_black}, r={stripe_red})"
    assert plot_red >= 15, f"Expected off-chart red dots in {path}, got {plot_red}"
elif mode == "light_auth_cleared":
    assert bg_white >= 60
    assert stripe_green + stripe_blue + stripe_org + stripe_red == 0, f"Expected NO stripe on AUTH error in {path}"
    assert plot_red >= 20, f"Expected red AUTH label in {path}, got {plot_red}"
    assert plot_black == 0, f"Expected PHI curve cleared on AUTH error in {path}, got {plot_black}"
elif mode == "light_error_preserved":
    assert bg_white >= 60
    assert stripe_green + stripe_blue + stripe_org + stripe_red == 0, f"Expected NO stripe on AUTH/NET error in {path}"
    assert plot_red >= 20, f"Expected red AUTH/NET label in {path}, got {plot_red}"
    assert plot_black >= 15, f"Expected preserved curve in {path}, got {plot_black}"
elif mode == "light_none_cleared":
    assert bg_white >= 60
    assert stripe_green + stripe_blue + stripe_org + stripe_red == 0
    assert plot_red == 0
elif mode == "light_no_plugin_cleared":
    assert bg_white >= 60
    assert stripe_green + stripe_blue + stripe_org + stripe_red == 0, f"Expected NO stripe on NO PLUGIN in {path}"
    assert plot_warn >= 15, f"Expected amber/orange NO PLUGIN label in {path}, got {plot_warn}"
    assert plot_black == 0, f"Expected PHI curve cleared on NO PLUGIN in {path}, got {plot_black}"
elif mode == "dynamic_in_range":
    assert bg_white >= 60 and stripe_green >= 350, f"Expected light green stripe in {path}"
    assert plot_red == 0, f"Expected zero red dots in {path}, got {plot_red}"
    # Target line y=180 at top of plot (y=124..127)
    g_line = count_color(30, 123, 190, 127, is_green)
    assert g_line >= 50, f"Expected green 180 target line near top (y=123..126) in {path}, got {g_line}"
elif mode == "dynamic_mid_200":
    assert bg_white >= 60
    assert plot_red == 0, f"Expected peak 200 NOT capped/red in {path}, got {plot_red}"
    g_line = count_color(30, 130, 190, 134, is_green)
    assert g_line >= 50, f"Expected green 180 target line at y=130..133 in {path}, got {g_line}"
elif mode == "dynamic_mid_220":
    assert bg_white >= 60
    assert plot_red == 0, f"Expected zero red dots in {path}, got {plot_red}"
    g_line = count_color(30, 136, 190, 140, is_green)
    assert g_line >= 50, f"Expected green 180 target line at y=136..139 in {path}, got {g_line}"
elif mode == "dynamic_capped_262":
    assert bg_white >= 60
    assert plot_red >= 12, f"Expected capped red dots (>240) in {path}, got {plot_red}"
    g_line = count_color(30, 141, 190, 146, is_green)
    assert g_line >= 50, f"Expected green 180 target line at y=141..145 in {path}, got {g_line}"
elif mode == "dynamic_off_restored":
    assert bg_white >= 60 and stripe_green >= 350, f"Expected light green stripe in {path}"
    assert plot_red == 0, f"Expected zero red dots in {path}, got {plot_red}"
    g_line = count_color(30, 141, 190, 146, is_green)
    assert g_line >= 50, f"Expected green 180 target line restored to y=141..145 in {path}, got {g_line}"
elif mode == "dyn_min_both_in_range":
    assert bg_white >= 60 and stripe_green >= 350, f"Expected light green stripe in {path}"
    assert plot_red == 0, f"Expected zero red dots in {path}, got {plot_red}"
    g_top = count_color(30, 122, 190, 126, is_green)
    g_bot = count_color(30, 180, 190, 184, is_green)
    assert g_top >= 50, f"Expected green target_max line at top (y=123..124) in {path}, got {g_top}"
    assert g_bot >= 50, f"Expected green target_min line at bottom (y=181..182) in {path}, got {g_bot}"
elif mode == "dyn_min_recovery_43_labeled":
    assert bg_white >= 60 and stripe_green >= 350, f"Expected light green stripe in {path}"
    assert plot_red == 0, f"Expected zero red dots in {path}, got {plot_red}"
    bot_ink = count_color(2, 175, 25, 190, lambda r, g, b: r <= 120 and g <= 120 and b <= 120)
    assert bot_ink >= 20, f"Expected visible bottom '40' Y-axis label in {path}, got {bot_ink} ink px"
elif mode == "dyn_min_mid_dip_73":
    assert bg_white >= 60, f"Expected light white bg in {path}"
    assert plot_red == 0, f"Expected zero red dots in {path}, got {plot_red}"
    g_top = count_color(30, 142, 190, 146, is_green)
    assert g_top >= 50, f"Expected green 180 target line at y=143..144 in {path}, got {g_top}"
elif mode == "dyn_min_off_low_red":
    assert bg_white >= 60, f"Expected light white bg in {path}"
    assert plot_red >= 12, f"Expected off-chart red dots (<plot_min) in {path}, got {plot_red}"
elif mode == "qv_light_no_red":
    assert bg_white >= 60, f"Expected light white top bg in QV {path}, got {bg_white}"
    ys_g = find_stripe_y(is_green)
    ys_r = find_stripe_y(is_red)
    assert len(ys_g) >= 30 or len(ys_r) >= 30, f"Expected non-empty green/red stripe band in QV {path}, got g={len(ys_g)}, r={len(ys_r)}"
    qv_red = count_color(20, 80, 195, 165, is_red)
    assert qv_red == 0, f"Expected zero off-chart red dots in QV {path}, got {qv_red}"
elif mode == "light_no_red":
    assert bg_white >= 60, f"Expected light white bg in {path}, got {bg_white}"
    assert plot_red == 0, f"Expected zero off-chart red pixels in {path}, got {plot_red}"
elif mode == "qv_light_green":
    ys = find_stripe_y(is_green)
    assert len(ys) >= 30, f"Expected compacted green stripe band in QV {path}, got rows {len(ys)} ({ys[:5]}..{ys[-5:]})"
    assert ys[0] <= 26, f"Expected QV stripe compacted upward (<=26), got y={ys[0]}"
elif mode == "qv_dark_blue":
    ys = find_stripe_y(is_blue)
    assert len(ys) >= 30, f"Expected compacted dark blue stripe band in QV {path}, got rows {len(ys)}"
    assert ys[0] <= 26, f"Expected QV stripe compacted upward (<=26), got y={ys[0]}"
elif mode == "qv_blue_stale":
    ys = find_stripe_y(is_blue)
    qv_top_red = count_color(10, 65, 198, 115, is_red)
    qv_pill_red = count_color(95, 115, 198, 165, is_red)
    assert len(ys) >= 30, f"Expected compacted blue stripe band in QV {path}, got rows {len(ys)}"
    assert qv_top_red >= 60, f"Expected red off-chart dots in QV {path}, got {qv_top_red}"
    assert qv_pill_red >= 220, f"Expected red NO BT + age pill in QV {path}, got {qv_pill_red}"
elif mode == "qv_xlarge_blue":
    ys = find_stripe_y(is_blue)
    qv_red = count_color(10, 42, 198, 170, is_red)
    assert len(ys) >= 30, f"Expected compacted blue stripe band in QV x-large {path}, got rows {len(ys)}"
    assert qv_red >= 15, f"Expected red off-chart dots in QV x-large {path}, got {qv_red}"
elif mode == "qv_error_setup":
    gs = find_stripe_y(is_green)
    bs = find_stripe_y(is_blue)
    rs = find_stripe_y(is_red)
    os_ = find_stripe_y(is_org)
    qv_warn = count_color(20, 42, 185, 165, is_warn)
    assert len(gs) + len(bs) + len(rs) + len(os_) == 0, f"Expected NO stripe on QV PLUGIN ERR/SETUP in {path}"
    assert qv_warn >= 15, f"Expected amber/orange status label in QV {path}, got {qv_warn}"

extra = ""
if mode.startswith("qv_"):
    g_rows = find_stripe_y(is_green)
    b_rows = find_stripe_y(is_blue)
    if g_rows:
        extra = f", green_y={g_rows[0]}..{g_rows[-1]}"
    elif b_rows:
        extra = f", blue_y={b_rows[0]}..{b_rows[-1]}"
print(f"[OK] Verified {path} ({len(data)} bytes, mode={mode}{extra})")
PY
}

DEXCOM_PLUGIN_PBW="${DEXCOM_PLUGIN_PBW:-$REPO_ROOT/../pebble-dexcom-plugin/build/pebble-dexcom-plugin.pbw}"

echo "=== 1. Building watchface, killing stale emulator, wiping, co-installing Dexcom plugin + Dexcom Time (emery) ==="
if [[ ! -f "$DEXCOM_PLUGIN_PBW" ]]; then
  echo "ERROR: Missing plugin PBW: $DEXCOM_PLUGIN_PBW" >&2
  exit 1
fi
if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
  pebble build
fi
pebble kill || true
sleep 1
pebble wipe || true
echo "--- Co-installing Pebble Dexcom Plugin before Dexcom Time ---"
pebble install --emulator emery "$DEXCOM_PLUGIN_PBW"
PLUGINS_LIST="$(pebble plugins list --emulator emery 2>&1 || true)"
echo "$PLUGINS_LIST"
if ! echo "$PLUGINS_LIST" | grep -qi "Pebble Dexcom Plugin" || ! echo "$PLUGINS_LIST" | grep -qi "health/glucose"; then
  echo "ERROR: Expected Pebble Dexcom Plugin (health/glucose) in pebble plugins list output" >&2
  exit 1
fi
if ! echo "$PLUGINS_LIST" | grep -qi "Weather" || ! echo "$PLUGINS_LIST" | grep -qi "weather/location"; then
  echo "ERROR: Expected built-in Weather (weather/location) in pebble plugins list output" >&2
  exit 1
fi

LOG_FILE="$OUT_DIR/startup.log"
: > "$LOG_FILE"
PYTHONUNBUFFERED=1 stdbuf -oL -eL pebble install --emulator emery --logs > "$LOG_FILE" 2>&1 &
INST_PID=$!
for _ in $(seq 1 50); do
  if ! kill -0 "$INST_PID" 2>/dev/null; then
    break
  fi
  if grep -q "PebbleKit JS ready!" "$LOG_FILE" 2>/dev/null; then
    sleep 5
    break
  fi
  sleep 0.5
done
if kill -0 "$INST_PID" 2>/dev/null; then
  kill -TERM "$INST_PID" 2>/dev/null || true
  wait "$INST_PID" 2>/dev/null || true
fi
cat "$LOG_FILE" || true

if ! grep -q "App install succeeded" "$LOG_FILE"; then
  echo "ERROR: App install did not succeed" >&2
  exit 1
fi
if grep -qiE "Message dropped|Outbox send failed|Inbox dropped|Outbox failed|HARD FAULT|CRASH" "$LOG_FILE"; then
  echo "ERROR: Critical error detected in startup logs" >&2
  exit 1
fi

REQ_COUNT=$(grep -c "PKJS REQUEST_DATA:" "$LOG_FILE" || true)
if [[ "$REQ_COUNT" -gt 0 ]]; then
  echo "ERROR: Unexpected startup watch REQUEST_DATA burst ($REQ_COUNT occurrences)" >&2
  exit 1
fi

echo "=== 2. Scenarios: Light Theme (Setup + 5 clinical states) ==="
pebble emu-time-format --emulator emery --format 24h
pebble emu-battery --emulator emery --percent 98
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/00_startup_setup.png"
verify_png "$OUT_DIR/00_startup_setup.png" "light_setup"

NOW="$(date +%s)"
HIST_133=$(encode_history_hex \
  102 106 112 120 130 142 154 164 \
  172 178 180 178 174 166 158 150 \
  142 138 135 134 133 133 133 133)

pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_PLOT_MIN}=60 \
  ${KEY_CGM_TARGET_MIN}=80 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_WEATHER_TEMP}=11 \
  ${KEY_WEATHER_ICON}=2 \
  ${KEY_WEATHER_MAX_TEMP}=11 \
  ${KEY_WEATHER_MIN_TEMP}=5 \
  ${KEY_WEATHER_IS_DAY}=1 \
  ${KEY_WEATHER_STATUS}=0 \
  ${KEY_DEXCOM_VALUE}=133 \
  ${KEY_DEXCOM_TREND}=4 \
  ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) \
  ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/01_light_green_133.png"
verify_png "$OUT_DIR/01_light_green_133.png" "light_green"

NOW="$(date +%s)"
HIST_148=$(encode_history_hex \
  106 102 98 95 93 94 96 100 \
  104 108 112 116 120 124 127 130 \
  133 136 138 140 142 144 146 148)
pebble emu-battery --emulator emery --percent 82
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=148 ${KEY_DEXCOM_TREND}=2 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_148"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/02_light_lblue_148.png"
verify_png "$OUT_DIR/02_light_lblue_148.png" "light_blue"

NOW="$(date +%s)"
HIST_262=$(encode_history_hex \
  90 96 104 116 128 142 156 170 \
  182 192 200 208 214 220 228 236 \
  244 250 256 260 262 262 65535 65535)
pebble emu-battery --emulator emery --percent 15
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=262 ${KEY_DEXCOM_TREND}=3 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 500)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_262"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/03_light_iblue_262_stale.png"
verify_png "$OUT_DIR/03_light_iblue_262_stale.png" "light_blue_oob_stale_lowbatt"

NOW="$(date +%s)"
HIST_108=$(encode_history_hex \
  168 166 162 158 154 150 146 143 \
  140 138 135 132 130 127 125 122 \
  120 118 116 114 112 110 109 108)
pebble emu-battery --emulator emery --percent 64
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=108 ${KEY_DEXCOM_TREND}=6 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_108"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/04_light_orange_108.png"
verify_png "$OUT_DIR/04_light_orange_108.png" "light_org"

NOW="$(date +%s)"
HIST_56=$(encode_history_hex \
  155 152 147 141 134 126 118 111 \
  104 98 92 87 82 78 74 70 \
  67 64 62 60 58 57 56 56)
pebble emu-battery --emulator emery --percent 45
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=56 ${KEY_DEXCOM_TREND}=7 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_56"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/05_light_red_56.png"
verify_png "$OUT_DIR/05_light_red_56.png" "light_red_oob"

echo "=== 3. Scenarios: Dark Theme (manual + scheduled relative to host hour) ==="
NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=1 \
  ${KEY_DEXCOM_VALUE}=262 ${KEY_DEXCOM_TREND}=3 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 500)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_262"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/06_dark_iblue_262_stale.png"
verify_png "$OUT_DIR/06_dark_iblue_262_stale.png" "dark_blue_oob_stale"

NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/07_dark_green_133.png"
verify_png "$OUT_DIR/07_dark_green_133.png" "dark_green"

NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=56 ${KEY_DEXCOM_TREND}=7 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_56"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/08_dark_red_56.png"
verify_png "$OUT_DIR/08_dark_red_56.png" "dark_red_oob"

# Scheduled Dark mode relative to host hour (no emu-set-time on QEMU 10 emery)
HOST_HR="$(date +%-H)"
DARK_START=$(( (HOST_HR + 23) % 24 ))
DARK_END=$(( (HOST_HR + 2) % 24 ))
NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=2 \
  ${KEY_THEME_DARK_START}=${DARK_START} \
  ${KEY_THEME_DARK_END}=${DARK_END} \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/08b_sched_dark_green_133.png"
verify_png "$OUT_DIR/08b_sched_dark_green_133.png" "dark_green"

# Flip schedule outside host hour -> Light
LIGHT_START=$(( (HOST_HR + 2) % 24 ))
LIGHT_END=$(( (HOST_HR + 4) % 24 ))
NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=2 \
  ${KEY_THEME_DARK_START}=${LIGHT_START} \
  ${KEY_THEME_DARK_END}=${LIGHT_END} \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/08c_sched_light_green_133.png"
verify_png "$OUT_DIR/08c_sched_light_green_133.png" "light_green"

echo "=== 4. Scenarios: Custom 3h window + wide weather + charging + overlap + dynamic max ==="
pebble emu-time-format --emulator emery --format 12h
pebble emu-battery --emulator emery --percent 100 --charging
NOW="$(date +%s)"
HIST_3H=$(encode_history_hex \
  75 82 90 98 105 115 128 142 156 170 185 200 \
  215 228 235 225 210 192 175 160 148 136 128 122 \
  118 115 112 114 118 120 122 124 125 124 125 125)
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_PLOT_MIN}=55 ${KEY_CGM_TARGET_MIN}=70 ${KEY_CGM_TARGET_MAX}=140 ${KEY_CGM_PLOT_MAX}=220 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=180 \
  ${KEY_WEATHER_TEMP}=100 ${KEY_WEATHER_ICON}=2 ${KEY_WEATHER_MAX_TEMP}=105 ${KEY_WEATHER_MIN_TEMP}=82 ${KEY_WEATHER_IS_DAY}=0 ${KEY_WEATHER_STATUS}=0 \
  ${KEY_DEXCOM_VALUE}=125 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_3H"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/09_custom_3h_wide_weather.png"
verify_png "$OUT_DIR/09_custom_3h_wide_weather.png" "light_green_oob"

NOW="$(date +%s)"
HIST_OVERLAP=$(encode_history_hex \
  110 100 90 80 72 68 74 82 \
  96 112 128 144 160 176 188 198 \
  192 178 162 148 136 130 128 126)
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_PLOT_MIN}=80 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=180 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_DEXCOM_VALUE}=126 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_OVERLAP"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/09b_overlap_bounds_80_180.png"
verify_png "$OUT_DIR/09b_overlap_bounds_80_180.png" "light_green_oob"

NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/09c_dynamic_in_range_180.png"
verify_png "$OUT_DIR/09c_dynamic_in_range_180.png" "dynamic_in_range"

NOW="$(date +%s)"
HIST_DYN_200=$(encode_history_hex \
  110 116 124 134 144 154 164 174 \
  182 188 194 198 200 200 199 197 \
  195 194 193 192 192 192 192 192)
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=192 ${KEY_DEXCOM_TREND}=5 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_200"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/09d_dynamic_mid_200_not_red.png"
verify_png "$OUT_DIR/09d_dynamic_mid_200_not_red.png" "dynamic_mid_200"

NOW="$(date +%s)"
HIST_DYN_220=$(encode_history_hex \
  114 120 128 138 148 158 170 180 \
  190 198 206 212 214 214 212 208 \
  205 202 200 198 197 196 196 196)
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=196 ${KEY_DEXCOM_TREND}=5 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_220"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/09e_dynamic_mid_220.png"
verify_png "$OUT_DIR/09e_dynamic_mid_220.png" "dynamic_mid_220"

NOW="$(date +%s)"
HIST_DYN_262=$(encode_history_hex \
  90 96 104 116 128 142 156 170 \
  182 192 200 208 214 220 228 236 \
  244 250 256 260 262 262 262 262)
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=262 ${KEY_DEXCOM_TREND}=3 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_262"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/09f_dynamic_capped_262_red.png"
verify_png "$OUT_DIR/09f_dynamic_capped_262_red.png" "dynamic_capped_262"

NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/09g_dynamic_off_restored_240.png"
verify_png "$OUT_DIR/09g_dynamic_off_restored_240.png" "dynamic_off_restored"

echo "=== 5. Scenarios: HIGH DoubleUp & LOW DoubleDown + negative snow ==="
pebble emu-battery --emulator emery --percent 75
NOW="$(date +%s)"
HIST_HIGH=$(encode_history_hex \
  180 188 196 205 215 225 236 248 \
  260 272 284 296 310 325 340 355 \
  370 385 398 408 415 418 420 420)
pebble send-app-message --emulator emery --int \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_DEXCOM_VALUE}=420 ${KEY_DEXCOM_TREND}=1 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_HIGH"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/10a_high_dblup.png"
verify_png "$OUT_DIR/10a_high_dblup.png" "light_blue"

NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_WEATHER_TEMP}=-11 ${KEY_WEATHER_ICON}=71 ${KEY_WEATHER_MAX_TEMP}=-2 ${KEY_WEATHER_MIN_TEMP}=-16 ${KEY_WEATHER_IS_DAY}=0 ${KEY_WEATHER_STATUS}=0 \
  ${KEY_DEXCOM_VALUE}=35 ${KEY_DEXCOM_TREND}=7 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_56"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/10b_low_neg_snow.png"
verify_png "$OUT_DIR/10b_low_neg_snow.png" "light_red_oob"

echo "=== 6. Scenarios: mmol/L Dual-Unit Mode ==="
pebble emu-time-format --emulator emery --format 24h
pebble emu-battery --emulator emery --percent 88

# 11a: Default centered decimal 60/80/180/240 (13.3 / 10 / 4.4), 117 mg/dL -> 6.5 flat
NOW="$(date +%s)"
HIST_MMOL_MID=$(encode_history_hex \
  96 99 102 106 112 118 124 130 \
  136 142 146 144 138 132 128 124 \
  121 119 118 117 117 117 117 117)
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=1 \
  ${KEY_CGM_PLOT_MIN}=60 \
  ${KEY_CGM_TARGET_MIN}=80 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_WEATHER_TEMP}=11 \
  ${KEY_WEATHER_ICON}=2 \
  ${KEY_WEATHER_MAX_TEMP}=14 \
  ${KEY_WEATHER_MIN_TEMP}=6 \
  ${KEY_WEATHER_IS_DAY}=1 \
  ${KEY_WEATHER_STATUS}=0 \
  ${KEY_DEXCOM_VALUE}=117 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_MID"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/11a_mmol_dec_6_5.png"
verify_png "$OUT_DIR/11a_mmol_dec_6_5.png" "light_green"

# 11b: Centered decimal 14.5 FortyFiveUp stale 8M (261 mg/dL)
NOW="$(date +%s)"
HIST_MMOL_261=$(encode_history_hex \
  110 116 126 138 150 162 174 186 \
  196 206 214 222 230 236 242 248 \
  252 256 258 260 261 261 65535 65535)
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_DEXCOM_VALUE}=261 ${KEY_DEXCOM_TREND}=3 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 480)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_261"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/11b_mmol_dec_14_5_stale8m.png"
verify_png "$OUT_DIR/11b_mmol_dec_14_5_stale8m.png" "light_blue_oob_stale"

# 11c: Centered decimal 21.5 DoubleUp stale 12M (388 mg/dL)
NOW="$(date +%s)"
HIST_MMOL_388_STALE12=$(encode_history_hex \
  170 182 195 210 226 242 258 274 \
  290 306 320 334 348 360 370 378 \
  384 386 388 388 388 65535 65535 65535)
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_DEXCOM_VALUE}=388 ${KEY_DEXCOM_TREND}=1 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 720)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_388_STALE12"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/11c_mmol_dec_21_5_stale12m.png"
verify_png "$OUT_DIR/11c_mmol_dec_21_5_stale12m.png" "light_nostripe_oob_stale"

# 11d: Integer 14/10/4 outside-left (54/72/180/252), 12.4 SingleUp Dark (223 mg/dL)
NOW="$(date +%s)"
HIST_MMOL_HIGH=$(encode_history_hex \
  126 132 138 146 154 162 170 176 \
  182 188 192 196 200 204 208 212 \
  214 216 218 220 221 222 223 223)
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=1 \
  ${KEY_CGM_PLOT_MIN}=54 \
  ${KEY_CGM_TARGET_MIN}=72 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=252 \
  ${KEY_DEXCOM_VALUE}=223 ${KEY_DEXCOM_TREND}=2 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_HIGH"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/11d_mmol_int_dark_12_4.png"
verify_png "$OUT_DIR/11d_mmol_int_dark_12_4.png" "dark_blue"

# 11e: Integer 14/10/4 outside-left, HIGH DoubleUp (420 mg/dL)
NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_DEXCOM_VALUE}=420 ${KEY_DEXCOM_TREND}=1 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_HIGH"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/11e_mmol_int_high_dblup.png"
verify_png "$OUT_DIR/11e_mmol_int_high_dblup.png" "light_blue"

echo "=== 6b. Scenarios: Dynamic Min Y-Axis (Auto-Scale Min) ==="
NOW="$(date +%s)"
HIST_DYN_IN_RANGE=$(encode_history_hex \
  102 106 112 118 124 130 136 140 \
  142 140 136 130 124 118 112 106 \
  100 98 100 104 109 113 116 118)
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=118 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_IN_RANGE"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/11f_dyn_min_mgdl_both_in_range.png"
verify_png "$OUT_DIR/11f_dyn_min_mgdl_both_in_range.png" "dyn_min_both_in_range"

NOW="$(date +%s)"
HIST_DYN_REC_43=$(encode_history_hex \
  112 106 98 88 76 64 54 47 \
  43 44 48 55 64 74 84 92 \
  98 102 104 105 105 105 105 105)
pebble send-app-message --emulator emery --int \
  ${KEY_CGM_PLOT_MIN}=40 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=105 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_REC_43"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/11g_dyn_min_mgdl_recovery_43_labeled.png"
verify_png "$OUT_DIR/11g_dyn_min_mgdl_recovery_43_labeled.png" "dyn_min_recovery_43_labeled"

NOW="$(date +%s)"
HIST_DYN_DIP_73=$(encode_history_hex \
  132 128 124 120 116 112 108 104 \
  100 96 92 88 85 82 80 78 \
  77 76 75 74 74 73 73 73)
pebble send-app-message --emulator emery --int \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_DEXCOM_VALUE}=73 ${KEY_DEXCOM_TREND}=6 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_DIP_73"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/11h_dyn_min_mgdl_mid_dip_73_max_off.png"
verify_png "$OUT_DIR/11h_dyn_min_mgdl_mid_dip_73_max_off.png" "dyn_min_mid_dip_73"

NOW="$(date +%s)"
HIST_DYN_OFF_LOW_54=$(encode_history_hex \
  124 120 116 112 108 104 100 96 \
  92 88 84 80 76 72 69 66 \
  63 61 59 58 57 56 55 54)
pebble send-app-message --emulator emery --int \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=54 ${KEY_DEXCOM_TREND}=7 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_OFF_LOW_54"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/11i_dyn_min_mgdl_off_chart_low_54_red.png"
verify_png "$OUT_DIR/11i_dyn_min_mgdl_off_chart_low_54_red.png" "dyn_min_off_low_red"

NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_CGM_GLUCOSE_UNIT}=1 \
  ${KEY_CGM_PLOT_MIN}=54 ${KEY_CGM_TARGET_MIN}=72 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=252 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=117 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_IN_RANGE"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/11j_dyn_min_mmol_both_in_range.png"
verify_png "$OUT_DIR/11j_dyn_min_mmol_both_in_range.png" "dyn_min_both_in_range"

NOW="$(date +%s)"
HIST_DYN_MMOL_34=$(encode_history_hex \
  112 108 104 99 94 89 84 80 \
  76 72 69 66 64 62 61 61 \
  62 62 63 63 63 63 63 63)
pebble send-app-message --emulator emery --int \
  ${KEY_CGM_GLUCOSE_UNIT}=1 \
  ${KEY_CGM_PLOT_MIN}=40 ${KEY_CGM_TARGET_MIN}=72 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=252 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=63 ${KEY_DEXCOM_TREND}=5 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_MMOL_34"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/11k_dyn_min_mmol_dip_3_4.png"
verify_png "$OUT_DIR/11k_dyn_min_mmol_dip_3_4.png" "light_no_red"

NOW="$(date +%s)"
HIST_DYN_MMOL_LOW_SENT=$(encode_history_hex \
  118 112 106 100 94 88 82 76 \
  70 66 62 58 55 52 49 47 \
  45 43 42 41 40 39 39 39)
pebble send-app-message --emulator emery --int \
  ${KEY_CGM_GLUCOSE_UNIT}=1 \
  ${KEY_CGM_PLOT_MIN}=54 ${KEY_CGM_TARGET_MIN}=72 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=252 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=39 ${KEY_DEXCOM_TREND}=7 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_MMOL_LOW_SENT"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/11l_dyn_min_mmol_low_sentinel_red.png"
verify_png "$OUT_DIR/11l_dyn_min_mmol_low_sentinel_red.png" "dyn_min_off_low_red"

echo "=== 7. Scenarios: Semantic error states (AUTH / NET / NONE / NO PLUGIN) ==="
NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=0 \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_CGM_PLOT_MIN}=60 \
  ${KEY_CGM_TARGET_MIN}=80 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_WEATHER_TEMP}=11 ${KEY_WEATHER_ICON}=0 ${KEY_WEATHER_MAX_TEMP}=15 ${KEY_WEATHER_MIN_TEMP}=5 ${KEY_WEATHER_IS_DAY}=1 ${KEY_WEATHER_STATUS}=0 \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble send-app-message --emulator emery --int ${KEY_DEXCOM_STATUS}=3
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/12a_error_auth.png"
verify_png "$OUT_DIR/12a_error_auth.png" "light_auth_cleared"

NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble send-app-message --emulator emery --int ${KEY_DEXCOM_STATUS}=4
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/12b_error_net.png"
verify_png "$OUT_DIR/12b_error_net.png" "light_error_preserved"

pebble send-app-message --emulator emery --int ${KEY_DEXCOM_STATUS}=5
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/12c_error_none.png"
verify_png "$OUT_DIR/12c_error_none.png" "light_none_cleared"

NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble send-app-message --emulator emery --int ${KEY_DEXCOM_STATUS}=6
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/12d_error_no_plugin.png"
verify_png "$OUT_DIR/12d_error_no_plugin.png" "light_no_plugin_cleared"

echo "=== 8. Scenarios: Real 1-bin delta shift (~7.3px/bin) + BT disconnect & reconnect ==="
NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 300)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble send-app-message --emulator emery --int \
  ${KEY_DEXCOM_VALUE}=140 ${KEY_DEXCOM_TREND}=3 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 10)) ${KEY_DEXCOM_STATUS}=0
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/13_delta_update.png"
verify_png "$OUT_DIR/13_delta_update.png" "light_green"

python3 - "$OUT_DIR/01_light_green_133.png" "$OUT_DIR/13_delta_update.png" <<'PY'
import sys, struct, zlib
def dark_x_centroid(path):
    data = open(path, "rb").read(); pos, idat = 8, bytearray()
    while pos < len(data):
        l = struct.unpack(">I", data[pos:pos+4])[0]; t = data[pos+4:pos+8]; c = data[pos+8:pos+8+l]; pos += 12 + l
        if t == b"IHDR": w, h, bd, ct = struct.unpack(">IIBB", c[:10])
        elif t == b"IDAT": idat.extend(c)
    raw = zlib.decompress(bytes(idat)); bpp = {2:3,6:4}[ct]; s = w*bpp
    prev = bytearray(s); idx = 0; xs = []
    for y in range(h):
        ft = raw[idx]; idx += 1; row = bytearray(raw[idx:idx+s]); idx += s
        if ft == 1:
            for i in range(bpp,s): row[i] = (row[i]+row[i-bpp])&255
        elif ft == 2:
            for i in range(s): row[i] = (row[i]+prev[i])&255
        elif ft == 3:
            for i in range(s): a = row[i-bpp] if i>=bpp else 0; row[i]=(row[i]+((a+prev[i])>>1))&255
        elif ft == 4:
            for i in range(s):
                a = row[i-bpp] if i>=bpp else 0; b = prev[i]; c2 = prev[i-bpp] if i>=bpp else 0
                p2 = a+b-c2; pa,pb,pc = abs(p2-a),abs(p2-b),abs(p2-c2)
                pr = a if (pa<=pb and pa<=pc) else (b if pb<=pc else c2)
                row[i]=(row[i]+pr)&255
        prev = row
        # Sample peak around bins 6..13 (y=141..152; green 180 line excluded by dark-pixel test)
        if 141 <= y <= 152:
            for x in range(50, 130):
                r, g, b = row[x*bpp], row[x*bpp+1], row[x*bpp+2]
                if r <= 40 and g <= 40 and b <= 40:
                    xs.append(x)
    assert xs, f"No curve pixels found in upper peak region of {path}"
    return sum(xs) / len(xs)

c1 = dark_x_centroid(sys.argv[1])
c2 = dark_x_centroid(sys.argv[2])
shift_px = c1 - c2
assert 3.0 <= shift_px <= 11.0, f"Expected ~7.3px leftward 1-bin delta shift (168/23 px), got {shift_px:.2f}px (c1={c1:.2f}, c2={c2:.2f})"
print(f"[OK] Verified real 1-bin delta curve shift: -{shift_px:.2f}px (peak centroid {c1:.2f} -> {c2:.2f})")
PY

pebble emu-bt-connection --emulator emery --connected no
BT_DISC_OK=0
for _ in 1 2 3 4 5 6; do
  sleep 10
  pebble screenshot --emulator emery --no-open "$OUT_DIR/14a_bt_disconnected.png"
  if verify_png "$OUT_DIR/14a_bt_disconnected.png" "light_no_bt" 2>/dev/null; then
    BT_DISC_OK=1
    break
  fi
done
if [[ "$BT_DISC_OK" -ne 1 ]]; then
  verify_png "$OUT_DIR/14a_bt_disconnected.png" "light_no_bt"
fi
pebble emu-bt-connection --emulator emery --connected yes
sleep 3
pebble screenshot --emulator emery --no-open "$OUT_DIR/14b_bt_reconnected.png"
verify_png "$OUT_DIR/14b_bt_reconnected.png" "light_green"

echo "=== 9. Scenarios: Timeline Quick View (Light, Dark, mmol stale+NO BT, x-large HIGH, Error, Recovery) ==="
pebble emu-time-format --emulator emery --format 24h
pebble emu-battery --emulator emery --percent 86
NOW="$(date +%s)"
HIST_118=$(encode_history_hex \
  100 102 104 108 112 116 120 124 \
  128 132 130 128 126 124 122 120 \
  119 118 118 118 118 118 118 118)
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_MIN}=60 \
  ${KEY_CGM_TARGET_MIN}=80 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_DEXCOM_VALUE}=118 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_118"
sleep 1

pebble emu-set-timeline-quick-view --emulator emery on
sleep 2
pebble screenshot --emulator emery --no-open "$OUT_DIR/15a_qv_light_118.png"
verify_png "$OUT_DIR/15a_qv_light_118.png" "qv_light_green"

# 15b: Dark 224 SingleUp
NOW="$(date +%s)"
HIST_224=$(encode_history_hex \
  126 132 138 146 154 162 170 176 \
  182 188 192 196 200 204 208 212 \
  214 216 218 220 221 222 224 224)
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=1 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_MIN}=60 \
  ${KEY_CGM_TARGET_MIN}=80 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_DEXCOM_VALUE}=224 ${KEY_DEXCOM_TREND}=2 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_224"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/15b_qv_dark_224.png"
verify_png "$OUT_DIR/15b_qv_dark_224.png" "qv_dark_blue"

# 15c: mmol/L 21.5 dbl-up + NO BT 7M (stale timestamp NOW-420, <600s trend TTL)
NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=1 \
  ${KEY_CGM_PLOT_MIN}=54 \
  ${KEY_CGM_TARGET_MIN}=72 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=252 \
  ${KEY_DEXCOM_VALUE}=388 ${KEY_DEXCOM_TREND}=1 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 420)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_388_STALE12"
sleep 1
pebble emu-bt-connection --emulator emery --connected no
QV_BT_OK=0
for _ in 1 2 3 4 5 6; do
  sleep 10
  pebble screenshot --emulator emery --no-open "$OUT_DIR/15c_qv_mmol_215_stale.png"
  if verify_png "$OUT_DIR/15c_qv_mmol_215_stale.png" "qv_blue_stale" 2>/dev/null; then
    QV_BT_OK=1
    break
  fi
done
if [[ "$QV_BT_OK" -ne 1 ]]; then
  verify_png "$OUT_DIR/15c_qv_mmol_215_stale.png" "qv_blue_stale"
fi
pebble emu-bt-connection --emulator emery --connected yes
sleep 2

# 15d: x-large content size + HIGH dbl-up
# Note: Pebble OS QEMU emu-set-content-size exits the watchface to the Main Menu (Watchfaces / Dexcom Time).
pebble emu-set-content-size --emulator emery x-large
sleep 1
pebble emu-button --emulator emery click select
sleep 1
pebble emu-button --emulator emery click select
sleep 2
pebble emu-set-timeline-quick-view --emulator emery on
sleep 1
NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_MIN}=60 \
  ${KEY_CGM_TARGET_MIN}=80 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_DEXCOM_VALUE}=420 ${KEY_DEXCOM_TREND}=1 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_HIGH"
sleep 2
pebble screenshot --emulator emery --no-open "$OUT_DIR/15d_qv_xlarge_high.png"
verify_png "$OUT_DIR/15d_qv_xlarge_high.png" "qv_xlarge_blue"
pebble emu-set-content-size --emulator emery medium
sleep 1
pebble emu-button --emulator emery click select
sleep 1
pebble emu-button --emulator emery click select
sleep 2
pebble emu-set-timeline-quick-view --emulator emery on
sleep 1

# 15e: PLUGIN ERR / SETUP in QV
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_DEXCOM_STATUS}=2
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/15e_qv_error_setup.png"
verify_png "$OUT_DIR/15e_qv_error_setup.png" "qv_error_setup"

# 15g: Dynamic Min ON in QV (both in-range, eff=[80,180])
NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=118 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_IN_RANGE"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/15g_dyn_min_qv_both_in_range.png"
verify_png "$OUT_DIR/15g_dyn_min_qv_both_in_range.png" "qv_light_no_red"

# 15h: Dynamic Min ON, Max OFF in QV (60/80/180/340, dip ending 73 SingleDown -> eff=[70,340], share_min==true railroad case)
NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=340 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_DEXCOM_VALUE}=73 ${KEY_DEXCOM_TREND}=6 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_DIP_73"
sleep 1
pebble screenshot --emulator emery --no-open "$OUT_DIR/15h_dyn_min_qv_dip_73_railroad_case.png"
verify_png "$OUT_DIR/15h_dyn_min_qv_dip_73_railroad_case.png" "qv_light_no_red"

# 15f: qv_off recovery -> full-screen Light 118 -> green stripe + battery restored (reset DYNAMIC_MIN=0, DYNAMIC_MAX=0)
NOW="$(date +%s)"
pebble send-app-message --emulator emery --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=0 ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_CGM_PLOT_MIN}=60 \
  ${KEY_CGM_TARGET_MIN}=80 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_DEXCOM_VALUE}=118 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_118"
pebble emu-set-timeline-quick-view --emulator emery off
sleep 2
pebble screenshot --emulator emery --no-open "$OUT_DIR/15f_qv_off_recovered.png"
verify_png "$OUT_DIR/15f_qv_off_recovered.png" "light_green_recovered"

pebble kill || true
echo "=== All Emery E2E checks & screenshots completed in $OUT_DIR ==="
ls -lh "$OUT_DIR"
