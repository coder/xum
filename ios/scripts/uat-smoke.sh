#!/usr/bin/env bash
# Smoke UAT: mock server A (owned by control.py so tests can take it offline), real-model
# server B (oMLX GLM, for the question card), extra seed, XumUAT build, selected tests.
#   ios/scripts/uat-smoke.sh <sim-udid> <out> [--only X]... [--no-real]
set -euo pipefail
ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
SIM="$1" OUT="$2"; shift 2
ONLY=() REAL=1
while [ $# -gt 0 ]; do case "$1" in --only) ONLY+=("$2"); shift 2 ;; --no-real) REAL=0; shift ;; *) echo "bad arg $1" >&2; exit 2 ;; esac; done
HERE="$(cd "$(dirname "$0")" && pwd)"
HOST="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1)"
PA=39727 PB=39728 PC=39729 TOKEN=devtoken
for p in $PA $PB $PC; do lsof -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1 && { echo "port $p busy" >&2; exit 2; }; done
mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"
DERIVED="${DERIVED_DATA:-$OUT/../dd-uat}"
TEAM_ID="$(security find-certificate -c "Apple Development" -p 2>/dev/null | openssl x509 -noout -subject -nameopt multiline 2>/dev/null | awk -F' = ' '/organizationalUnitName/ {print $2; exit}')"
BUNDLE_ID="dev.${TEAM_ID}.xum.uat"
DEST="platform=iOS Simulator,id=$SIM"
CTRL_PID="" B_PID=""
# CoreSimulator cannot read the hardware-keyboard setting back, so the run restores
# UAT_HW_KEYBOARD_AFTER (default 1, Simulator's own default) when it ends.
KBD="$OUT/uat-simkbd" KBD_SET=0
# shellcheck disable=SC2329 # run by the EXIT trap below
cleanup() {
  [ "$KBD_SET" = 1 ] && { "$KBD" "$SIM" "${UAT_HW_KEYBOARD_AFTER:-1}" || echo "could not restore the hardware keyboard on $SIM" >&2; }
  curl -s -m 5 "http://127.0.0.1:$PC/quit" >/dev/null 2>&1 || true
  if [ -n "$CTRL_PID" ]; then kill "$CTRL_PID" 2>/dev/null || true; wait "$CTRL_PID" 2>/dev/null || true; fi
  if [ -n "$B_PID" ]; then kill "$B_PID" 2>/dev/null || true; wait "$B_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT
rm -rf "$OUT/root-a" "$OUT/root-b" "$OUT/repos"
# A: mock, behind control.py.
env -u XUM_SERVER_AUTH_TOKEN MUX_SERVER_AUTH_TOKEN="$TOKEN" XUM_ROOT="$OUT/root-a" XUM_MOCK_AI=1 \
  python3 "$HERE/uat-smoke-control.py" $PC "$OUT/server-a.log" -- node "$ROOT/dist/cli/index.js" server --host "$HOST" --port $PA >"$OUT/control.log" 2>&1 &
CTRL_PID=$!
# B: real model (oMLX through the usage proxy). Only the key FILE path is written here.
if [ "$REAL" = 1 ]; then
  mkdir -p "$OUT/root-b"
  cat >"$OUT/root-b/providers.jsonc" <<J
{ "omlx": { "providerType": "openai-compatible", "displayName": "oMLX (local)", "baseUrl": "http://127.0.0.1:8112/v1",
  "apiKeyFile": "~/.omlx/api-key", "models": [ { "id": "GLM-5.3-Flash-oQ3.5e-mtp", "contextWindowTokens": 262144 } ] } }
J
  env -u XUM_SERVER_AUTH_TOKEN MUX_SERVER_AUTH_TOKEN="$TOKEN" XUM_ROOT="$OUT/root-b" \
    node "$ROOT/dist/cli/index.js" server --host "$HOST" --port $PB >"$OUT/server-b.log" 2>&1 &
  B_PID=$!
fi
for _ in $(seq 1 80); do curl -sf -m 2 "http://$HOST:$PA/version" >/dev/null 2>&1 && break; sleep 0.5; done
curl -sf -m 2 "http://$HOST:$PA/version" >/dev/null || { echo "server A did not start" >&2; exit 1; }
T0=$(date +%s)
python3 "$ROOT/ios/scripts/uat-seed.py" "http://$HOST:$PA/" "$TOKEN" "$OUT/repos" >"$OUT/seed-a.json"
python3 "$HERE/uat-smoke-seed.py" mock "http://$HOST:$PA/" "$TOKEN" "$OUT/repos" >"$OUT/seed-a2.json"
echo "seeded A in $(( $(date +%s) - T0 ))s"
REAL_PID=""
if [ "$REAL" = 1 ]; then
  for _ in $(seq 1 80); do curl -sf -m 2 "http://$HOST:$PB/version" >/dev/null 2>&1 && break; sleep 0.5; done
  python3 "$HERE/uat-smoke-seed.py" real "http://$HOST:$PB/" "$TOKEN" "$OUT/repos-b" >"$OUT/seed-b.json" &
  REAL_PID=$!
fi
IDS=("PRODUCT_BUNDLE_IDENTIFIER=\$(UAT_ID_\$(TARGET_NAME))" "UAT_ID_Xum=$BUNDLE_ID" "UAT_ID_XumUITests=$BUNDLE_ID.uitests")
xcodebuild build-for-testing -project "$ROOT/ios/Xum.xcodeproj" -scheme XumUAT -destination "$DEST" \
  -derivedDataPath "$DERIVED" "${IDS[@]}" >"$OUT/build.log" 2>&1 || { grep -E "error:" "$OUT/build.log" | head; exit 1; }
echo "built"
if [ -n "$REAL_PID" ]; then wait "$REAL_PID" || true; echo "seed B: $(cat "$OUT/seed-b.json" 2>/dev/null)"; fi
# With the hardware keyboard on, iOS shows no software keyboard and keyboard tests see no change.
clang -fobjc-arc -framework Foundation "$HERE/uat-simkbd.m" -o "$KBD"
xcrun simctl boot "$SIM" 2>/dev/null || true
xcrun simctl bootstatus "$SIM" >/dev/null 2>&1 || true
KBD_SET=1
"$KBD" "$SIM" 0
FILTER=(); for o in "${ONLY[@]+"${ONLY[@]}"}"; do FILTER+=("-only-testing:XumUITests/$o"); done
rm -rf "$OUT/UAT.xcresult"
set +e
TEST_RUNNER_XUM_UAT_SERVER_URL="http://$HOST:$PA/" TEST_RUNNER_XUM_UAT_TOKEN="$TOKEN" \
TEST_RUNNER_XUM_UAT_SERVER2_URL="$( [ "$REAL" = 1 ] && echo "http://$HOST:$PB/" )" \
TEST_RUNNER_XUM_UAT_CONTROL_URL="http://$HOST:$PC/" \
  xcodebuild test-without-building -project "$ROOT/ios/Xum.xcodeproj" -scheme XumUAT -destination "$DEST" \
  -derivedDataPath "$DERIVED" "${IDS[@]}" -resultBundlePath "$OUT/UAT.xcresult" "${FILTER[@]+"${FILTER[@]}"}" >"$OUT/test.log" 2>&1
ST=$?
set -e
echo "tests exit $ST"
xcrun xcresulttool export attachments --path "$OUT/UAT.xcresult" --output-path "$OUT/attachments" >/dev/null 2>&1 || true
python3 "$ROOT/ios/scripts/uat-summary.py" "$OUT" "" "" >/dev/null 2>&1 || true
grep -E "Test Case .*(passed|failed)|FINDING|error:" "$OUT/test.log" | sed 's/^.*XumUITests\.//' | cut -c1-220 > "$OUT/results.txt" || true
cat "$OUT/results.txt"
exit $ST
