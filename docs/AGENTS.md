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
