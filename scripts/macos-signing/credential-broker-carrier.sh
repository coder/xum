#!/usr/bin/env bash
# The signing job (_sign-macos.yml) takes a macOS app. For the npm package, the credential broker
# travels through it as a resource of a small carrier app, and leaves the app again: a Mach-O that
# is not the app's main program has a signature of its own.
#
# Usage: credential-broker-carrier.sh pack|unpack <x64|arm64>
#   pack    dist/native/<helper> -> release/credential-broker-unsigned-<arch>.tar (macOS)
#   unpack  release/credential-broker-signed-<arch>.tar -> dist/native/<helper>
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
command="${1:-}" arch="${2:-}"
case "$arch" in
  x64) clang_arch=x86_64 ;;
  arm64) clang_arch=arm64 ;;
  *) echo "usage: $0 pack|unpack <x64|arm64>" >&2 && exit 2 ;;
esac
helper="xum-credential-broker-darwin-$arch"
bundle="Xum Credential Broker.app"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

pack() {
  local contents="$work/$bundle/Contents"
  mkdir -p "$contents/MacOS" "$contents/Resources" release
  # An app needs a main program. This one does nothing: it gets the entitlements of the Xum app.
  echo 'int main(void) { return 0; }' >"$work/carrier.c"
  clang -arch "$clang_arch" -mmacosx-version-min=12.0 -O2 -o "$contents/MacOS/carrier" "$work/carrier.c"
  install -m 755 "dist/native/$helper" "$contents/Resources/$helper"
  cat >"$contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleIdentifier</key>
    <string>com.coder.xum.credential-broker-carrier</string>
    <key>CFBundleExecutable</key>
    <string>carrier</string>
    <key>CFBundleName</key>
    <string>Xum Credential Broker</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>1.0</string>
    <key>CFBundleVersion</key>
    <string>1</string>
</dict>
</plist>
PLIST
  # No macOS metadata, as for the Xum app (see dist-mac-app-* in the Makefile).
  COPYFILE_DISABLE=1 tar --no-xattrs -C "$work" -cf "release/credential-broker-unsigned-$arch.tar" "$bundle"
}

unpack() {
  tar -C "$work" -xf "release/credential-broker-signed-$arch.tar"
  mkdir -p dist/native
  install -m 755 "$work/$bundle/Contents/Resources/$helper" "dist/native/$helper"
}

case "$command" in
  pack | unpack) "$command" ;;
  *) echo "usage: $0 pack|unpack <x64|arm64>" >&2 && exit 2 ;;
esac
