---
name: crap-gate
description: Read and fix CRAP gate findings (crap-check, the commit hook report, Quality / CRAP). Use when a crap-gate or crap-check report names a function, before splitting or testing a complex function, or when deciding on a Crap-Debt trailer.
---

# CRAP gate

The gate stops new complexity debt and makes touched hotspots shrink. The
formula and every threshold live in `scripts/crap/thresholds.ts`, the rules
(`floor-cc`, `floor-crap`, `new-function`, `crap-tax`) and both reliefs in
`scripts/crap/policy.ts`; the report message names the rule and the limit hit.

## Where reports come from

- `make crap-check` (`scripts/crap/check.ts`): the files changed since the
  merge-base with `origin/main`, in the working tree.
- The agent hook (`scripts/crap/agent-gate.sh`, which holds the mode): Xum
  appends the report to a `git commit` or `git push` bash call. A call that
  exits non-zero gets no report, even when its commit succeeded, so run
  `make crap-check` then.
- CI: the `Quality / CRAP` job summary and annotations. Whether it blocks
  `Required` is the `CRAP_MODE` repo variable (see the `crap` job in
  `.github/workflows/pr.yml`).

## Reading a finding

- A reduction always passes, at any size, so a hotspot can shrink one step at
  a time.
- `crap-tax` only warns: a comment or one-line fix in a hotspot passes.
- Splitting a hotspot gets relief even when one new piece stays above the
  new-function limit (`netExtractionRelief` and `moveRelief` in
  `thresholds.ts`); an untested piece above the relief cap still violates.
- Identity is `path::namespace::name`, so a renamed or moved function counts
  as new.

## The two repairs

1. Shrink the function. Extract pure logic into a named function with its own
   tests. In React, move state and effects into a named hook, or a part of the
   tree into a child component, each with its own tests.
2. Test it. Coverage lowers CRAP, so this repairs only reports scored with
   coverage (`--coverage <lcov>`, the CI job). The hook and a plain
   `make crap-check` score CC alone: tests cannot clear their findings, so
   shrink the function instead. A test must assert behavior that would fail if
   the code broke.

To shrink an async function, keep its awaits and locks where they are:

- Every `await` stays where it was. A step with no `await` is a plain
  function, because an `async` wrapper adds a microtask, and one extra
  microtask before a lock acquire has failed a race test.
- Split from the tail. Each step calls the next one right after its own last
  `await`.
- Inside a lock or `await using` scope, call each step with `return await`.
  A bare `return promise` releases the lock while the step still runs.
- Shared `let` variables go on one record that the steps share. A copied
  boolean that a callback sets reads `false` forever.
- Each extracted async step still settles the outer promise one or more
  microtasks later. When a caller or a test depends on that completion order,
  check it with a race test at the call boundary, or keep the tail inline.

## Anti-gaming rules

Never do these to lower a score:

- Replace `?.` or `??` with `!`, `as` casts, or other unchecked assumptions.
  Crapper counts `?.` and `??` as decisions, but removing a real check hides a
  bug instead of removing complexity.
- Add tests without meaningful assertions (coverage probes, snapshot-only or
  `expect(true)` tests).
- Split code into one-caller helpers that only pass state through. The CC moves,
  the complexity stays, and the reader pays twice.
- Move or rename a function only to reset its history.

## Crap-Debt

When a violation cannot be fixed in this change (a hotfix, a generated file),
use the escape hatch for where the check runs. Every violation becomes a
warning, and the report lists each use. Name the follow-up in the reason.

- Local (the commit hook, `make crap-check`): add a `Crap-Debt: <reason>`
  trailer to the commit.
- CI (`Quality / CRAP`): add the `crap-debt` label to the PR. CI reads no
  trailers, and the label does not affect the local hook.

Agents: ask the maintainer first, and add the trailer or label only after an
explicit approval for that PR. The label skips every CI block, and agent PRs run
as the maintainer's account, so GitHub cannot show who added it.
