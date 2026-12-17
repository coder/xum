#!/usr/bin/env bash
# Shared lazy-dependency provisioning for this repo. The Makefile's
# node_modules/.installed target and .xum/shims/bun (first on PATH in Xum tool
# shells) both route dependency installs through here, so competing first uses
# serialize on node_modules/.install.lock instead of racing bun's package
# writes (concurrent installs fail with EEXIST link errors).
#
# Usage:
#   provision-deps.sh provision <repo-root>
#       Install when package.json/bun.lock are newer than the sentinel or it is
#       missing, then touch the sentinel. Exits 0 when no install is needed and
#       with the install status otherwise.
#   provision-deps.sh lock-exec <repo-root> <command...>
#       Run a dependency-mutating command under the same lock so it cannot
#       corrupt a concurrent provisioning.
set -euo pipefail

DEPS_WAIT_SECS=900
DEPS_LOCK_STALE_SECS=900

usage() {
  echo "usage: $0 provision <repo-root>" >&2
  echo "       $0 lock-exec <repo-root> <command...>" >&2
  exit 2
}

mode="${1:-}"
[[ -n "$mode" ]] || usage
shift
root="${1:-}"
[[ -n "$root" ]] || usage
shift
package_json="$root/package.json"
sentinel="$root/node_modules/.installed"
lock_dir="$root/node_modules/.install.lock"

needs_install() {
  [[ -f "$package_json" ]] || return 1
  [[ -f "$sentinel" ]] || return 0
  # Rebuild when an input is newer than the sentinel (same rule as the Makefile).
  [[ "$package_json" -nt "$sentinel" ]] && return 0
  [[ -f "$root/bun.lock" && "$root/bun.lock" -nt "$sentinel" ]] && return 0
  return 1
}

lock_acquired_at() {
  if [[ -f "$lock_dir/acquired-at" ]]; then
    cat "$lock_dir/acquired-at"
  else
    stat -f %m "$lock_dir" 2>/dev/null || stat -c %Y "$lock_dir" 2>/dev/null || echo 0
  fi
}

# Only the pid recorded in the lock may release it: another process releasing
# unconditionally could drop the lock out from under a live installer, whose
# next write would then run outside any serialization.
lock_owner_matches() {
  [[ -f "$lock_dir/owner" ]] || return 1
  [[ "$(cat "$lock_dir/owner" 2>/dev/null)" == "$$" ]]
}

lock_holder_alive() {
  local owner
  owner="$(cat "$lock_dir/owner" 2>/dev/null || true)"
  [[ -n "$owner" ]] || return 0
  kill -0 "$owner" 2>/dev/null
}

lock_is_stale() {
  local now acquired
  now="$(date +%s)"
  acquired="$(lock_acquired_at)"
  (( now - acquired > DEPS_LOCK_STALE_SECS ))
}

release_lock() {
  lock_owner_matches || return 0
  rm -rf "$lock_dir"
}

# Take the install lock, waiting out a live holder and taking over a lock left
# behind by a crashed installer.
acquire_lock() {
  local waited=0
  mkdir -p "$root/node_modules" 2>/dev/null || true
  while ! mkdir "$lock_dir" 2>/dev/null; do
    if ! lock_holder_alive && rm -rf "$lock_dir"; then
      echo "dependency install lock: taking over a lock whose holder exited" >&2
      continue
    fi
    if lock_is_stale; then
      echo "dependency install lock: taking over a stale lock" >&2
      rm -rf "$lock_dir"
      continue
    fi
    if (( waited >= DEPS_WAIT_SECS )); then
      return 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  echo "$$" > "$lock_dir/owner"
  date +%s > "$lock_dir/acquired-at"
}

provision() {
  if [[ ! -f "$package_json" ]]; then
    # Not a dependency-bearing project: no sentinel to maintain, no install.
    return 0
  fi
  while true; do
    if ! needs_install; then
      return 0
    fi
    if acquire_lock; then
      break
    fi
    echo "dependency install lock: timed out after ${DEPS_WAIT_SECS}s; continuing without provisioning" >&2
    return 0
  done

  # The previous holder may have finished while we waited for the lock.
  if ! needs_install; then
    release_lock
    return 0
  fi

  echo "Provisioning dependencies with bun install --frozen-lockfile..."
  # XUM_DEPS_PROVISIONING tells the bun shim to exec the real bun: this call is
  # the provisioning itself, and re-entering the shim would deadlock on the
  # lock this process holds.
  set +e
  XUM_DEPS_PROVISIONING=1 bun install --frozen-lockfile
  local status=$?
  set -e
  if (( status == 0 )); then
    touch "$sentinel"
  else
    echo "dependency install failed (exit ${status})" >&2
  fi
  release_lock
  return "$status"
}

lock_exec() {
  local held=0
  if acquire_lock; then
    held=1
  else
    echo "dependency install lock: timed out after ${DEPS_WAIT_SECS}s; running without it" >&2
  fi
  set +e
  "$@"
  local status=$?
  set -e
  if (( held )); then
    release_lock
  fi
  return "$status"
}

case "$mode" in
  provision)
    provision
    ;;
  lock-exec)
    [[ $# -ge 1 ]] || usage
    lock_exec "$@"
    ;;
  *)
    usage
    ;;
esac