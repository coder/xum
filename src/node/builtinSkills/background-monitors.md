---
name: background-monitors
description: Run background monitors and durable watchers that wake only on changes (0 model tokens while waiting; prefer over heartbeats). Use before any watcher, poll loop or wait for CI, PRs, reviews, queues, deploys or logs.
---

# Background monitors

Use this skill when you need a long-running watcher for CI, mergeability, PR review, deployments, queue state, logs, or any condition where the agent can safely end its turn and be woken when the condition changes.

**Prefer watchers over heartbeats for token efficiency.** A watcher checks state in a shell script for zero model tokens and wakes the model only when something changes; every heartbeat runs a full model turn (usually uncached on an idle workspace), even when nothing happened.

## What wakes the parent

Xum wakes the owning workspace in these cases:

- A background **task** or **workflow** reaches a terminal state (`completed`, `failed`, `interrupted`, or `error`).
- A raw background `bash` process is launched with a `monitor` block and a complete output line matches the monitor regex (with `monitor.durable`, Xum persists the watcher under `display_name` and keeps waking only on matches).
- A monitored `bash` process **settles** (exits, is killed, or hits its `timeout_secs`), even when no line ever matched — unless the monitor was launched with `wake_on_exit: false`, was already retired by `max_events`, or the task was explicitly cancelled (`task_stop` / terminate without flush / workspace cleanup). The settlement wake carries the exit status, not the output.

Use `bash({ run_in_background: true, monitor: { filter: "FAILED|ERROR", max_events: 1 } })` for line-oriented shell output watchers such as dev servers, watch tests, and log tails, and add `durable: {}` when the watch should persist as a durable watcher (`watch:<name>`). The process keeps running; Xum wakes the parent when a line matches. The wake names the process but carries none of its output, so the parent reads the output with `task_await`.

Use a durable watcher (`bash({ run_in_background: true, monitor: { filter: "^CHANGED", durable: {} } })`) for periodic polling of external state (CI checks, mergeability, PR reviews, deployments, queue state) when a shell loop can detect the change, so zero model tokens are spent while waiting. Use background `task({ run_in_background: true, ... })` or `workflow_run({ run_in_background: true, ... })` when the watch needs model judgment, runs in a sub-agent or remote runtime, or composes with multi-phase workflow steps.

## Monitor contract

Every monitor must be bounded and idempotent. Before launching one, define:

- **Condition:** exact event that should complete the monitor (for example, all required CI checks passed, mergeability changed, Codex left a review, deployment became healthy).
- **Actual-state read:** exact command/API used to check state (`gh pr view`, `gh run list`, project CLI, HTTP endpoint, log command).
- **Cadence:** sleep interval between checks; use one blocking loop in the monitor, not repeated parent turns.
- **Bound:** max attempts or wall-clock deadline, and what terminal report says on timeout.
- **Idempotency key:** PR number, deployment id, run id, or another stable identifier so duplicate monitors are recognizable in the report/title.
- **Output policy:** report only state transitions, convergence, or blockers; do not stream noisy logs into the parent.
- **Wake cost:** every wake re-sends the whole conversation, and after an idle gap longer than the provider's prompt-cache lifetime (5 minutes by default on Anthropic) it is billed uncached. Let the script decide, print one line only when the agent must act, and filter on that line's prefix.

## Preferred patterns

### Raw bash output monitor

Use raw background `bash` with `monitor` when the condition is a complete line printed by one long-running shell process: dev servers becoming ready, watch-test failures, compiler errors, log-tail panics, benchmark failures, or other stdout/stderr signals.

```ts
bash({
  script: "make dev-server-sandbox",
  display_name: "Dev server sandbox",
  run_in_background: true,
  timeout_secs: 1800,
  monitor: {
    filter: "ready|listening|compiled|ERROR|FAILED|panic|EADDRINUSE",
    cooldown_ms: 1000,
    max_events: 3,
  },
});
```

Rules for `bash.monitor`:

- Keep the regex specific enough to avoid wake storms; use `max_events` for noisy logs.
- The wake carries no output lines. `task_await({ task_ids: ["bash:<id>"], timeout_secs: 0 })` returns, as a tool result, the output after the process's read cursor. Every read of the process moves that cursor, a filtered read or a read from another workspace included, so lines that an earlier read returned or dropped do not come back.
- A monitored process wakes the owner at settlement (exit, kill, timeout) even if the filter never matched, so a watcher script that dies unexpectedly cannot strand the agent. Pass `wake_on_exit: false` only when the exit itself is genuinely uninteresting. Monitors retired by `max_events` stop watching entirely and do not exit-wake, and explicit cancellation (`task_stop`, terminate without flush, workspace cleanup) deliberately produces no settlement wake — do not stop a task and then wait on its wake.
- For GitHub checks, mergeability, review state, deploy APIs, or other periodic polling, prefer a durable watcher (`monitor.durable`) with a shell loop that prints only on change (zero model tokens while waiting), or a background task/workflow monitor when model judgment or non-local runtimes are needed.

### Ad-hoc task monitor

Use a background `exec` task when the watch is specific to the current conversation:

```ts
task({
  agentId: "exec",
  title: "Monitor PR #123 CI",
  run_in_background: true,
  prompt: `
Task: Monitor PR #123 CI until it converges.

Loop guards:
- Desired state: all required checks pass, or a required check fails terminally.
- Actual-state read: gh pr checks 123 --watch=false --json name,state,conclusion,link.
- Cadence: sleep 60 seconds between checks.
- Bound: stop after 60 minutes or 60 attempts.
- Idempotency key: pr-123-ci.

Instructions:
1. Poll with a bounded shell loop.
2. Do not edit files or push commits.
3. When checks pass, call agent_report with a concise success summary and notable links, then return the same terminal status in the final response.
4. If a required check fails, call agent_report with the failing check names and links, then return the terminal failure in the final response.
5. If the bound expires, call agent_report with the last observed state and the next human decision needed, then return that timeout status in the final response.
`,
});
```

The parent may end its turn after the `task` tool returns. Xum will wake the parent when the monitor task calls `agent_report` or settles terminally.

### Parallel PR monitors

For PR readiness, run independent monitors in parallel when their state reads are independent:

- CI/checks monitor: required checks pass or fail.
- Mergeability monitor: merge state becomes clean/blocked/dirty.
- Review monitor: Codex/coder-agents review arrives, approves, or requests changes.
- Deployment monitor: preview/deployment health converges.

Each monitor should have a distinct title and idempotency key. Do not make the parent poll all monitors manually; let each monitor finish and wake the parent with a focused report.

### Durable workflow monitor

Use a workflow when monitoring must be reusable, resumable, or composed with other phases. A workflow can run in the background and own multiple bounded monitor steps. Workflow-owned child agents report through the workflow journal; the parent wakes when the workflow reaches a terminal result.

### Durable watcher

Add `monitor.durable` to a background bash call when a condition should be watched over hours or days across Xum restarts (a CI run, a PR, a deploy, a queue). **Use a durable watcher instead of a heartbeat whenever you want to watch or poll something over time**: the shell script runs for zero model tokens while nothing changes, and wakes the model only on matching lines. Xum saves the watcher under its `display_name`, which must be an identifier (up to 48 letters, digits, `.`, `_` or `-`, no spaces), starts the script again when it exits or after a restart, and wakes you only on matching lines. The filter is RE2 syntax (no backreferences or lookarounds) and sees the first 4096 characters of a line; `wake_on_exit` does not apply.

- Print only new events: every matching line is a wake.
- For a periodic check (a status API, a queue length), loop in the script and print a marker only when the result changes, with filter `^CHANGED`: `last=; while true; do now=$(gh pr view 123 --json state,mergeStateStatus -q '.state+" "+.mergeStateStatus'); if [ "$now" != "$last" ]; then echo "CHANGED $now"; last=$now; fi; sleep 300; done`. The first result wakes too, and so does the first one after the script restarts.
- Wakes start with a fresh context by default (`context: "reset"`; `"compact"` summarizes first, `"normal"` keeps it). A reset wake knows only the watcher's name and its run's task ID, so name the watcher for what it watches, and use `"normal"` when the wake turn needs the conversation.
- Watchers run on local and worktree runtimes only, never outside the sandbox, and not in sub-agent workspaces.
- `task_list` shows each watcher as `watch:<name>`; `task_stop` with that ID ends it. A watcher expires after `expires_in_hours`, in whole hours (default 168, 7 days; at most 8760, 1 year; 0 never expires), and `max_events` ends it (stops its run and removes it) once that match's wake is accepted.
- Xum restarts a script that exits after 30 s, then 60 s, 120 s and so on; after 5 exits in a row the watcher ends and wakes you once.

## Before finishing a response

A monitor is workspace-lifetime, not turn-lifetime: it can wake the agent after the current response is complete. Before sending a final response, review monitored tasks you started:

- Leave a monitor running only when a later wake-up is still useful and intentional.
- Terminate irrelevant monitors with `task_stop` using their `bash:<processId>` or `watch:<name>` task IDs.
- Explicit termination is cancellation: pending coalesced matches and undelivered synthetic wakes for that monitor are discarded, and no settlement wake fires. Natural process exit and timeout instead settle the monitor: one combined wake reports any pending matches together with the terminal status. Like every wake, it carries none of the output.
- Do not terminate unrelated long-running background processes merely because the current turn is ending; only clean up work whose future output no longer matters.

## Heartbeat fallback

Prefer a watcher (`monitor.durable` or a plain `bash` monitor) over a heartbeat for token efficiency. A watcher polls or watches in a shell script for zero model tokens and wakes you only when something changes; every heartbeat runs a full model turn, usually re-sending the entire conversation uncached on an idle workspace even when nothing happened.

A heartbeat is a rare backstop, never a polling loop or a liveness check:

- Use a watcher to wake promptly when the condition changes, instead of waking the model on a timer to re-check state.
- Never set a heartbeat to check that a monitor or watcher still runs: Xum wakes you when one ends or is lost.
- If you want a backstop, set at most one heartbeat at 24 hours with `contextMode: "reset"`.
- If a heartbeat polls something, move the poll into a durable watcher script so the model runs only when the script prints a matching line.

## Avoid these traps

- Do not create unbounded plain `while true` monitors without a deadline; for long-lived periodic watches, use a durable watcher (`monitor.durable`) with `expires_in_hours` (default 168 h) or `max_events`.
- Do not launch a raw background bash process without `monitor` and assume the parent will be woken automatically.
- Do not have multiple monitors watch the same idempotency key unless you intentionally want duplicate reports.
- Do not report every polling iteration. Report convergence, state transitions, failures, or timeout.
- Do not use monitors to hide work that the current answer depends on; use foreground/default mode or `task_await` when the next decision requires the result.
