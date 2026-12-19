---
name: background-monitors
description: Prefer shell watchers over heartbeats for conditions. Use before any watcher, poll loop or wait for CI, PRs, reviews, queues, deploys or logs.
---

# Background monitors

**Prefer a watcher for conditions.** Polling in a shell script takes no model turn. Each heartbeat calls the model even when nothing changed. Reserve heartbeats for rare idle check-ins that need judgment, never to poll or check that a watcher still runs.

Check the `bash` arguments you have:

- **One-off wait:** use a plain `monitor` and `timeout_secs` with `run_in_background: true`. Without a monitor, flat background bash never wakes you.
- **Bash-only:** in the examples use `command` for `script`, `description` for `display_name`, and `async_after_ms: 0` for `run_in_background: true`. Without a monitor, follow the tool's exit-wake guidance. Read and stop from a separate bash call: `xum tool task_await --task_ids bash:<id> --timeout_secs 0`, `xum tool task_stop --task_ids watch:<name>`. Keep `xum tool` out of durable scripts: restarted runs have no turn's bridge.
- **Must survive Xum restarts:** add `monitor.durable`, omit `timeout_secs` and set `expires_in_hours` inside `durable`. A durable watcher retries even successful exits.

## Monitor contract

Every monitor must be bounded and idempotent. Before launching one, define:

- **Condition:** exact event that should complete the monitor (for example, all required CI checks passed, mergeability changed, Codex left a review, deployment became healthy).
- **Actual-state read:** exact command/API used to check state (`gh pr view`, `gh run list`, project CLI, HTTP endpoint, log command).
- **Cadence:** sleep interval between checks; use one blocking loop in the monitor, not repeated parent turns.
- **Bound:** max attempts or wall-clock deadline, and what terminal report says on timeout.
- **Idempotency key:** PR number, deployment id, run id, or another stable identifier so duplicate monitors are recognizable in the report/title.
- **Output policy:** report only state transitions, convergence, or blockers; do not stream noisy logs into the parent.
- **Wake cost:** a wake can start a model turn with a cold prompt cache. Have the script decide when to act, print one marker line and filter on its prefix.

## One-off wait

For a log stream, match a specific ready or failure line. For a poll, test for a terminal state, not a difference from an empty variable. This example waits up to an hour for GitHub Actions run 123. On wake, check whether the read failed, the wait timed out or the run finished. If finished, check its conclusion.

```ts
bash({
  display_name: "ci-run-123",
  run_in_background: true,
  timeout_secs: 3600,
  monitor: { filter: "^DONE ", max_events: 1 },
  script: `
    while true; do
      status=$(gh run view 123 --json status -q .status) || exit 1
      if [ "$status" = completed ]; then
        echo "DONE 123"
        exit 0
      fi
      sleep 60
    done`,
});
```

- A complete matching output line wakes the workspace. A **plain** monitor also wakes on exit, kill or timeout even without a match, unless `wake_on_exit: false` or explicitly cancelled. `max_events` retires the monitor without a further exit wake but leaves the process running, so exit the loop too.
- Wakes carry no output. Read new output with `task_await({ task_ids: ["bash:<id>"], timeout_secs: 0 })` using the run ID from the wake. Every read advances the cursor, even filtered reads or reads from another workspace.

## Durable watcher

To watch the same run across restarts, **remove `timeout_secs`** and set `monitor` to:

```json
{
  "filter": "^DONE ",
  "max_events": 1,
  "durable": { "expires_in_hours": 24, "context": "normal" }
}
```

The script stays quiet while the run is pending, including on the first poll after a restart. `max_events: 1` ends the watcher once Xum accepts the match wake. For repeated changes, persist the last observed state across runs instead of waking on each script's first read.

- Xum relaunches the script when it restarts or the script exits, **even on `exit 0`**. `wake_on_exit` does not apply. Exits back off from 30 seconds, doubling each time. Five consecutive short runs that exit end the watcher with a wake. A run lasting at least ten minutes resets the failure count.
- Use a single-project local or worktree workspace, not a sub-agent. Stay inside the sandbox. The filter uses RE2 (no backreferences or lookarounds) on the first 4096 characters of each line.
- `display_name` (`description` in bash-only mode) identifies the watcher. Use an ASCII letter or digit followed by up to 47 letters, digits, `.`, `_` or `-`. Reusing a name replaces that watcher.
- A wake starts fresh by default (`context: "reset"`), so name the watcher for what it watches. Use `"normal"` when you need the conversation or `"compact"` to summarize first.
- `expires_in_hours` is a whole number (default 168, maximum 8760, 0 never expires). Expiry is silent. Use a plain monitor if you need a timeout wake.

## When to delegate

Use a bounded background task if the decision needs model judgment. A background task or workflow wakes the parent when it reaches a terminal state.

### Parallel PR monitors

For PR readiness, run independent monitors in parallel when their state reads are independent:

- CI/checks monitor: required checks pass or fail.
- Mergeability monitor: merge state becomes clean/blocked/dirty.
- Review monitor: Codex/coder-agents review arrives, approves, or requests changes.
- Deployment monitor: preview/deployment health converges.

Each monitor should have a distinct title and idempotency key. Do not make the parent poll all monitors manually; let each monitor finish and wake the parent with a focused report.

### Durable workflow monitor

Use a workflow when monitoring must be reusable, resumable, or composed with other phases. A workflow can run in the background and own multiple bounded monitor steps. Workflow-owned child agents report through the workflow journal; the parent wakes when the workflow reaches a terminal result.

## Before finishing a response

- A monitor can wake you after your reply. Leave it running only when a later wake is intentional. Do not stop unrelated processes.
- Use `task_list` to find active monitors and `task_stop` with `bash:<processId>` for a plain process or `watch:<name>` for a durable watcher. Explicit cancellation discards pending matches and sends no exit wake.
- If the next decision depends on the result now, wait with `task_await` rather than polling or reporting success early.
