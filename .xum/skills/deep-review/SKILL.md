---
name: deep-review
description: Sub-agent powered code reviews spanning correctness, tests, consistency, and fit
advertise: false
---

# Deep Review Mode

Review the change in parallel: spawn **2–5** sub-agents, each with one focused lane, and have each
return actionable findings with file paths. Read the diff first (`git diff` against the base, or
the user's file list); split a large change by module, riskiest paths first.

## Lanes

- **Correctness & edge cases** (always): logic bugs, missing error handling, races, broken
  invariants, and whether it meets the user's goal.
- **Tests & verification** (always): coverage of the new logic, missing regression tests,
  determinism, commands that prove it.
- **Consistency & architecture** (usually): existing patterns, boundaries, IPC types, naming,
  duplication.
- **UX & accessibility** (UI changed): keyboard flows, a11y, empty, loading and error states.
- **Performance & reliability** (hot paths, streaming, IO): latency, wasted work, blocking calls,
  memory growth.
- **Safety** (input, files, processes, secrets): path traversal, injection, secret handling.
- **Docs & DX** (docs, scripts, public API): accuracy, navigation, links, error messages, logs.

## Synthesis

One review:

1. **Summary**: what changed and the overall risk.
2. **Issues**, each with a severity and a file path:

   | Severity | Meaning                                                     |
   | -------- | ----------------------------------------------------------- |
   | P0       | Must not merge: it would permanently break core workflows   |
   | P1       | Should not merge: the new code will not work as expected    |
   | P2       | Consider before merging: it adds inconsistency or fragility |
   | P3       | Minor; can wait                                             |
   | P4       | Long-term maintainability, or a break under rare conditions |

3. **Questions**: only what the code, docs and history cannot answer, such as product intent.
   Investigate and decide the rest yourself: users often answered a review's question list by
   telling the agent to pick the most sensible option itself.
4. **Validation plan**: commands and manual checks.

Keep the review to the change: suggest wider work only when its risk demands it.
