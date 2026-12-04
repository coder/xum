#!/usr/bin/env bash
# Device UAT for the Xum iOS app: mock server, seed, XumUAT UI tests on a real iPhone (or a
# simulator) with a screen recording, then a summary with per-scenario results and numbers.
#
#   ios/scripts/uat-device.sh                          # the first paired physical iPhone
#   ios/scripts/uat-device.sh --device <udid>
#   ios/scripts/uat-device.sh --simulator <udid>
#   ios/scripts/uat-device.sh --only ListsUAT --only ChatUAT/testStopInterruptsTheTurn
#   ios/scripts/uat-device.sh --out <dir> --host <ip> --port <port> --no-video
#
# The app installs as $XUM_UAT_BUNDLE_ID (default dev.<team>.xum.uat), never over your own
# install, so its saved servers stay untouched. The mock server binds to --host (default: this
# Mac's LAN address) because the phone must reach it. A Tailscale 100.x address does not work
# over plain HTTP: App Transport Security refuses it (NSAllowsLocalNetworking covers LAN only).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEVICE="" SIM="" OUT="" HOST="${XUM_UAT_HOST:-}" PORT="${XUM_UAT_PORT:-39717}" VIDEO=1
ONLY=()
while [ $# -gt 0 ]; do
  case "$1" in
    --device) DEVICE="$2"; shift 2 ;;
    --simulator) SIM="$2"; shift 2 ;;
    --only) ONLY+=("$2"); shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --host) HOST="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --no-video) VIDEO=0; shift ;;
    -h|--help) sed -n 2,14p "$0"; exit 0 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done

if [ -z "${TEAM_ID:-}" ]; then
  TEAM_ID="$(security find-certificate -c "Apple Development" -p 2>/dev/null |
    openssl x509 -noout -subject -nameopt multiline 2>/dev/null |
    awk -F' = ' '/organizationalUnitName/ {print $2; exit}' || true)"
fi
: "${TEAM_ID:?no Apple Development certificate: set TEAM_ID}"
BUNDLE_ID="${XUM_UAT_BUNDLE_ID:-dev.${TEAM_ID}.xum.uat}"
case "$BUNDLE_ID" in *.uat) ;; *) echo "XUM_UAT_BUNDLE_ID must end in .uat (the app wipes its servers only then)" >&2; exit 2 ;; esac

if [ -z "$SIM" ] && [ -z "$DEVICE" ]; then
  DEVICE="$(xcrun devicectl list devices 2>/dev/null | awk '/physical/ && /iPhone/ { for (i = 1; i <= NF; i++) if ($i ~ /^[0-9A-F]{8}-[0-9A-F]{16}$/) { print $i; exit } }')"
  [ -n "$DEVICE" ] || { echo "no paired physical iPhone; pass --device or --simulator" >&2; exit 2; }
fi
if [ -n "$SIM" ]; then DEST="platform=iOS Simulator,id=$SIM"; else DEST="platform=iOS,id=$DEVICE"; fi

if [ -z "$HOST" ]; then
  HOST="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
fi
{ [ -n "$HOST" ] && [ "$HOST" != "127.0.0.1" ]; } || { echo "no reachable host address; pass --host" >&2; exit 2; }
lsof -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 && { echo "port $PORT is busy; pass --port" >&2; exit 2; }

OUT="${OUT:-${XUM_SCRATCH_DIR:-${TMPDIR:-/tmp}}/uat/$(date +%Y%m%d-%H%M%S)}"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
DERIVED="${DERIVED_DATA:-$OUT/../dd-uat}"
TOKEN=devtoken
BASE="http://$HOST:$PORT/"
echo "UAT output: $OUT"
echo "destination: $DEST, bundle $BUNDLE_ID, mock server $BASE"

SERVER_PID="" REC_PID=""
# shellcheck disable=SC2329 # run by the EXIT trap below
cleanup() {
  [ -d "${VIDEO_FILE:-}" ] && touch "$VIDEO_FILE/STOP"
  if [ -n "$REC_PID" ]; then kill -INT "$REC_PID" 2>/dev/null || true; wait "$REC_PID" 2>/dev/null || true; fi
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null || true; wait "$SERVER_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT

# 1. Mock server, on a fresh root so every run sees the same seed.
rm -rf "$OUT/server-root" "$OUT/repos"
# Mock server (the env -u keeps a real token in the caller's env away from it).
[ -f "$ROOT/dist/cli/index.js" ] || (cd "$ROOT" && make build >"$OUT/make-build.log" 2>&1)
env -u XUM_SERVER_AUTH_TOKEN MUX_SERVER_AUTH_TOKEN="$TOKEN" XUM_ROOT="$OUT/server-root" XUM_MOCK_AI=1 \
  node "$ROOT/dist/cli/index.js" server --host "$HOST" --port "$PORT" >"$OUT/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do curl -sf -m 2 "${BASE}version" >/dev/null 2>&1 && break; sleep 0.5; done
curl -sf -m 2 "${BASE}version" >/dev/null || { echo "mock server did not start (see $OUT/server.log)" >&2; exit 1; }

# 2. Seed.
T0=$(date +%s)
python3 "$ROOT/ios/scripts/uat-seed.py" "$BASE" "$TOKEN" "$OUT/repos" >"$OUT/seed.json"
echo "seeded in $(( $(date +%s) - T0 ))s: $(cat "$OUT/seed.json")"

# 3. Build. The UAT bundle IDs come from per-target settings so the runner keeps its own ID.
IDS=("PRODUCT_BUNDLE_IDENTIFIER=\$(UAT_ID_\$(TARGET_NAME))" "UAT_ID_Xum=$BUNDLE_ID" "UAT_ID_XumUITests=$BUNDLE_ID.uitests")
SIGN=()
[ -z "$SIM" ] && SIGN=(-allowProvisioningUpdates -allowProvisioningDeviceRegistration "DEVELOPMENT_TEAM=$TEAM_ID")
T0=$(date +%s)
xcodebuild build-for-testing -project "$ROOT/ios/Xum.xcodeproj" -scheme XumUAT -destination "$DEST" \
  -derivedDataPath "$DERIVED" "${SIGN[@]+"${SIGN[@]}"}" "${IDS[@]}" >"$OUT/build.log" 2>&1 ||
  { grep -E "error:" "$OUT/build.log" | head -20 >&2; echo "build failed (see $OUT/build.log)" >&2; exit 1; }
echo "built in $(( $(date +%s) - T0 ))s"

# 4. Record and test.
if [ "$VIDEO" = 1 ]; then
  if [ -n "$SIM" ]; then
    # A Duo simulator has two displays; record the primary (cover) one.
    DISPLAY_ARG=()
    case "$(xcrun simctl io "$SIM" screenshot "$OUT/probe.png" 2>&1 || true)" in *"Cannot choose between"*) DISPLAY_ARG=(--display=1) ;; esac
    rm -f "$OUT/probe.png"
    xcrun simctl io "$SIM" recordVideo "${DISPLAY_ARG[@]+"${DISPLAY_ARG[@]}"}" --codec h264 --force "$OUT/screen.mov" >"$OUT/record.log" 2>&1 &
    VIDEO_FILE="$OUT/screen.mov"
  else
    xcrun devicectl device capture screen-record --device "$DEVICE" --destination "$OUT/screen.mp4" >"$OUT/record.log" 2>&1 &
    VIDEO_FILE="$OUT/screen.mp4"
  fi
  REC_PID=$!
  sleep 3
  if [ -z "$SIM" ] && ! kill -0 "$REC_PID" 2>/dev/null; then
    # Some pairings do not offer screen recording; sample screenshots instead (about 6 fps:
    # enough for pinned-region stability and blank frames, too coarse for short transitions).
    echo "screen recording unavailable ($(grep -m1 ERROR "$OUT/record.log" || echo unknown)); sampling screenshots"
    python3 "$ROOT/ios/scripts/uat-sampler.py" "$DEVICE" "$OUT/frames" 4 >"$OUT/sampler.log" 2>&1 &
    REC_PID=$!
    VIDEO_FILE="$OUT/frames"
  fi
  python3 -c 'import time; print(time.time())' >"$OUT/record-start"
  sleep 2
fi
FILTER=()
for o in "${ONLY[@]+"${ONLY[@]}"}"; do FILTER+=("-only-testing:XumUITests/$o"); done
rm -rf "$OUT/UAT.xcresult"
T0=$(date +%s)
set +e
TEST_RUNNER_XUM_UAT_SERVER_URL="$BASE" TEST_RUNNER_XUM_UAT_TOKEN="$TOKEN" \
  xcodebuild test-without-building -project "$ROOT/ios/Xum.xcodeproj" -scheme XumUAT -destination "$DEST" \
  -derivedDataPath "$DERIVED" "${SIGN[@]+"${SIGN[@]}"}" "${IDS[@]}" -resultBundlePath "$OUT/UAT.xcresult" \
  "${FILTER[@]+"${FILTER[@]}"}" >"$OUT/test.log" 2>&1
TEST_STATUS=$?
set -e
echo "tests ran in $(( $(date +%s) - T0 ))s (xcodebuild exit $TEST_STATUS)"
if [ -n "$REC_PID" ]; then
  sleep 1
  [ -d "${VIDEO_FILE:-}" ] && touch "$VIDEO_FILE/STOP"
  kill -INT "$REC_PID" 2>/dev/null || true
  wait "$REC_PID" 2>/dev/null || true
  REC_PID=""
fi
kill "$SERVER_PID" 2>/dev/null || true
wait "$SERVER_PID" 2>/dev/null || true
SERVER_PID=""

# 5. Export and summarize.
[ -d "$OUT/UAT.xcresult" ] || { tail -30 "$OUT/test.log" >&2; exit 1; }
xcrun xcresulttool export attachments --path "$OUT/UAT.xcresult" --output-path "$OUT/attachments" >/dev/null 2>&1 || true
xcrun xcresulttool get test-results tests --path "$OUT/UAT.xcresult" >"$OUT/tests.json" 2>/dev/null || true
xcrun xcresulttool get test-results metrics --path "$OUT/UAT.xcresult" >"$OUT/metrics.json" 2>/dev/null || true
ANALYZER="$OUT/../uatvideo"
if [ ! -x "$ANALYZER" ] || [ "$ROOT/ios/scripts/uat-video.swift" -nt "$ANALYZER" ]; then
  xcrun swiftc -O -o "$ANALYZER" "$ROOT/ios/scripts/uat-video.swift" 2>/dev/null
fi
python3 "$ROOT/ios/scripts/uat-summary.py" "$OUT" "${VIDEO_FILE:-}" "$ANALYZER"
echo "summary: $OUT/summary.md"
exit "$TEST_STATUS"
