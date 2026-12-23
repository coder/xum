#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
sentinel="$root/node_modules/.installed"
lock="$root/node_modules/.install.lock"

if [[ -L "$root/node_modules" || -L "$sentinel" || -L "$lock" ]]; then
  echo "Refusing to provision through a symlink in $root/node_modules" >&2
  exit 1
fi

# Recheck after taking the lock: Make, the formatter and Bun can all arrive cold.
case "$1" in
  provision | install-if-needed)
    cd "$root"
    if [[ -f "$sentinel" && ! package.json -nt "$sentinel" && ! bun.lock -nt "$sentinel" ]]; then
      exit 0
    fi
    if [[ "$1" == install-if-needed ]]; then
      echo "Provisioning checkout dependencies..." >&2
      bun install --frozen-lockfile >&2
      touch "$sentinel"
      exit 0
    fi
    set -- "$root/.xum/shims/provision-deps.sh" install-if-needed
    ;;
  lock-exec) shift ;;
  *) exit 2 ;;
esac

# Install scripts may themselves call Bun. Kernel locks survive a slow install and
# release on process exit; never unlink a lock while other callers may be waiting.
export XUM_DEPS_PROVISIONING=1
mkdir -p "$root/node_modules"
if command -v flock >/dev/null; then
  exec flock -w 900 "$lock" "$@"
elif command -v lockf >/dev/null; then
  exec lockf -k -t 900 "$lock" "$@"
fi
# Hosts without either utility (notably Git Bash) must still serialize installs.
if ! mkdir "$lock.d"; then
  echo "Install in progress. If interrupted, remove $lock.d before retrying." >&2
  exit 1
fi
trap 'rmdir "$lock.d"' EXIT
"$@"
