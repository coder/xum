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

- Do not open a pull request unless the user explicitly asks; by default validate locally and commit.
- PR, issue and commit titles start with 🤖 and a prefix (`fix|feat|perf|refactor|tests|ci|bench|docs`). Bodies end with ``_Generated with `xum` • Model: `<modelString>` • Thinking: `<thinkingLevel>` • Cost: `$<costs>`_`` filled from `$XUM_MODEL_STRING`, `$XUM_THINKING_LEVEL` and `$XUM_COSTS_USD`.
- Reuse an open PR and keep its title and body describing the whole diff; never close or recreate it, enable auto-merge, or merge it yourself. After a push, wait for checks and review with `./scripts/wait_pr_ready.sh <pr_number>`.
- Do not submit updates to the Terminal-Bench leaderboard repo; give the user the commands instead.
- Agents must not add the `crap-debt` label or a `Crap-Debt:` trailer without the maintainer's explicit approval for that PR (agent PRs run as the maintainer's account).
