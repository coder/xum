---
name: bug-bash
description: Run an agent bug bash of the Xum web UI in the bug-bash sandbox (TesterArmy `e2e explore` charters, each in its own locked-down Docker container with a seeded `xum server`), then verify each finding with a failing repro test. Use when asked to "bug bash" Xum, run e2e explore agents, the MCP Apps suite or the story tests against the app, or try to break the app with AI explorers.
---

# Bug bash in the sandbox

**Findings are claims.** Report a bug only after its repro test fails for the reported reason.

The method (charters, triage, verify, report) is upstream's guide, `node_modules/.bin/e2e guide bug-bash` (it needs Node.js 22.22.3+ or 24.8+). This skill adds the Xum harness; where the two differ, follow this skill. Model-driven runs work only through the make targets below, each job in its own sandbox container: the host pause (`tests/bugbash/hostPause.ts`) refuses them anywhere else. The headers of `tests/bugbash/run.ts` (options, models, output, exit codes), `tests/bugbash/sandbox/launch.ts` (container, proxy, budget) and `tests/bugbash/aiMode.ts` (the app's AI) document the harness.

## 1. Prepare

- Host env: `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` and `BUGBASH_BUDGET_USD`. The runner reads the key only from `ANTHROPIC_API_KEY`: copy a key from another variable (for example `ANTHROPIC_AUTH_TOKEN`) there.
- `BUGBASH_BUDGET_USD` caps the whole run at list price. It is not a billing cap: the key's own limit is the backstop.
- To check the harness itself at $0 with no key: `make bug-bash-sandbox-check` and `make test-bugbash-repros-sandbox`.

## 2. Plan charters

Edit `tests/bugbash/charters.txt` (its header gives the format and the Xum rules), or pass a branch-specific file with `BUGBASH_ARGS="--charters <file>"`.

## 3. Run

```bash
make bug-bash BUGBASH_BUDGET_USD=9                                  # 6 charters x Sonnet 5.5
make bug-bash BUGBASH_BUDGET_USD=3 BUGBASH_ARGS="--only composer"   # one charter
make mcp-apps-e2e BUGBASH_BUDGET_USD=5                              # MCP Apps suite, $0.93 to $1.71 measured
make test-stories BUGBASH_BUDGET_USD=3                              # stories, Electron stories, agent repros: $3 per job
```

`make` itself exits 2 on any failure: the run's own exit code is the `Error N` in make's last line, and the header of `run.ts` says what it means.

Story and suite tests (`tests/stories/*.e2e.ts`, `tests/bugbash/mcpapps/mcp-apps.e2e.ts`) drive flows with `agent.act` in on-screen words and pin each outcome with an exact `expect`. Use `agent.assert(..., { vision: "only" })` for "is it on screen": the accessibility tree also lists off-screen nodes. Prove a new test fails on the old `dist/` before the fix lands.

Leftovers: a launch lists the job containers that crashed launches of this checkout left. `make bug-bash-sandbox-recover` removes those whose launcher is provably dead and exits 3 when it cannot tell for one. Check that container's `xum.bugbash.owner` and `xum.bugbash.checkout` labels with `docker inspect` before you `docker rm -f <id>` it. A SIGKILLed launcher also leaves `$TMPDIR/xum-bugbash-sandbox/<checkout>/<job>` and a `$TMPDIR/xum-bugbash-docker-*` folder: remove both by hand. A run without a verified image leaves a local image of about 1.4 GB: `docker image rm xum-bugbash-sandbox:inputs-<key>`.

## 4. Triage and verify

Follow the sections "5. Triage", "6. Verify" and "7. Report" of `e2e guide bug-bash`, with these Xum rules:

- `findings.md` names each charter's app AI mode. In mock mode, "Mock response: ..." replies and "model calls are disabled in mock AI mode" errors are expected, not bugs.
- Read the source (`src/browser/...`) before keeping a finding. Reject explorer mistakes first.
- A repro goes in `tests/bugbash/repros/<slug>.e2e.ts`, with exact `screen`, `browser` and `expect` steps where they work. `tests/bugbash/reproRules.test.ts` checks its tags; also tag `mock-only` a repro that needs a terminal, and drop `known-failure` in the PR that fixes the bug.
- Prove every repro: put the bug back in a scratch edit, rebuild, see `ASSERTION_FAILED` on the bug's own assertion, then remove the edit and see it pass.
- Run repros on the host with `make test-bugbash-repros`, one with `BUGBASH_REPRO_ARGS="repros/<slug>.e2e.ts"` (the Makefile comment above the target names the Node.js and Chromium it needs). With a key set, the repros without `mock-only` make paid app-model calls: add `BUGBASH_AI=mock` for none. `agent`-tagged repros run only in `make test-stories`.
- After fixing findings, rerun the bug bash on the changed behaviors until a round finds no regression, incomplete fix or new defect in changed code. File unrelated older bugs as issues.

## 5. Report

Report confirmed bugs first (title, expected vs actual, root cause `file:line`, steps, video path, repro test), then unverified risks, then rejected findings by reason, then the charters run and their cost.

When the `artifact` tool is available, write the report to `$XUM_SCRATCH_DIR/artifacts/bug-bash-report.md` and publish it. After each new round, update that same file and publish it again, so the Artifacts tab keeps one report with a version per round. The run folder is git-ignored and local, so the artifact is the copy the user can open. Without the tool, give the report in the chat reply.
