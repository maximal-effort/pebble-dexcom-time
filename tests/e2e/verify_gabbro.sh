#!/usr/bin/env bash
set -euo pipefail

OUT_DIR="${1:-/tmp/gabbro_e2e}"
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
assert len(data) > 2000, f"Screenshot {path} too small ({len(data)} bytes)"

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

assert (w, h) == (260, 260), f"Expected 260x260 gabbro screenshot, got {w}x{h}"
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

# MIP color-profile tolerant dominant-channel predicates (SDK 4.44 gabbro screenshots)
is_white = lambda r,g,b: r >= 235 and g >= 235 and b >= 235
is_black = lambda r,g,b: r <= 45 and g <= 45 and b <= 45
is_red   = lambda r,g,b: (r - g) >= 55 and (r - b) >= 55 and r >= 130 and g <= 145
is_green = lambda r,g,b: (g - r) >= 35 and (g - b) >= 35 and g >= 120
is_blue  = lambda r,g,b: (b - r) >= 35 and b >= 110
is_org   = lambda r,g,b: r >= 180 and g >= 130 and (r - b) >= 55 and (r - g) <= 105
is_warn  = lambda r,g,b: (r - b) >= 40 and r >= 150 and g >= 70 and r > g
is_dark_curve = lambda r,g,b: r <= 55 and g <= 55 and b <= 55

# Stripe core region (x=10..45, y=80..112), plot interior (x=38..222, y=138..211), bg corner (130, 12)
bg_white = count_color(120, 8, 140, 18, is_white)
bg_black = count_color(120, 8, 140, 18, is_black)
stripe_green = count_color(10, 80, 45, 112, is_green)
stripe_blue  = count_color(10, 80, 45, 112, is_blue)
stripe_org   = count_color(10, 80, 45, 112, is_org)
stripe_red   = count_color(10, 80, 45, 112, is_red)
plot_red     = count_color(38, 136, 223, 214, is_red)
plot_black   = count_color(40, 140, 220, 209, is_dark_curve)
plot_warn    = count_color(80, 145, 195, 205, is_warn)
batt_red     = count_color(85, 236, 175, 256, is_red)

if mode == "light_setup":
    assert bg_white >= 150, f"Expected light white bg in {path}, got {bg_white}"
    assert stripe_green + stripe_blue + stripe_org + stripe_red == 0, f"Expected NO stripe on SETUP in {path}"
    assert plot_warn >= 15, f"Expected amber/orange SETUP label in {path}, got {plot_warn}"
elif mode == "light_green":
    assert bg_white >= 150 and stripe_green >= 500, f"Expected light green stripe in {path} (bg={bg_white}, g={stripe_green})"
    assert plot_red == 0, f"Expected zero off-chart red pixels in {path}, got {plot_red}"
elif mode == "light_no_bt":
    assert bg_white >= 150 and stripe_green >= 500, f"Expected light green stripe preserved on NO BT in {path} (bg={bg_white}, g={stripe_green})"
    no_bt_red = count_color(160, 180, 225, 215, is_red)
    assert no_bt_red >= 100, f"Expected red NO BT pill in {path}, got {no_bt_red}"
elif mode == "light_green_oob":
    assert bg_white >= 150 and stripe_green >= 500, f"Expected light green stripe in {path} (bg={bg_white}, g={stripe_green})"
    assert plot_red >= 15, f"Expected off-chart red dots (>plot_max) in {path}, got {plot_red}"
elif mode == "light_blue":
    assert bg_white >= 150 and stripe_blue >= 500, f"Expected light blue stripe in {path} (b={stripe_blue})"
elif mode == "light_blue_oob_stale_lowbatt":
    assert bg_white >= 150 and stripe_blue >= 500, f"Expected light intense blue stripe in {path}"
    assert plot_red >= 40, f"Expected off-chart red dots + red stale age in {path}, got {plot_red}"
    assert batt_red >= 25, f"Expected red 15% battery in {path}, got {batt_red}"
elif mode == "light_org":
    assert bg_white >= 150 and stripe_org >= 500, f"Expected light orange stripe in {path} (o={stripe_org})"
    assert plot_red == 0, f"Expected zero off-chart red pixels in {path}, got {plot_red}"
elif mode == "light_red_oob":
    assert bg_white >= 150 and stripe_red >= 500, f"Expected light red stripe in {path} (r={stripe_red})"
    assert plot_red >= 20, f"Expected off-chart red dots (<60) in {path}, got {plot_red}"
elif mode == "dark_blue":
    assert bg_black >= 150 and stripe_blue >= 500, f"Expected dark blue stripe in {path} (bg={bg_black}, b={stripe_blue})"
elif mode == "light_red":
    assert bg_white >= 150 and stripe_red >= 500, f"Expected light red stripe in {path} (bg={bg_white}, r={stripe_red})"
    assert plot_red == 0, f"Expected zero off-chart red pixels in {path}, got {plot_red}"
elif mode == "light_no_red":
    assert bg_white >= 150, f"Expected light white bg in {path}, got {bg_white}"
    assert plot_red == 0, f"Expected zero off-chart red pixels in {path}, got {plot_red}"
elif mode == "light_top_label":
    assert bg_white >= 150, f"Expected light white bg in {path}, got {bg_white}"
    assert plot_red == 0, f"Expected zero off-chart red pixels in {path}, got {plot_red}"
    top_ink = count_color(28, 134, 50, 146, lambda r, g, b: r <= 120 and g <= 120 and b <= 120)
    assert top_ink >= 25, f"Expected visible plot_max top-left Y-axis label in {path}, got {top_ink} ink px"
elif mode == "light_no_top_label":
    assert bg_white >= 150, f"Expected light white bg in {path}, got {bg_white}"
    assert plot_red == 0, f"Expected zero off-chart red pixels in {path}, got {plot_red}"
    # Check strictly left of x=38 (centered vertical axis border / curve dot)
    top_ink = count_color(18, 134, 37, 145, lambda r, g, b: r <= 120 and g <= 120 and b <= 120)
    assert top_ink == 0, f"Expected suppressed plot_max top-left Y-axis label in {path}, got {top_ink} ink px"
elif mode == "dyn_min_both_in_range":
    assert bg_white >= 150 and stripe_green >= 500, f"Expected light green stripe in {path}"
    assert plot_red == 0, f"Expected zero red dots in {path}, got {plot_red}"
    g_top = count_color(56, 138, 218, 142, is_green)
    g_bot = count_color(56, 197, 218, 201, is_green)
    assert g_top >= 60, f"Expected green target_max line at top (y=139..140) in {path}, got {g_top}"
    assert g_bot >= 60, f"Expected green target_min line at bottom (y=198..199) in {path}, got {g_bot}"
elif mode == "dyn_min_recovery_43_labeled":
    assert bg_white >= 150 and stripe_green >= 500, f"Expected light green stripe in {path}"
    assert plot_red == 0, f"Expected zero red dots in {path}, got {plot_red}"
    bot_ink = count_color(16, 192, 41, 206, lambda r, g, b: r <= 120 and g <= 120 and b <= 120)
    assert bot_ink >= 20, f"Expected visible bottom '40' Y-axis label in {path}, got {bot_ink} ink px"
elif mode == "dyn_min_mid_dip_73":
    assert bg_white >= 150, f"Expected light white bg in {path}"
    assert plot_red == 0, f"Expected zero red dots in {path}, got {plot_red}"
    g_top = count_color(56, 159, 218, 163, is_green)
    assert g_top >= 60, f"Expected green 180 target line at y=160..161 in {path}, got {g_top}"
elif mode == "dyn_min_off_low_red":
    assert bg_white >= 150, f"Expected light white bg in {path}"
    assert plot_red >= 15, f"Expected off-chart red dots (<plot_min) in {path}, got {plot_red}"
elif mode == "qv_light_no_red":
    qv_bg_w = count_color(120, 2, 140, 12, is_white)
    qv_red = count_color(32, 82, 228, 134, is_red)
    assert qv_bg_w >= 80, f"Expected light white top margin in {path}, got {qv_bg_w}"
    assert qv_red == 0, f"Expected zero off-chart red dots in QV {path}, got {qv_red}"
elif mode == "qv_light_green":
    qv_g = count_color(18, 35, 50, 65, is_green)
    qv_bg_w = count_color(120, 2, 140, 12, is_white)
    assert qv_g >= 500, f"Expected compacted green top band (y=35..65) in {path}, got {qv_g}"
    assert qv_bg_w >= 80, f"Expected light white top margin in {path}, got {qv_bg_w}"
elif mode == "qv_blue_stale":
    qv_b = count_color(18, 35, 50, 65, is_blue)
    qv_top_red = count_color(25, 80, 235, 115, is_red)
    qv_pill_red = count_color(120, 115, 235, 158, is_red)
    assert qv_b >= 500, f"Expected compacted blue top band (y=35..65) in {path}, got {qv_b}"
    assert qv_top_red >= 80, f"Expected red off-chart dots in QV {path}, got {qv_top_red}"
    assert qv_pill_red >= 220, f"Expected red NO BT + age pill in QV {path}, got {qv_pill_red}"
elif mode == "qv_dark_blue":
    qv_b = count_color(18, 35, 50, 65, is_blue)
    qv_bg_k = count_color(120, 2, 140, 12, is_black)
    assert qv_b >= 500, f"Expected compacted dark blue top band (y=35..65) in {path}, got {qv_b}"
    assert qv_bg_k >= 80, f"Expected dark black top margin in {path}, got {qv_bg_k}"
elif mode == "qv_setup":
    qv_stripe = (count_color(10, 35, 45, 65, is_green) +
                 count_color(10, 35, 45, 65, is_blue) +
                 count_color(10, 35, 45, 65, is_org) +
                 count_color(10, 35, 45, 65, is_red))
    qv_warn = count_color(45, 80, 215, 180, is_warn)
    assert qv_stripe == 0, f"Expected NO stripe on QV SETUP/PLUGIN ERR in {path}, got {qv_stripe}"
    assert qv_warn >= 15, f"Expected amber/orange status label in QV {path}, got {qv_warn}"
elif mode == "dark_blue_oob_stale":
    assert bg_black >= 150 and stripe_blue >= 500, f"Expected dark blue stripe in {path} (bg={bg_black}, b={stripe_blue})"
    assert plot_red >= 40, f"Expected off-chart red dots + red stale age in {path}, got {plot_red}"
elif mode == "dark_green":
    assert bg_black >= 150 and stripe_green >= 500, f"Expected dark green stripe in {path}"
    assert plot_red == 0, f"Expected zero off-chart red pixels in {path}, got {plot_red}"
elif mode == "dark_red_oob":
    assert bg_black >= 150 and stripe_red >= 500, f"Expected dark red stripe in {path}"
    assert plot_red >= 20, f"Expected off-chart red dots in {path}, got {plot_red}"
elif mode == "light_auth_cleared":
    assert bg_white >= 150
    assert stripe_green + stripe_blue + stripe_org + stripe_red == 0, f"Expected NO stripe on AUTH error in {path}"
    assert plot_red >= 25, f"Expected red AUTH label in {path}, got {plot_red}"
    assert plot_black == 0, f"Expected PHI curve cleared on AUTH error in {path}, got {plot_black}"
elif mode == "light_error_preserved":
    assert bg_white >= 150
    assert stripe_green + stripe_blue + stripe_org + stripe_red == 0, f"Expected NO stripe on AUTH/NET error in {path}"
    assert plot_red >= 25, f"Expected red AUTH/NET label in {path}, got {plot_red}"
    assert plot_black >= 20, f"Expected preserved curve in {path}, got {plot_black}"
elif mode == "light_none_cleared":
    assert bg_white >= 150
    assert stripe_green + stripe_blue + stripe_org + stripe_red == 0
    assert plot_red == 0
elif mode == "light_no_plugin_cleared":
    assert bg_white >= 150
    assert stripe_green + stripe_blue + stripe_org + stripe_red == 0, f"Expected NO stripe on NO PLUGIN in {path}"
    assert plot_warn >= 20, f"Expected amber/orange NO PLUGIN label in {path}, got {plot_warn}"
    assert plot_black == 0, f"Expected PHI curve cleared on NO PLUGIN in {path}, got {plot_black}"
elif mode == "dynamic_in_range":
    assert bg_white >= 150 and stripe_green >= 500, f"Expected light green stripe in {path}"
    assert plot_red == 0, f"Expected zero red dots in {path}, got {plot_red}"
    g_line = count_color(56, 138, 218, 141, is_green)
    assert g_line >= 60, f"Expected green 180 target line at top (y=138..140) in {path}, got {g_line}"
elif mode == "dynamic_mid_200":
    assert bg_white >= 150
    assert plot_red == 0, f"Expected peak 200 NOT capped/red in {path}, got {plot_red}"
    g_line = count_color(56, 147, 218, 151, is_green)
    assert g_line >= 60, f"Expected green 180 target line at y=147..150 in {path}, got {g_line}"
elif mode == "dynamic_mid_220":
    assert bg_white >= 150
    assert plot_red == 0, f"Expected zero red dots in {path}, got {plot_red}"
    g_line = count_color(56, 154, 218, 158, is_green)
    assert g_line >= 60, f"Expected green 180 target line at y=154..157 in {path}, got {g_line}"
elif mode == "dynamic_capped_262":
    assert bg_white >= 150
    assert plot_red >= 15, f"Expected capped red dots (>240) in {path}, got {plot_red}"
    g_line = count_color(56, 158, 218, 163, is_green)
    assert g_line >= 60, f"Expected green 180 target line at y=158..162 in {path}, got {g_line}"
elif mode == "dynamic_off_restored":
    assert bg_white >= 150 and stripe_green >= 500, f"Expected light green stripe in {path}"
    assert plot_red == 0, f"Expected zero red dots in {path}, got {plot_red}"
    g_line = count_color(56, 158, 218, 163, is_green)
    assert g_line >= 60, f"Expected green 180 target line restored to y=158..162 in {path}, got {g_line}"

print(f"[OK] Verified {path} ({len(data)} bytes, mode={mode})")
PY
}

DEXCOM_PLUGIN_PBW="${DEXCOM_PLUGIN_PBW:-$REPO_ROOT/../pebble-dexcom-plugin/build/pebble-dexcom-plugin.pbw}"

echo "=== 1. Building watchface, killing stale emulator, wiping, co-installing Dexcom plugin + Dexcom Time & checking startup logs ==="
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
pebble install --emulator gabbro "$DEXCOM_PLUGIN_PBW"
PLUGINS_LIST="$(pebble plugins list --emulator gabbro 2>&1 || true)"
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
PYTHONUNBUFFERED=1 stdbuf -oL -eL pebble install --emulator gabbro --logs > "$LOG_FILE" 2>&1 &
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
pebble emu-time-format --emulator gabbro --format 24h
pebble emu-battery --emulator gabbro --percent 98
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/00_startup_setup.png"
verify_png "$OUT_DIR/00_startup_setup.png" "light_setup"

NOW="$(date +%s)"
HIST_133=$(encode_history_hex \
  102 106 112 120 130 142 154 164 \
  172 178 180 178 174 166 158 150 \
  142 138 135 134 133 133 133 133)

pebble send-app-message --emulator gabbro --int \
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
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/01_light_green_133.png"
verify_png "$OUT_DIR/01_light_green_133.png" "light_green"

NOW="$(date +%s)"
HIST_148=$(encode_history_hex \
  106 102 98 95 93 94 96 100 \
  104 108 112 116 120 124 127 130 \
  133 136 138 140 142 144 146 148)
pebble emu-battery --emulator gabbro --percent 82
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=148 ${KEY_DEXCOM_TREND}=2 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_148"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/02_light_lblue_148.png"
verify_png "$OUT_DIR/02_light_lblue_148.png" "light_blue"

NOW="$(date +%s)"
HIST_262=$(encode_history_hex \
  90 96 104 116 128 142 156 170 \
  182 192 200 208 214 220 228 236 \
  244 250 256 260 262 262 65535 65535)
pebble emu-battery --emulator gabbro --percent 15
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=262 ${KEY_DEXCOM_TREND}=3 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 500)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_262"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/03_light_iblue_262_stale.png"
verify_png "$OUT_DIR/03_light_iblue_262_stale.png" "light_blue_oob_stale_lowbatt"

NOW="$(date +%s)"
HIST_108=$(encode_history_hex \
  168 166 162 158 154 150 146 143 \
  140 138 135 132 130 127 125 122 \
  120 118 116 114 112 110 109 108)
pebble emu-battery --emulator gabbro --percent 64
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=108 ${KEY_DEXCOM_TREND}=6 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_108"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/04_light_orange_108.png"
verify_png "$OUT_DIR/04_light_orange_108.png" "light_org"

NOW="$(date +%s)"
HIST_56=$(encode_history_hex \
  155 152 147 141 134 126 118 111 \
  104 98 92 87 82 78 74 70 \
  67 64 62 60 58 57 56 56)
pebble emu-battery --emulator gabbro --percent 45
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=56 ${KEY_DEXCOM_TREND}=7 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_56"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/05_light_red_56.png"
verify_png "$OUT_DIR/05_light_red_56.png" "light_red_oob"

echo "=== 3. Scenarios: Dark Theme (Intense Blue stale, Green, Red) ==="
NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=1 \
  ${KEY_DEXCOM_VALUE}=262 ${KEY_DEXCOM_TREND}=3 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 500)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_262"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/06_dark_iblue_262_stale.png"
verify_png "$OUT_DIR/06_dark_iblue_262_stale.png" "dark_blue_oob_stale"

NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/07_dark_green_133.png"
verify_png "$OUT_DIR/07_dark_green_133.png" "dark_green"

NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=56 ${KEY_DEXCOM_TREND}=7 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_56"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/08_dark_red_56.png"
verify_png "$OUT_DIR/08_dark_red_56.png" "dark_red_oob"

echo "=== 4. Scenarios: Custom 3h window + tight thresholds + wide weather + charging ==="
pebble emu-time-format --emulator gabbro --format 12h
pebble emu-battery --emulator gabbro --percent 100 --charging
NOW="$(date +%s)"
HIST_3H=$(encode_history_hex \
  75 82 90 98 105 115 128 142 156 170 185 200 \
  215 228 235 225 210 192 175 160 148 136 128 122 \
  118 115 112 114 118 120 122 124 125 124 125 125)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_PLOT_MIN}=55 ${KEY_CGM_TARGET_MIN}=70 ${KEY_CGM_TARGET_MAX}=140 ${KEY_CGM_PLOT_MAX}=220 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=180 \
  ${KEY_WEATHER_TEMP}=100 ${KEY_WEATHER_ICON}=2 ${KEY_WEATHER_MAX_TEMP}=105 ${KEY_WEATHER_MIN_TEMP}=82 ${KEY_WEATHER_IS_DAY}=0 ${KEY_WEATHER_STATUS}=0 \
  ${KEY_DEXCOM_VALUE}=125 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_3H"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/09_custom_3h_wide_weather.png"
verify_png "$OUT_DIR/09_custom_3h_wide_weather.png" "light_green_oob"

echo "=== 4b. Scenario: Overlapping Bounds (80/80/180/180) with off-chart dots on shared green edges ==="
NOW="$(date +%s)"
HIST_OVERLAP=$(encode_history_hex \
  110 100 90 80 72 68 74 82 \
  96 112 128 144 160 176 188 198 \
  192 178 162 148 136 130 128 126)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_PLOT_MIN}=80 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=180 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_DEXCOM_VALUE}=126 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_OVERLAP"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/09b_overlap_bounds_80_180.png"
verify_png "$OUT_DIR/09b_overlap_bounds_80_180.png" "light_green_oob"

echo "=== 4c. Scenarios: Dynamic Max Y-Axis (180 / 200 / 220 / capped 262) ==="
NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/09c_dynamic_in_range_180.png"
verify_png "$OUT_DIR/09c_dynamic_in_range_180.png" "dynamic_in_range"

NOW="$(date +%s)"
HIST_DYN_200=$(encode_history_hex \
  110 116 124 134 144 154 164 174 \
  182 188 194 198 200 200 199 197 \
  195 194 193 192 192 192 192 192)
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=192 ${KEY_DEXCOM_TREND}=5 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_200"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/09d_dynamic_mid_200_not_red.png"
verify_png "$OUT_DIR/09d_dynamic_mid_200_not_red.png" "dynamic_mid_200"

NOW="$(date +%s)"
HIST_DYN_220=$(encode_history_hex \
  114 120 128 138 148 158 170 180 \
  190 198 206 212 214 214 212 208 \
  205 202 200 198 197 196 196 196)
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=196 ${KEY_DEXCOM_TREND}=5 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_220"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/09e_dynamic_mid_220.png"
verify_png "$OUT_DIR/09e_dynamic_mid_220.png" "dynamic_mid_220"

NOW="$(date +%s)"
HIST_DYN_262=$(encode_history_hex \
  90 96 104 116 128 142 156 170 \
  182 192 200 208 214 220 228 236 \
  244 250 256 260 262 262 262 262)
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=262 ${KEY_DEXCOM_TREND}=3 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_262"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/09f_dynamic_capped_262_red.png"
verify_png "$OUT_DIR/09f_dynamic_capped_262_red.png" "dynamic_capped_262"

NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/09g_dynamic_off_restored_240.png"
verify_png "$OUT_DIR/09g_dynamic_off_restored_240.png" "dynamic_off_restored"

echo "=== 5. Scenarios: HIGH DoubleUp & LOW DoubleDown + negative snow ==="
pebble emu-battery --emulator gabbro --percent 75
NOW="$(date +%s)"
HIST_HIGH=$(encode_history_hex \
  180 188 196 205 215 225 236 248 \
  260 272 284 296 310 325 340 355 \
  370 385 398 408 415 418 420 420)
pebble send-app-message --emulator gabbro --int \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_DEXCOM_VALUE}=420 ${KEY_DEXCOM_TREND}=1 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_HIGH"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/10a_high_dblup.png"
verify_png "$OUT_DIR/10a_high_dblup.png" "light_blue"

NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_WEATHER_TEMP}=-11 ${KEY_WEATHER_ICON}=71 ${KEY_WEATHER_MAX_TEMP}=-2 ${KEY_WEATHER_MIN_TEMP}=-16 ${KEY_WEATHER_IS_DAY}=0 ${KEY_WEATHER_STATUS}=0 \
  ${KEY_DEXCOM_VALUE}=35 ${KEY_DEXCOM_TREND}=7 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_56"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/10b_low_neg_snow.png"
verify_png "$OUT_DIR/10b_low_neg_snow.png" "light_red_oob"

echo "=== 6. Scenarios: Semantic error states (AUTH / NET / NONE) ==="
NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_WEATHER_TEMP}=11 ${KEY_WEATHER_ICON}=0 ${KEY_WEATHER_MAX_TEMP}=15 ${KEY_WEATHER_MIN_TEMP}=5 ${KEY_WEATHER_IS_DAY}=1 ${KEY_WEATHER_STATUS}=0 \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble send-app-message --emulator gabbro --int ${KEY_DEXCOM_STATUS}=3
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/11a_error_auth.png"
verify_png "$OUT_DIR/11a_error_auth.png" "light_auth_cleared"

NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble send-app-message --emulator gabbro --int ${KEY_DEXCOM_STATUS}=4
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/11b_error_net.png"
verify_png "$OUT_DIR/11b_error_net.png" "light_error_preserved"

pebble send-app-message --emulator gabbro --int ${KEY_DEXCOM_STATUS}=5
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/11c_error_none.png"
verify_png "$OUT_DIR/11c_error_none.png" "light_none_cleared"

NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble send-app-message --emulator gabbro --int ${KEY_DEXCOM_STATUS}=6
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/11d_error_no_plugin.png"
verify_png "$OUT_DIR/11d_error_no_plugin.png" "light_no_plugin_cleared"

echo "=== 7. Scenarios: Real 1-bin delta shift + BT reconnect ==="
NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=133 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 300)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_133"
sleep 1
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=140 ${KEY_DEXCOM_TREND}=3 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 10)) ${KEY_DEXCOM_STATUS}=0
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/12_delta_update.png"
verify_png "$OUT_DIR/12_delta_update.png" "light_green"

# Verify real 1-bin leftward delta shift on peak region of HIST_133 (bins 8..12 around 172..180)
python3 - "$OUT_DIR/01_light_green_133.png" "$OUT_DIR/12_delta_update.png" <<'PY'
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
        # Sample peak around bins 6..13 (y=157..163; green 180 line excluded by dark-pixel test)
        if 157 <= y <= 163:
            for x in range(80, 145):
                r, g, b = row[x*bpp], row[x*bpp+1], row[x*bpp+2]
                if r <= 40 and g <= 40 and b <= 40:
                    xs.append(x)
    assert xs, f"No curve pixels found in upper peak region of {path}"
    return sum(xs) / len(xs)

c1 = dark_x_centroid(sys.argv[1])
c2 = dark_x_centroid(sys.argv[2])
shift_px = c1 - c2
assert 3.0 <= shift_px <= 11.0, f"Expected ~7.8px leftward 1-bin delta shift (179/23 px), got {shift_px:.2f}px (c1={c1:.2f}, c2={c2:.2f})"
print(f"[OK] Verified real 1-bin delta curve shift: -{shift_px:.2f}px (peak centroid {c1:.2f} -> {c2:.2f})")
PY

pebble emu-bt-connection --emulator gabbro --connected no
BT_DISC_OK=0
for _ in 1 2 3 4 5 6; do
  sleep 10
  pebble screenshot --emulator gabbro --no-open "$OUT_DIR/13a_bt_disconnected.png"
  if verify_png "$OUT_DIR/13a_bt_disconnected.png" "light_no_bt" 2>/dev/null; then
    BT_DISC_OK=1
    break
  fi
done
if [[ "$BT_DISC_OK" -ne 1 ]]; then
  verify_png "$OUT_DIR/13a_bt_disconnected.png" "light_no_bt"
fi
pebble emu-bt-connection --emulator gabbro --connected yes
sleep 3
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/13b_bt_reconnected.png"
verify_png "$OUT_DIR/13b_bt_reconnected.png" "light_green"

echo "=== 8. Scenarios: mmol/L Dual-Unit Mode ==="
pebble emu-time-format --emulator gabbro --format 24h
pebble emu-battery --emulator gabbro --percent 88

# 14: Clean mmol/L defaults (54/72/180/252 -> 14/10/4 Outside-Left), 117 mg/dL -> 6.5 flat
NOW="$(date +%s)"
HIST_MMOL_MID=$(encode_history_hex \
  96 99 102 106 112 118 124 130 \
  136 142 146 144 138 132 128 124 \
  121 119 118 117 117 117 117 117)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=1 \
  ${KEY_CGM_PLOT_MIN}=54 \
  ${KEY_CGM_TARGET_MIN}=72 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=252 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_WEATHER_TEMP}=11 \
  ${KEY_WEATHER_ICON}=2 \
  ${KEY_WEATHER_MAX_TEMP}=14 \
  ${KEY_WEATHER_MIN_TEMP}=6 \
  ${KEY_WEATHER_IS_DAY}=1 \
  ${KEY_WEATHER_STATUS}=0 \
  ${KEY_DEXCOM_VALUE}=117 \
  ${KEY_DEXCOM_TREND}=4 \
  ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) \
  ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_MID"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/14_mmol_light_green_6_5.png"
verify_png "$OUT_DIR/14_mmol_light_green_6_5.png" "light_green"

# 15: Dark theme high 223 mg/dL -> 12.4 SingleUp (Outside-Left)
NOW="$(date +%s)"
HIST_MMOL_HIGH=$(encode_history_hex \
  126 132 138 146 154 162 170 176 \
  182 188 192 196 200 204 208 212 \
  214 216 218 220 221 222 223 223)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=1 \
  ${KEY_DEXCOM_VALUE}=223 ${KEY_DEXCOM_TREND}=2 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_HIGH"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/15_mmol_dark_high_12_4.png"
verify_png "$OUT_DIR/15_mmol_dark_high_12_4.png" "dark_blue"

# 16: Light theme low 65 mg/dL -> 3.6 SingleDown (Outside-Left)
NOW="$(date +%s)"
HIST_MMOL_LOW=$(encode_history_hex \
  122 118 114 110 106 102 98 94 \
  90 86 82 79 76 74 72 70 \
  69 68 67 66 66 65 65 65)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_DEXCOM_VALUE}=65 ${KEY_DEXCOM_TREND}=6 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_LOW"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/16_mmol_light_low_3_6.png"
verify_png "$OUT_DIR/16_mmol_light_low_3_6.png" "light_red"

# 17: Dark theme extreme 360 mg/dL -> 20.0 DoubleUp (52/44px + scaled double arrow + red off-chart)
NOW="$(date +%s)"
HIST_MMOL_EXT=$(encode_history_hex \
  160 168 176 186 198 210 222 234 \
  246 258 268 278 288 298 308 318 \
  326 334 342 348 352 356 358 360)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=1 \
  ${KEY_DEXCOM_VALUE}=360 ${KEY_DEXCOM_TREND}=1 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_EXT"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/17_mmol_dark_extreme_20_0.png"
verify_png "$OUT_DIR/17_mmol_dark_extreme_20_0.png" "dark_blue_oob_stale"

# 18: Light theme LOW sentinel 35 mg/dL -> LOW DoubleDown (44px + red off-chart)
NOW="$(date +%s)"
HIST_MMOL_SENT=$(encode_history_hex \
  100 96 90 84 78 72 68 64 \
  60 58 55 52 50 48 46 44 \
  42 40 39 38 37 36 35 35)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_DEXCOM_VALUE}=35 ${KEY_DEXCOM_TREND}=7 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_SENT"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/18_mmol_light_low_sentinel.png"
verify_png "$OUT_DIR/18_mmol_light_low_sentinel.png" "light_red_oob"

# 19: Light theme NO BT 8M pill with 140 mg/dL -> 7.8 FortyFiveUp (fresh <10m trend + green stripe)
NOW="$(date +%s)"
HIST_MMOL_NOBT=$(encode_history_hex \
  102 104 108 110 112 115 118 120 \
  122 124 126 128 130 132 133 134 \
  136 137 138 138 139 139 140 140)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_DEXCOM_VALUE}=140 ${KEY_DEXCOM_TREND}=3 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 480)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_NOBT"
sleep 1
pebble emu-bt-connection --emulator gabbro --connected no
BT_MMOL_OK=0
for _ in 1 2 3 4 5 6; do
  sleep 5
  pebble screenshot --emulator gabbro --no-open "$OUT_DIR/19_mmol_light_nobt_stale.png"
  if verify_png "$OUT_DIR/19_mmol_light_nobt_stale.png" "light_no_bt" 2>/dev/null; then
    BT_MMOL_OK=1
    break
  fi
done
if [[ "$BT_MMOL_OK" -ne 1 ]]; then
  verify_png "$OUT_DIR/19_mmol_light_nobt_stale.png" "light_no_bt"
fi
pebble emu-bt-connection --emulator gabbro --connected yes
sleep 2

# 20: Dynamic Max ON in mmol/L (peak 206 mg/dL = 11.4 -> clean 12 Y-axis ceiling, zero red dots)
NOW="$(date +%s)"
HIST_MMOL_DYN=$(encode_history_hex \
  112 118 126 136 146 158 170 180 \
  188 194 198 202 205 206 205 202 \
  199 196 194 192 190 190 189 189)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=189 ${KEY_DEXCOM_TREND}=5 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_DYN"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/20_mmol_dynamic_max_12.png"
verify_png "$OUT_DIR/20_mmol_dynamic_max_12.png" "light_no_red"

# 21: Custom fractional bounds 60/80/180/240 (13.3 / 10 / 4.4, Centered-on-Axis + solid bg clearance)
NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_CGM_PLOT_MIN}=60 \
  ${KEY_CGM_TARGET_MIN}=80 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_DEXCOM_VALUE}=117 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_MID"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/21_mmol_custom_frac_light.png"
verify_png "$OUT_DIR/21_mmol_custom_frac_light.png" "light_green"

# 22: Dark theme custom fractional bounds 60/70/180/240 (13.3 / 10 / 3.9), 223 mg/dL -> 12.4 SingleUp
NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=1 \
  ${KEY_CGM_PLOT_MIN}=60 \
  ${KEY_CGM_TARGET_MIN}=70 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_DEXCOM_VALUE}=223 ${KEY_DEXCOM_TREND}=2 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_HIGH"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/22_mmol_custom_frac_dark_high.png"
verify_png "$OUT_DIR/22_mmol_custom_frac_dark_high.png" "dark_blue"

# 23: Display-consistent boundary: 181 mg/dL displays 10.0 against target_max 180 (10.0) -> GREEN stripe (not blue)
NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_PLOT_MIN}=54 \
  ${KEY_CGM_TARGET_MIN}=72 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=252 \
  ${KEY_DEXCOM_VALUE}=181 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_MID"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/23_mmol_boundary_181_green.png"
verify_png "$OUT_DIR/23_mmol_boundary_181_green.png" "light_green"

# 24: Under strict zero-nudging alignment, target_max=10.1 (182 mg/dL) with dynamic max=12 (216 mg/dL)
# has 12px gap (<14px), so top "12" label is cleanly suppressed above "10.1"
NOW="$(date +%s)"
HIST_MMOL_10_1=$(encode_history_hex \
  204 198 186 168 148 128 110 94 \
  80 72 68 70 78 86 92 94 \
  96 108 134 166 196 208 190 142)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=1 \
  ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_CGM_PLOT_MIN}=54 \
  ${KEY_CGM_TARGET_MIN}=72 \
  ${KEY_CGM_TARGET_MAX}=182 \
  ${KEY_CGM_PLOT_MAX}=252 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_DEXCOM_VALUE}=142 ${KEY_DEXCOM_TREND}=5 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_10_1"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/24_mmol_dynamic_10_1_suppresses_12.png"
verify_png "$OUT_DIR/24_mmol_dynamic_10_1_suppresses_12.png" "light_no_top_label"

# 24b: Peak bumped to 220 mg/dL -> eff_max=234 (13.0 mmol/L), 17px gap (>=14px), so "13" is visible above "10.1"
NOW="$(date +%s)"
HIST_MMOL_10_1_13=$(encode_history_hex \
  204 198 186 168 148 128 110 94 \
  80 72 68 70 78 86 92 94 \
  96 108 134 166 196 220 190 142)
pebble send-app-message --emulator gabbro --int \
  ${KEY_DEXCOM_VALUE}=142 ${KEY_DEXCOM_TREND}=5 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_MMOL_10_1_13"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/24b_mmol_dynamic_10_1_shows_13.png"
verify_png "$OUT_DIR/24b_mmol_dynamic_10_1_shows_13.png" "light_top_label"

echo "=== 8b. Scenarios: Dynamic Min Y-Axis (Auto-Scale Min) ==="
NOW="$(date +%s)"
HIST_DYN_IN_RANGE=$(encode_history_hex \
  102 106 112 118 124 130 136 140 \
  142 140 136 130 124 118 112 106 \
  100 98 100 104 109 113 116 118)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_WINDOW_MIN}=120 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=118 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_IN_RANGE"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/25a_dyn_min_mgdl_both_in_range.png"
verify_png "$OUT_DIR/25a_dyn_min_mgdl_both_in_range.png" "dyn_min_both_in_range"

NOW="$(date +%s)"
HIST_DYN_REC_43=$(encode_history_hex \
  112 106 98 88 76 64 54 47 \
  43 44 48 55 64 74 84 92 \
  98 102 104 105 105 105 105 105)
pebble send-app-message --emulator gabbro --int \
  ${KEY_CGM_PLOT_MIN}=40 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=105 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_REC_43"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/25b_dyn_min_mgdl_recovery_43_labeled.png"
verify_png "$OUT_DIR/25b_dyn_min_mgdl_recovery_43_labeled.png" "dyn_min_recovery_43_labeled"

NOW="$(date +%s)"
HIST_DYN_DIP_73=$(encode_history_hex \
  132 128 124 120 116 112 108 104 \
  100 96 92 88 85 82 80 78 \
  77 76 75 74 74 73 73 73)
pebble send-app-message --emulator gabbro --int \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_DEXCOM_VALUE}=73 ${KEY_DEXCOM_TREND}=6 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_DIP_73"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/25c_dyn_min_mgdl_mid_dip_73_max_off.png"
verify_png "$OUT_DIR/25c_dyn_min_mgdl_mid_dip_73_max_off.png" "dyn_min_mid_dip_73"

NOW="$(date +%s)"
HIST_DYN_OFF_LOW_54=$(encode_history_hex \
  124 120 116 112 108 104 100 96 \
  92 88 84 80 76 72 69 66 \
  63 61 59 58 57 56 55 54)
pebble send-app-message --emulator gabbro --int \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=54 ${KEY_DEXCOM_TREND}=7 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_OFF_LOW_54"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/25d_dyn_min_mgdl_off_chart_low_54_red.png"
verify_png "$OUT_DIR/25d_dyn_min_mgdl_off_chart_low_54_red.png" "dyn_min_off_low_red"

NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_CGM_GLUCOSE_UNIT}=1 \
  ${KEY_CGM_PLOT_MIN}=54 ${KEY_CGM_TARGET_MIN}=72 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=252 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=117 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_IN_RANGE"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/25e_dyn_min_mmol_both_in_range.png"
verify_png "$OUT_DIR/25e_dyn_min_mmol_both_in_range.png" "dyn_min_both_in_range"

NOW="$(date +%s)"
HIST_DYN_MMOL_34=$(encode_history_hex \
  112 108 104 99 94 89 84 80 \
  76 72 69 66 64 62 61 61 \
  62 62 63 63 63 63 63 63)
pebble send-app-message --emulator gabbro --int \
  ${KEY_CGM_GLUCOSE_UNIT}=1 \
  ${KEY_CGM_PLOT_MIN}=40 ${KEY_CGM_TARGET_MIN}=72 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=252 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=63 ${KEY_DEXCOM_TREND}=5 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_MMOL_34"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/25f_dyn_min_mmol_dip_3_4.png"
verify_png "$OUT_DIR/25f_dyn_min_mmol_dip_3_4.png" "light_no_red"

NOW="$(date +%s)"
HIST_DYN_MMOL_LOW_SENT=$(encode_history_hex \
  118 112 106 100 94 88 82 76 \
  70 66 62 58 55 52 49 47 \
  45 43 42 41 40 39 39 39)
pebble send-app-message --emulator gabbro --int \
  ${KEY_CGM_GLUCOSE_UNIT}=1 \
  ${KEY_CGM_PLOT_MIN}=54 ${KEY_CGM_TARGET_MIN}=72 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=252 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=39 ${KEY_DEXCOM_TREND}=7 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_MMOL_LOW_SENT"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/25g_dyn_min_mmol_low_sentinel_red.png"
verify_png "$OUT_DIR/25g_dyn_min_mmol_low_sentinel_red.png" "dyn_min_off_low_red"

# Reset back to mg/dL with dynamic_min/max OFF before baseline QV section
NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=0 ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_DEXCOM_VALUE}=118 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_IN_RANGE"
sleep 1

echo "=== 9. Scenarios: Timeline Quick View (Compacted Layout & Recovery) ==="
pebble emu-time-format --emulator gabbro --format 24h
pebble emu-battery --emulator gabbro --percent 86
NOW="$(date +%s)"
HIST_118=$(encode_history_hex \
  100 102 104 108 112 116 120 124 \
  128 132 130 128 126 124 122 120 \
  119 118 118 118 118 118 118 118)
pebble send-app-message --emulator gabbro --int \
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
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/14_qv_baseline_118.png"
verify_png "$OUT_DIR/14_qv_baseline_118.png" "light_green"

pebble emu-set-timeline-quick-view --emulator gabbro on
sleep 2
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/14a_qv_light_118.png"
verify_png "$OUT_DIR/14a_qv_light_118.png" "qv_light_green"

# 14b: mmol/L 21.5 dbl-up + NO BT 7M (stale timestamp NOW-420, <600s trend TTL)
NOW="$(date +%s)"
HIST_388_STALE12=$(encode_history_hex \
  170 182 195 210 226 242 258 274 \
  290 306 320 334 348 360 370 378 \
  384 386 388 388 388 65535 65535 65535)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=1 \
  ${KEY_CGM_PLOT_MIN}=54 \
  ${KEY_CGM_TARGET_MIN}=72 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=252 \
  ${KEY_DEXCOM_VALUE}=388 ${KEY_DEXCOM_TREND}=1 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 420)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_388_STALE12"
sleep 1
pebble emu-bt-connection --emulator gabbro --connected no
QV_BT_OK=0
for _ in 1 2 3 4 5 6; do
  sleep 10
  pebble screenshot --emulator gabbro --no-open "$OUT_DIR/14b_qv_mmol_215_stale.png"
  if verify_png "$OUT_DIR/14b_qv_mmol_215_stale.png" "qv_blue_stale" 2>/dev/null; then
    QV_BT_OK=1
    break
  fi
done
if [[ "$QV_BT_OK" -ne 1 ]]; then
  verify_png "$OUT_DIR/14b_qv_mmol_215_stale.png" "qv_blue_stale"
fi
pebble emu-bt-connection --emulator gabbro --connected yes
sleep 2

# 14d: Dark 224 SingleUp in QV
NOW="$(date +%s)"
HIST_224=$(encode_history_hex \
  126 132 138 146 154 162 170 176 \
  182 188 192 196 200 204 208 212 \
  214 216 218 220 221 222 224 224)
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=1 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_MIN}=60 \
  ${KEY_CGM_TARGET_MIN}=80 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_DEXCOM_VALUE}=224 ${KEY_DEXCOM_TREND}=2 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_224"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/14d_qv_dark_224.png"
verify_png "$OUT_DIR/14d_qv_dark_224.png" "qv_dark_blue"

# 14e: SETUP / PLUGIN ERR in QV
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_DEXCOM_STATUS}=2
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/14e_qv_error_setup.png"
verify_png "$OUT_DIR/14e_qv_error_setup.png" "qv_setup"

# 14f: Dynamic Min ON in QV (both in-range, eff=[80,180])
NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=1 \
  ${KEY_DEXCOM_VALUE}=118 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_IN_RANGE"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/14f_dyn_min_qv_both_in_range.png"
verify_png "$OUT_DIR/14f_dyn_min_qv_both_in_range.png" "qv_light_no_red"

# 14g: Dynamic Min ON, Max OFF in QV (60/80/180/340, dip ending 73 SingleDown -> eff=[70,340], share_min==true railroad case)
NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_MIN}=60 ${KEY_CGM_TARGET_MIN}=80 ${KEY_CGM_TARGET_MAX}=180 ${KEY_CGM_PLOT_MAX}=340 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=1 ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_DEXCOM_VALUE}=73 ${KEY_DEXCOM_TREND}=6 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_DYN_DIP_73"
sleep 1
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/14g_dyn_min_qv_dip_73_railroad_case.png"
verify_png "$OUT_DIR/14g_dyn_min_qv_dip_73_railroad_case.png" "qv_light_no_red"

# 14c: Recover from QV back to full-screen Light 118 -> (reset DYNAMIC_MIN=0, DYNAMIC_MAX=0)
NOW="$(date +%s)"
pebble send-app-message --emulator gabbro --int \
  ${KEY_THEME_MODE}=0 \
  ${KEY_CGM_GLUCOSE_UNIT}=0 \
  ${KEY_CGM_PLOT_DYNAMIC_MIN}=0 ${KEY_CGM_PLOT_DYNAMIC_MAX}=0 \
  ${KEY_CGM_PLOT_MIN}=60 \
  ${KEY_CGM_TARGET_MIN}=80 \
  ${KEY_CGM_TARGET_MAX}=180 \
  ${KEY_CGM_PLOT_MAX}=240 \
  ${KEY_DEXCOM_VALUE}=118 ${KEY_DEXCOM_TREND}=4 ${KEY_DEXCOM_TIMESTAMP}=$((NOW - 20)) ${KEY_DEXCOM_STATUS}=0 \
  --bytes ${KEY_DEXCOM_HISTORY}="$HIST_118"
pebble emu-set-timeline-quick-view --emulator gabbro off
sleep 2
pebble screenshot --emulator gabbro --no-open "$OUT_DIR/14c_qv_off_recovered.png"
verify_png "$OUT_DIR/14c_qv_off_recovered.png" "light_green"

pebble kill || true
echo "=== All E2E checks & screenshots completed in $OUT_DIR ==="
ls -lh "$OUT_DIR"
