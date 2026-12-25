#!/usr/bin/env bash
# Installs the packed npm package on a Mac with npm and with bun, and checks that the credential
# broker in it still has its signature and starts.
#
# Usage: check-npm-helper.sh <tarball> <developer-id|throwaway>
#
# With developer-id the helper must also be what the keychain trusts: signed by the Apple team, and
# isolated by its own judgment. No Mac trusts the throwaway certificate of pull request builds.
set -euo pipefail

tarball="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
certificate="$2"
requirement='identifier "com.coder.xum.credential-broker" and anchor apple generic and certificate leaf[subject.OU] = "4399GN35BJ"'
arch="$(uname -m | sed 's/x86_64/x64/')"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fail() {
  echo "check-npm-helper.sh: $*" >&2
  exit 1
}

case "$certificate" in
  developer-id) verify=(--verify --strict "-R=$requirement") ;;
  throwaway) verify=(--verify --strict) ;;
  *) fail "the certificate must be developer-id or throwaway" ;;
esac

for tool in npm bun; do
  mkdir "$work/$tool"
  (
    cd "$work/$tool"
    echo '{}' >package.json
    # Only the files count here, so no dependency has to be built.
    if [[ "$tool" == npm ]]; then
      npm install --ignore-scripts --no-audit --no-fund --omit=optional "$tarball" >install.log 2>&1
    else
      bun add --ignore-scripts --omit=optional "$tarball" >install.log 2>&1
    fi
  ) || fail "$tool could not install the package: $(tail -5 "$work/$tool/install.log")"
  native="$(echo "$work/$tool"/node_modules/@coder/xum/dist/native)"
  for name in x64 arm64; do
    codesign "${verify[@]}" "$native/xum-credential-broker-darwin-$name" || fail "$tool: the $name helper has no valid signature"
  done
  # Its stdin is closed, so the helper ends after its first line.
  hello="$("$native/xum-credential-broker-darwin-$arch" </dev/null | head -1)"
  [[ "$hello" == *'"protocol":'* ]] || fail "$tool: the helper did not start: $hello"
  [[ "$certificate" == throwaway || "$hello" == *'"isolated":true'* ]] || fail "$tool: the helper is not isolated: $hello"
  echo "$tool: both helpers have a valid signature, and the $arch helper starts"
done
