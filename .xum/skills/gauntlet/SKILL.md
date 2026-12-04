---
name: gauntlet
description: Read and fix DRY and mutation gate findings (make dry-check, make mutate-check, Quality / DRY, Quality / Mutation). Use when a report names a new near-duplicate or a surviving mutant, or before you copy a function and edit the copy.
---

# Gauntlet gates

These gates sit next to the CRAP gate (`crap-gate` skill). They score only
the functions that your change touched, since the merge-base with
`origin/main`. Locally they only report. In CI, whether `Quality / DRY` and
`Quality / Mutation` block is the `DRY_MODE` and `MUTATION_MODE` repo
variables (see the `dry` and `mutation` jobs and `Required` in
`.github/workflows/pr.yml`).

## Accept markers

A finding can be correct and still on purpose. Accept it with a comment that
says why, next to the code, so the reviewer sees both:

```ts
// dry-duplicate-ok: v1 and v2 parsers must change apart
export function parseV2(input: string) {
```

```ts
// mutation-equivalent: m[2] is never "", so ?? and || agree
const cents = Number((m[2] ?? "").padEnd(2, "0"));
```

- Placement and parsing: `scripts/crap/markers.py`. A `dry-duplicate-ok:`
  marker goes on the changed function; one on the other, unchanged function
  does not count, because it would excuse every future copy.
- A marker without a reason accepts nothing. The report lists each accepted
  finding with its reason.
- Use a marker only after the repair below did not apply. A marker that only
  hides a missing test is gaming the gate.

## DRY gate

`make dry-check` (`scripts/dry/check.ts`) compares each changed function with
every production function in `src/`, using
[dryer](https://github.com/unclebob/dryer)'s structural similarity.
Thresholds: `scripts/dry/dryer_report.py`.

- Only pairs that the change made are findings. The gate does not track moves
  across files: a function moved into another file reports its old pairs
  again. Say so in the PR; it is not a new duplicate.

### Repair

1. If both functions must change together (one rule, one format, one
   protocol), extract the shared shape into one function and call it from both
   places.
2. If they only look alike and must change apart (two different domains that
   happen to share a shape today), keep both and add a `dry-duplicate-ok:`
   marker that says why.

Never merge two functions only to clear a DRY finding. A wrong abstraction
costs more than a copy.

## Mutation gate

`make mutate-check` (`scripts/mutate/check.ts`) makes small changes
("mutants") in the functions you changed, one at a time, with
[mutator](https://github.com/unclebob/mutator)'s rules, and runs the Bun unit
tests that import the file. A mutant that no test fails on "survived": no test
checks that behaviour. Test selection, timeouts and row statuses:
`scripts/mutate/mutate_report.py`; CI caps: `scripts/mutate/ci.ts`.

- The run caps the importing test files it uses (`MAX_TEST_FILES`). When
  more files import the source (a large service), it may pick suites that do not reach the
  changed function, so its survivors say little: run the mutants by hand
  against the suites that drive the function, and report each survivor as
  killed, equivalent or a gap.
- A baseline failure (exit 3) means a test file failed without a mutant, so
  the run dropped it. Fix that test first.
- Start with a small change: every site in a touched function runs.

### Repair

1. Write a test that fails for the mutant. Assert the behaviour that the
   mutant breaks (the boundary, the other branch), not the line.
2. If no input can tell the mutant from the original, it is equivalent. For
   example, `m[2] ?? ""` and `m[2] || ""` are the same when `m[2]` is never
   `""`. Add a `mutation-equivalent:` marker that says why.

Never change production code only to kill a mutant, and never add a test
without a real assertion. The CRAP gate's anti-gaming rules apply here too.
