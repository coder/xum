---
name: crap-gate
description: Read and fix CRAP gate findings (crap-check, the commit hook report, Quality / CRAP). Use when a crap-gate or crap-check report names a function, before splitting or testing a complex function, or when deciding on a Crap-Debt trailer.
---

# CRAP gate

The gate stops new complexity debt and makes touched hotspots shrink. Each finding names its rule
and limit; the formula and thresholds are in `scripts/crap/thresholds.ts`, the rules and reliefs
in `scripts/crap/policy.ts`. The commit hook reports nothing when the bash call exits non-zero,
even if its commit succeeded: run `make crap-check` then.

Most violations are `floor-cc`, often one new branch in a large hotspot. Any reduction passes, so
move the new logic (or an older step) out until the function ends no higher than its base; it need
not get small in one change.

## Splitting an async function

Keep every `await` and lock where it was:

- A step with no `await` is a plain function. An `async` wrapper adds a microtask, and one extra
  microtask before a lock acquire has failed a race test.
- Split from the tail: each step calls the next one right after its own last `await`.
- Inside a lock or `await using` scope, call each step with `return await`. A bare
  `return promise` releases the lock while the step still runs.
- Shared `let` variables go on one record that the steps share. A copied boolean that a callback
  sets reads `false` forever.
- Each extracted async step settles the outer promise one or more microtasks later. When a caller
  or a test depends on that order, check it with a race test at the call boundary, or keep the
  tail inline.

## Anti-gaming rules

Never do these to lower a score:

- Trade a `?.` or `??` for an `as` cast or another unchecked assumption (`!` is already a lint
  error in production code). Crapper counts `?.` and `??` as decisions, but dropping a real check
  hides a bug instead of removing complexity.
- Add tests without meaningful assertions (coverage probes, snapshot-only or `expect(true)`
  tests).
- Split code into one-caller helpers that only pass state through. The CC moves, the complexity
  stays, and the reader pays twice.
- Move or rename a function only to reset its history (identity is `path::namespace::name`).

## Crap-Debt

For a violation this change cannot fix (a hotfix, a generated file), and only with the approval
AGENTS.md requires: a `Crap-Debt: <reason>` commit trailer turns violations into listed warnings
for the hook and `make crap-check`; CI reads no trailers, only the PR's `crap-debt` label. Name the
follow-up in the reason.
