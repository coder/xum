---
title: AGENTS.md
description: Agent instructions for AI assistants working on the Xum codebase
---

Lints, type checks and tests enforce most repo rules: run them and follow their messages. This file holds only what they cannot check.

## Project

- `xum`: Electron + React desktop app for parallel agent workflows; UX must be fast, responsive, predictable.
- Minor breaking changes are expected, but critical flows must allow upgrade↔downgrade without friction; skip migrations when breakage is tightly scoped.

## Commands

- bun only (`bun install`, `bun run`); the Makefile is the source of truth for commands (`make help`).
- Before pushing: `make static-check` (oxlint, typecheck, formatting, generated files; fix with `make fmt`) and `make lint-eslint` (the type-aware ESLint rules that only CI otherwise runs). Unit tests: `bun test <path>`.
- Xum sources `.xum/tool_env` before every `bash` call (elsewhere, `source .xum/tool_env`); use `run_and_report <step> <command...>` for multi-step validation and do not pipe or wrap its output.

## Public actions

- **Before creating or updating any PR, commit, or public issue**, read the `pull-requests` skill (`.xum/skills/pull-requests/SKILL.md`) for the attribution footer, the readiness loop and review-scope rules.
- Do not open a pull request unless the user explicitly asks; by default validate locally and commit.
- Do not submit updates to the Terminal-Bench leaderboard repo; give the user the commands instead.
- Agents must not add the `crap-debt` label or a `Crap-Debt:` trailer without the maintainer's explicit approval for that PR (agent PRs run as the maintainer's account).

## Design judgment

- Fetch bulk data in one IPC call, never an O(n) frontend→backend loop. IPC methods return backend types; the frontend may extend them with UI context but never redefines them. Frontend and backend ship together, so IPC may break freely.
- Frontend never synthesizes workspace IDs (`${project}-${branch}` is forbidden); consume the ID the backend returns.
- Self-healing: invalid persisted state (e.g. a malformed `chat.jsonl` line) is sanitized or filtered at load/request time, never allowed to brick a workspace or reach a provider request. Startup initialization never crashes the app (try/catch, timeouts, silent fallback).
- React Compiler is on: do not add `React.memo`, `useMemo` or `useCallback` for memoization; fix unstable references instead. Read the `react-effects` skill before adding a `useEffect`.
- Colocate subscriptions with the leaf that shows a fast-changing value (streaming stats, costs, timers) instead of passing it through parents. Prefer self-contained components that take an ID and compute the rest. Parents own persisted state; children announce intent. Access props as `props.field`.
- Types drive design: discriminated unions for state, `Record<Enum, Value>` for exhaustive maps, utility types for UI variants, `using` for processes and handles. Share constants from `src/constants/` or `src/common/constants/`, and never repeat a constant's value in a comment.
- No fire-and-forget `void asyncFn()` where other code observes the state, and no `setTimeout` or sleeps to coordinate when an explicit signal exists. Persist before updating memory so observers see a consistent order.
- Escape interrupts a stream unless focus is in an editable element without `data-escape-interrupts-stream`; React `stopPropagation` does not stop native `window` listeners, so use `stopKeyboardPropagation` (`@/browser/utils/events`).
- Optional tool inputs are `.nullish()`; handlers test them with `!= null`.
- Model IDs come from `src/common/constants/knownModels.ts`. Old `mux` names are compatibility contracts that live only in `src/common/compat/legacyMux.ts` and `src/node/compat/xumTransition.ts`.
- Dependencies come only from a lockfile: never `curl | sh`, `pip install`, `uvx`, unpinned `npx`/`bunx`, `npm install -g`, or a CI `bun install` without `--frozen-lockfile`.
- UI: no unrequested flourishes (animations, auto-dismiss, extra tooltips). Every operation has a keyboard shortcut, hidden on mobile. Check every UI change at ~375px. Icons are SVG (`lucide-react`, `src/browser/components/icons/`, `ToolIcon` in tool headers). Tooltips use the shared `Tooltip`/`TooltipIfPresent`, never a native `title`. Use theme color tokens (`src/browser/styles/theme-dark.css`), not hex values, and `counter-nums` for changing numbers.
- Comments explain why, and keep the user's rationale for a requested change.
- Tests check behavior (branching, invariants, user-visible results). Never add a test that only re-asserts copy, prompt text or a constant: if rewording the prose would fail it without a behavior change, delete it. No test is better than a tautological one.

{/* BEGIN @tanstack/oracles (template 4, condensed to this file's style) */}

## Oracle tests

`@tanstack/oracles` tests the design of the code it owns: laws enforced against an independent model (`tests/oracles/**/*.oracle.ts`).

- The laws (what the code promises, the authority for each promise, its limits) belong to the maintainers: propose a law, never adopt or change one without their approval. The production code an oracle owns is yours: write the fast, small, elegant version; any refactor that keeps every oracle passing is allowed, in proportion to the task.
- Probe the real code with small rerunnable scripts before you propose a law or report a finding. Each law is a "For every ..." sentence with its authority (docs, a test, a maintainer's decision); an undecided question is a limit.
- Oracle first: a bug becomes a law and a history that fail on the unchanged code, then fix production and show it green. Never weaken or quarantine an oracle (no skip, no `test.fails`, no loosened expectation, no off switch). The model states the rule a user relies on, never the code's algorithm, and each law has a calibration (a wrong answer its check must reject).
- Run oracles only through the gap check, `make test-oracles` (`ORACLE_GAPS_ARGS="--only <id>"` reruns chosen mutants), in the background with output to a log of its own; it ends with one `oracle-gaps: done` line. Stop a run only by its process ID.
- Green is not done: a gap is a change to owned code that no law notices, and no mutant is equivalent. Widen the histories or the check until the oracle sees it. Report bugs as classes: the rule broken and the measured share of generated inputs that break it.
- Read the skill in full first: `oracles-explore` to find or propose an oracle, `oracles-design` before you create or change an oracle or its owned code, `oracles-review` to review oracle work, `oracles-evaluate-review` to act on review findings (all under `node_modules/@tanstack/oracles/skills/`). Lint and typecheck each oracle file after you edit it (Vitest strips types).

{/* END @tanstack/oracles */}

- Scope the gap check to the change: after a change to an oracle (or its drivers, models, fixtures) or to owned code, run `make test-oracles-affected` and wait for its `oracle-affected: done <status>` line (oracle-gaps' own `done` line comes before the laws; on failure make adds its error line after it). From the diff since `git merge-base origin/main HEAD` and oracle-gaps' ownership analysis, it judges every mutant of a changed oracle (and of the owners of deleted lines), the mutants on changed lines of other owned sources, and the laws of oracles that import a changed file, each with only the owning oracles; when only a full check can judge the change (the oracle config, `tsconfig.json`, the gap check's recipe or packages) it says so and stops instead of starting hours of work: then run `make test-oracles`, or name what to check with `ORACLES=<name,...>`. `ORACLE_AFFECTED_ARGS=--dry-run` prints the plan. Run plain `make test-oracles` only to audit every oracle. CI runs no gap check: Test / Unit runs every oracle's laws (`make check-oracles`) only on a PR that changes code or build config.

**Oracles or tear.** Oracles are for module-level rules: a function or module whose result follows from its input, such as provider-output sanitization, the JSON Schema subset or merge-patch stringify. An end-to-end flow gets a tear model test, `tests/tear/<flow>.tear.ts`, never an oracle (maintainer decision, 2026-12-15). A flow is a sequence of steps through chat history files, sessions, streams, queues, tool calls or backends, where order and races matter. Each promise of a flow is an invariant of its tear test, and each invariant is proved by a planted bug that it catches. Read the tear skill (`node_modules/@anomaly/tear/skills/tear/SKILL.md`) in full and follow `tests/tear/history.tear.ts`. `make test-tear` runs every tear test. The gap check does not mutate for them, so the planted bugs are their coverage evidence.

## iOS App (ios/)

- `ios/` is a native SwiftUI client of the same server: it calls the OpenAPI REST routes (`POST /api/<ns>/<proc>`, `ios/Xum/Kit/APIClient.swift`) and decodes their JSON by hand. Its settings, workspace and chat actions, composer controls and slash commands mirror the web UI; where the two disagree, the web behavior is the reference.
- A significant change to settings (a section, option, config key or default), to a workspace or chat interaction (menu items, actions, composer controls, approval and question flows), or to the shape of a route that `ios/` calls updates the iOS app in the same PR. If that is not practical, say so in the PR description and file a follow-up issue that names the iOS files to change.
- No CI job builds or tests `ios/`, and the TypeScript types do not reach it: a renamed or reshaped field fails only at runtime on the phone. Before changing a route's input or output, search `ios/Xum` for the procedure name and its fields.
- Validate iOS changes with `xcodebuild test -project ios/Xum.xcodeproj -scheme Xum -destination "platform=iOS Simulator,name=<simulator>"`.
