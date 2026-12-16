# shellcheck shell=bash
# Pause between two polls of the PR wait scripts: a 30 s floor plus up to 10 s of uniform jitter,
# so watchers started together do not poll GitHub in lockstep. One poll of watch_pr_state.sh is one
# GraphQL query that costs 1 point; one wait_pr_ready.sh round made 6 gh calls on a merged PR. The
# shared account has 10,000 GraphQL points an hour (rate_limit, 2026-12-16), so at the 30 s floor
# about 80 watch_pr_state.sh watchers or 13 wait_pr_ready.sh loops fit in it.
PR_POLL_FLOOR_SECS=30
# Test seam: watch_pr_state_test.py sets MUX_PR_POLL_JITTER_SECS=0 where it needs fixed pauses.
PR_POLL_JITTER_SECS="${MUX_PR_POLL_JITTER_SECS:-10}"
if ! [[ "$PR_POLL_JITTER_SECS" =~ ^[0-9]+$ ]]; then
  echo "❌ assertion failed: MUX_PR_POLL_JITTER_SECS must be a non-negative integer (got '$PR_POLL_JITTER_SECS')" >&2
  exit 2
fi
# Sets PR_POLL_PAUSE_SECS instead of printing it: $(...) would run in a subshell, and RANDOM drawn
# there does not advance this shell's sequence.
pr_poll_pause() {
  # shellcheck disable=SC2034 # read by the scripts that source this file
  PR_POLL_PAUSE_SECS=$((PR_POLL_FLOOR_SECS + RANDOM % (PR_POLL_JITTER_SECS + 1)))
}
