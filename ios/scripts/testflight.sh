#!/usr/bin/env bash
# Archive a Release build of the Xum iOS app and upload it to App Store Connect for TestFlight.
#
#   ios/scripts/testflight.sh [--version x.y.z] [--no-upload | --export]
#
# The build number is the commit count of HEAD, so an upload from a newer commit is always
# higher. --version overrides MARKETING_VERSION for this archive only. --no-upload stops after
# the archive; --export signs the ipa into build/ios-testflight/Export without uploading it.
# XUM_BUNDLE_ID (default com.coder.xum.ios) picks the bundle id; its App Store Connect app
# record must exist before the first upload (the API cannot create apps).
#
# Settings live in $XUM_IOS_CONFIG_DIR (default ~/.config/xum-ios); the environment wins:
#   asc.env      ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH of an Admin or App Manager API key.
#                Without it, the Apple ID signed into Xcode is used.
#   signing.env  XUM_TEAM_ID (required), and for manual export signing with a distribution
#                identity kept in its own keychain (in the user search list):
#                XUM_SIGNING_KEYCHAIN, XUM_SIGNING_KEYCHAIN_PASSWORD_FILE (mode 600),
#                XUM_PROFILE_APP (App Store profile name). Without a keychain, export signs
#                automatically.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CONFIG_DIR="${XUM_IOS_CONFIG_DIR:-$HOME/.config/xum-ios}"
VERSION=""
MODE=upload
while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:?--version needs x.y.z}"; shift ;;
    --no-upload) MODE=archive ;;
    --export) MODE="export" ;;
    -h|--help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

fail() { echo "$1" >&2; exit 1; }

# A setting from the environment, else signing.env. Errors name the variable, never its value.
setting() {
  if [ -n "${!1:-}" ]; then
    printf '%s' "${!1}"
  elif [ -f "$CONFIG_DIR/signing.env" ]; then
    # shellcheck source=/dev/null
    (set +u; source "$CONFIG_DIR/signing.env" >/dev/null; printf '%s' "${!1:-}")
  fi
}

AUTH=(-allowProvisioningUpdates)
if [ -f "$CONFIG_DIR/asc.env" ]; then
  # shellcheck source=/dev/null
  source "$CONFIG_DIR/asc.env"
  : "${ASC_KEY_ID:?set in asc.env}" "${ASC_ISSUER_ID:?set in asc.env}" "${ASC_KEY_PATH:?set in asc.env}"
  AUTH+=(-authenticationKeyPath "$ASC_KEY_PATH" -authenticationKeyID "$ASC_KEY_ID"
    -authenticationKeyIssuerID "$ASC_ISSUER_ID")
else
  echo "No $CONFIG_DIR/asc.env; using the Apple ID signed into Xcode."
fi

TEAM="$(setting XUM_TEAM_ID)"
[ -n "$TEAM" ] || fail "No signing team: set XUM_TEAM_ID in the environment or $CONFIG_DIR/signing.env."
APP_ID="${XUM_BUNDLE_ID:-com.coder.xum.ios}"

KEYCHAIN="$(setting XUM_SIGNING_KEYCHAIN)"
if [ -n "$KEYCHAIN" ]; then
  PASSWORD_FILE="$(setting XUM_SIGNING_KEYCHAIN_PASSWORD_FILE)"
  PROFILE_APP="$(setting XUM_PROFILE_APP)"
  [ -n "$PASSWORD_FILE" ] || fail "Manual signing needs XUM_SIGNING_KEYCHAIN_PASSWORD_FILE."
  [ -n "$PROFILE_APP" ] || fail "Manual signing needs XUM_PROFILE_APP."
  [ -f "$KEYCHAIN" ] || fail "XUM_SIGNING_KEYCHAIN is not a file."
  KEYCHAIN="$(cd "$(dirname "$KEYCHAIN")" && pwd -P)/$(basename "$KEYCHAIN")"
  security list-keychains -d user | sed -e 's/^ *"//' -e 's/"$//' | grep -qxF "$KEYCHAIN" ||
    fail "XUM_SIGNING_KEYCHAIN is not in the user keychain search list."
  { [ -f "$PASSWORD_FILE" ] && [ -O "$PASSWORD_FILE" ]; } ||
    fail "XUM_SIGNING_KEYCHAIN_PASSWORD_FILE must be a file you own."
  (( (8#$(stat -f %Lp "$PASSWORD_FILE") & 8#077) == 0 )) ||
    fail "XUM_SIGNING_KEYCHAIN_PASSWORD_FILE must have mode 600 or stricter."
fi

BUILD_NUMBER="$(git -C "$ROOT" rev-list --count HEAD)"
COMMIT="$(git -C "$ROOT" rev-parse --short HEAD)"
if [ -n "$(git -C "$ROOT" status --porcelain -- ios)" ]; then COMMIT="$COMMIT-dirty"; fi
SETTINGS=(DEVELOPMENT_TEAM="$TEAM" XUM_BUNDLE_ID="$APP_ID" CURRENT_PROJECT_VERSION="$BUILD_NUMBER")
if [ -n "$VERSION" ]; then SETTINGS+=(MARKETING_VERSION="$VERSION"); fi

OUT="$ROOT/build/ios-testflight"
ARCHIVE="$OUT/Xum.xcarchive"
EXPORT_OPTIONS="$OUT/ExportOptions.plist"
EXPORT_DIR="$OUT/Export"
rm -rf "$ARCHIVE" "$EXPORT_OPTIONS" "$EXPORT_DIR"
mkdir -p "$OUT"
echo "Archiving $APP_ID build $BUILD_NUMBER from $COMMIT"
xcodebuild -project "$ROOT/ios/Xum.xcodeproj" -scheme Xum -configuration Release \
  -destination generic/platform=iOS -derivedDataPath "$OUT/DerivedData" -archivePath "$ARCHIVE" \
  -xcconfig "$ROOT/ios/scripts/TestFlight.xcconfig" "${AUTH[@]}" "${SETTINGS[@]}" archive -quiet

if [ "$MODE" = archive ]; then
  echo "Archived $ARCHIVE"
  exit 0
fi

DESTINATION=upload
if [ "$MODE" = export ]; then DESTINATION="export"; fi
if [ -n "$KEYCHAIN" ]; then
  # Unlock just before the export so the keychain's idle lock cannot close it mid-run.
  security unlock-keychain -p "$(<"$PASSWORD_FILE")" "$KEYCHAIN" 2>/dev/null ||
    fail "Could not unlock XUM_SIGNING_KEYCHAIN with XUM_SIGNING_KEYCHAIN_PASSWORD_FILE."
  /usr/libexec/PlistBuddy \
    -c "Add :method string app-store-connect" \
    -c "Add :destination string $DESTINATION" \
    -c "Add :teamID string $TEAM" \
    -c "Add :signingStyle string manual" \
    -c "Add :signingCertificate string Apple Distribution" \
    -c "Add :provisioningProfiles dict" \
    -c "Add :provisioningProfiles:$APP_ID string $PROFILE_APP" \
    -c "Add :uploadSymbols bool true" \
    -c "Add :manageAppVersionAndBuildNumber bool false" \
    "$EXPORT_OPTIONS" >/dev/null
else
  cp "$ROOT/ios/scripts/ExportOptions.plist" "$EXPORT_OPTIONS"
  plutil -insert teamID -string "$TEAM" "$EXPORT_OPTIONS"
  plutil -replace destination -string "$DESTINATION" "$EXPORT_OPTIONS"
fi
xcodebuild -exportArchive -archivePath "$ARCHIVE" -exportOptionsPlist "$EXPORT_OPTIONS" \
  -exportPath "$EXPORT_DIR" "${AUTH[@]}"
if [ "$MODE" = export ]; then
  echo "Exported build $BUILD_NUMBER to $EXPORT_DIR"
else
  echo "Uploaded build $BUILD_NUMBER. It appears in TestFlight after processing."
fi
