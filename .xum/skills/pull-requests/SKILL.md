---
name: pull-requests
description: Rules for opening, updating, reviewing and landing pull requests in this repo - attribution footer, titles and bodies, the readiness loop (Codex, CI, review threads), review-fix scope, and landing stacks through the merge queue
---

# Pull requests

## Attribution footer

Public work (issues/PRs/commits) must use 🤖 in the title and include this footer in the body:

```md
---

_Generated with `xum` • Model: `<modelString>` • Thinking: `<thinkingLevel>` • Cost: `$<costs>`_

<!-- mux-attribution: model=<modelString> thinking=<thinkingLevel> costs=<costs> work=<work> -->
```

Always check `$XUM_MODEL_STRING` and `$XUM_THINKING_LEVEL` via bash before creating or updating PRs, and include them in the footer if set.

`bun scripts/pr_cost.ts` prints the values for `costs=` and `work=`. Never use `$XUM_COSTS_USD`: it is the session's lifetime total, so in a long chat every PR would claim the cost of all earlier ones.

- **New PR**: run it on the PR branch without arguments. It counts from the turn that created the branch. If the work started in an earlier turn, or the branch is older than the work, pass the start time instead (`xum tool session_history --scope project --action search --query <text>` shows each message's `ts`).
- **Update**: pass the `work=` value from the PR body, so the cost covers all work on the PR. If the last span is this chat's and it did nothing else since, first drop that span's `..<end>`: it then runs to now. After other work, or in another chat, append `,<time the work on this PR resumed>`, or `,now` when that is the current turn.
- A comment without `work=` holds a session total: discard its number and start as for a new PR. If another chat did that work, add its span, or treat the cost as unknown.
- Sub-agents count automatically. For a workspace that `xum run` started for this PR, append `,<workspace ID>@<start>`.
- A turn counts in full. If a counted turn also worked on another PR, write `$<costs> (shared with #<number>)`.
- When the script fails or the cost is unknown, write `Cost: unknown` and `costs=unknown`, and keep an existing `work=`.

Scheduled automation (non-AI) commits and PRs from GitHub Actions workflows use this footer instead, since model/thinking/cost do not apply:

```md
---

_Automated by the `<workflow-name>` workflow (GitHub Actions)._

<!-- xum-attribution: workflow=<workflow-name> -->
```

## Titles and bodies

- Title: `🤖 <prefix>: <summary>` with a prefix from `fix|feat|perf|refactor|tests|ci|docs|bench`. `tests:` covers test-only changes (helpers, flaky-test fixes, stories); `ci:` covers CI config.
- PRs squash-merge into `main`: the title and body become the commit, so branch commits need no convention.
- The title and body describe the whole diff against the base, not the last push. On updates, fold detail that no longer matters into a `<details>` toggle.
- Body sections, each only when it says something the diff does not: Summary (one paragraph); Background (why, and links to issues or PRs); Implementation (novel or unclear parts, high level); Validation (change-specific steps, never "ran tests" or what PR checks already prove); Screenshots; Risks (required for intricate logic: severity and affected areas); Pains (only after several iteration cycles: what slowed planning, implementation or validation).
- Build the body in `PR_BODY=$(mktemp /tmp/pr-XXXXXX.md)` and pass `--body-file "$PR_BODY"`. A fixed path such as `/tmp/pr-body.md` races with other agents.
- A PR that changes UI shows it: cropped screenshots of each main change and its states (pending, error, done), dark theme, plus light theme only when colors or contrast matter and a 375px shot when the narrow layout changed. Capture from the real app (`verify-xum` skill) or a story. Host them on an orphan branch `pr-assets/<pr number>` that holds only the images, never on the PR branch (the squash merge would land them in main), embed them by commit SHA (`https://raw.githubusercontent.com/coder/xum/<sha>/<file>`), and keep that branch after the merge.

## Lifecycle

- Before opening a PR, check that the branch name fits the work and the base is right; rebase onto `main` when the work started from another PR's branch.
- Reuse the open PR; never close or recreate it without instruction. Once a branch is on the remote, commit and push each completed change set before you respond. Force-push minor updates; otherwise add a commit so the timeline stays readable.
- Open a PR ready for review when it is meant to land, not as a draft: Codex does not review drafts, and `gh pr ready` reruns every PR job (the `pull_request` types in `.github/workflows/pr.yml`).
- **Never merge, enqueue or enable auto-merge unless the user explicitly asked you to land the PR.**
- Use `gh stack` for stacked PRs and keep every PR linked in the native stack, not only chained by base branch.
- Compaction summaries and checkpoints record whether a PR exists and the remote state (CI, reviews, divergence).

## Before the first push of a fix

- Find every other code path that reads the same input or makes the same decision: search for the function, the constant, the file name and the error text. Make each one agree with the fix and cover it with a test, or say in the PR body why it does not need the change. For a CI path filter, list every file the job reads (configs, `Makefile`, `package.json`, `bun.lock`, the workflow file) and check that a change to each one triggers the job.
- For an iOS feature or route change, check **Try the demo**. Follow a badge or setting into its detail, exercise the action, then reopen it. Keep offline fixtures and updates in `ios/Xum/Demo/` consistent and cover the behavior in `ios/XumTests/Demo*`. If the action needs an external service, keep it unavailable and note that limit in the PR.
- Asked to fix a CI failure: reproduce it locally and get it green there first.

## Readiness loop

> PR readiness is mandatory. A PR is fully ready only when (1) Codex approved it (a thumbs-up on the description or an approval comment), (2) every review thread from every reviewer is resolved, and (3) every required check passes. `./scripts/wait_pr_ready.sh <pr_number>` exiting 0 covers all three, except that its pass on Codex usage limits is no approval (early-stop case 4); `gh pr checks` does not (it dedups check names and can hide a failure). You MUST NOT report success or leave the loop before then, except in an early-stop case below. An early stop is never success: report it as incomplete.

While a PR exists:

1. Push your fixes, one push per review round. Each push starts a Codex review, and a pushed head that Codex reviews without a security receipt costs a second round (the security review that `wait_pr_codex.sh` requests), so batch every fix for a round into one push.
2. Comment `@codex review`.
3. Run `./scripts/wait_pr_ready.sh <pr_number>`. `wait_pr_checks.sh` and `wait_pr_codex.sh` run one gate each, for debugging; each script's header gives its exits and output.
4. Read every review, review comment and issue comment from every reviewer and bot, not only Codex. Address each finding, or reply with the reason it is wrong (a reasoned rejection resolves it), then resolve the thread with `./scripts/resolve_pr_comment.sh <thread_id>`. Reply to `coder-agents-review` before resolving its threads (inline, or one PR comment listing each finding ID and your response), then request a new round with `/coder-agents-review`: the bot treats a resolved, unanswered finding as a blocked round.
5. On failing checks or mergeability, fix locally, push, and repeat.

**Never hand-write a `while … sleep` loop over `gh pr view`, `gh pr checks` or the Codex comments.** Wait with `wait_pr_ready.sh` (or `wait_pr_codex.sh`) for reviews and `./scripts/watch_pr_state.sh <pr>... [--queue]` for checks, a stack or the queue. Hand loops keep appearing in sessions and fail silently, for example by counting an invalid `gh pr view --json` field as "pending".

When a required gate fails while the signal it checks is green (Codex approved, the tests pass), run `git fetch origin` and `git log origin/main -- <the gate's scripts>`, and read the gate at `origin/main`, not in your checkout. A rerun of the job replays the old merge commit, so it cannot pick up a gate fix on main; a new `pull_request` event (a push, or merging `origin/main` into the branch) runs on a fresh merge ref.

Stop the loop early in four cases. In each, leave a PR comment that states the reason, then pause for human direction:

1. The reviewer misunderstands the intended change, and more rounds will only add churn.
2. The loop does not converge. Each round must shrink the set of findings. If the same area produces new findings round after round, the design is the problem: do not add more mechanism; simplify the design or reduce the scope.
3. The next fix grows the scope (below). Report what you fixed, what you deferred, and how to split the PR.
4. Only a human can clear the remaining blocker, such as a required approving review or Codex usage limits.

### Review fixes and scope

The PR must stay the change it started as. Classify each fix before you make it:

1. It repairs a defect this PR introduced: fix it here, whatever its size. If that fix needs a new module, on-disk artifact, persisted field or subsystem, remove the surface from this PR instead of growing it.
2. It is small and stays inside the behavior and files of the original change: fix it here.
3. It adds a new module, on-disk artifact, persisted field or subsystem, or it is larger than the original change without repairing a defect this PR introduced: that is scope growth. Reply on the thread with the intended fix, resolve it, and deliver the fix as a stacked PR (`gh stack`) or a tracked follow-up.
4. It needs corrupted persisted state, a narrow crash window or a second racing backend (for example `XUM_ALLOW_MULTIPLE_INSTANCES`): classify the defect, not its trigger. If this PR added the failing code or removed a defense, fix it here; if the defect predates the PR, defer it as in 3.
5. The finding is wrong or the behavior is intended: reply with the reason and resolve the thread.

Deferred does not mean fixed: every deferred fix needs a stacked PR, an issue, or a note in the PR description.

## Landing a stack through the merge queue

- `gh stack merge <stack#> --yes` only adds the stack to the queue; "all or nothing" covers that step, not the landing. The queue merges in groups: a failed group removes its PR (removal reason `failed_checks`) and every PR above it (`stack_invalidated`), while the PRs below stay merged.
- After the enqueue, watch every member with `./scripts/watch_pr_state.sh <pr>... --queue` until each is merged or removed.
- Before you touch the stack, read each removed member's state, head and base. A member whose base branch was deleted can be closed instead of rebased: reopen it and retarget it to `main` before you push anything above it.
- When a lower PR merged, GitHub rebases the removed PRs onto `main`: wait for `Required` and a new Codex review on their new heads. When the bottom PR failed, the heads do not change: fix the failure or confirm it is a flake. Then run `gh stack merge` again; it re-adds only the PRs that did not merge.
- An enqueue that exits 4 with `Required status check "Required" is expected` added nothing: one member's head has no `Required` run yet.
