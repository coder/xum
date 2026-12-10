---
name: gauntlet
description: Read and fix DRY and mutation gate findings (make dry-check, make mutate-check, Quality / DRY, Quality / Mutation). Use when a report names a new near-duplicate or a surviving mutant, or before you copy a function and edit the copy.
---

# Gauntlet gates

The DRY and mutation gates score only the functions your change touched. Each report ends with its
repair; this skill covers markers and the runs a report cannot judge.

## Accept markers

A correct finding can still be on purpose. Accept it with a comment that says why:

```ts
// dry-duplicate-ok: v1 and v2 parsers must change apart
// mutation-equivalent: the map holds arrays, never falsy, so ?? and || agree
```

- Placement and parsing: `scripts/crap/markers.py`. A `dry-duplicate-ok:` marker goes on the
  changed function (the first one in the finding); on the matched, unchanged one it accepts
  nothing, since it would excuse every future copy.
- Use a marker only after the repair did not apply. A marker that hides a missing test is gaming
  the gate.

## DRY gate

A function moved into another file reports its old pairs again. Say so in the PR; it is not a new
duplicate.

## Mutation gate

- Kill a survivor with a test that asserts the behaviour the mutant breaks (the boundary, the other
  branch), not the line.
- No input tells an equivalent mutant apart. The most common one is `x ?? fallback` to
  `x || fallback` where `x` is an object, array or Map: mark it rather than rewrite the expression
  to dodge the mutant.
- Every site in a touched function runs, so start with a small change.
- A partial run says little about its survivors: the report says "only the nearest test files ran
  for" a large source (`MAX_TEST_FILES`), or lists a dropped test (exit 3). A dropped test that
  fails without a mutant is broken: fix it first. One that hung or ran out of time left mutants
  unrun. Either way, run those mutants by hand against the suites that drive the function, and
  report each survivor as killed, equivalent or a gap.
