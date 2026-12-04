---
title: AGENTS.md
description: Agent instructions for AI assistants working on the Xum codebase
---

**Prime directive:** keep edits minimal and token-efficient—say only what conveys actionable signal.

## Project Snapshot

- `xum`: Electron + React desktop app for parallel agent workflows; UX must be fast, responsive, predictable.
- Minor breaking changes are expected, but critical flows must allow upgrade↔downgrade without friction; skip migrations when breakage is tightly scoped.
- **Before creating or updating any PR, commit, or public issue**, you **MUST** read the `pull-requests` skill (`agent_skill_read` in Xum; `.xum/skills/pull-requests/SKILL.md` elsewhere) for attribution footer requirements and workflow conventions. Do not skip this step.

## External Submissions

- **Do not submit updates to the Terminal-Bench leaderboard repo directly.** Only provide the user with commands they can run themselves.

## Repo Reference

- Core files: `src/desktop/main.ts`, `src/desktop/preload.ts`, `src/browser/App.tsx`, `src/node/config/index.ts`.
- Up-to-date model names: see `src/common/constants/knownModels.ts` for current provider model IDs.
- Persistent data: `~/.xum/config.json`, `~/.xum/src/<project>/<branch>` (worktrees), `~/.xum/sessions/<workspace>/chat.jsonl`.
- Rename compatibility is centralized in `src/common/compat/legacyMux.ts` and `src/node/compat/xumTransition.ts`; do not add scattered `mux` fallbacks. Project-local `.xum/` is canonical, `.mux/` is a read fallback, and stable external IDs remain compatibility contracts.

## Documentation Rules

- No free-floating Markdown. User docs live in `docs/` (read `docs/README.md`, add pages to `docs.json` navigation, use standard Markdown + mermaid). Developer notes belong inline as comments.
  - Exception: the `rfc` folder contains human-written RFCs for implementation planning.
- For planning artifacts, use the `propose_plan` tool or inline comments instead of ad-hoc docs.
- Do not add new root-level docs without explicit request; during feature work rely on code + tests + inline comments.
- Vercel AI SDK docs live in `/tmp/ai-sdk-docs/**.mdx` once `./scripts/update_vercel_docs.sh` has fetched them; never browse `https://sdk.vercel.ai/docs/ai-sdk-core` directly.

### Code Comments

- When delivering a user's request, leave their rationale in the code as comments.
- Generally, prefer code comments that explain the "why" behind a change.
- Still explain the "what" if the code is opaque, surprising, confusing, etc.

## Key Features & Performance

- Core UX: projects sidebar (left panel) and workspaces on local, worktree, SSH, Docker, devcontainer or Coder runtimes (`src/node/runtime/`).
- Fetch bulk data in one IPC call—no O(n) frontend→backend loops.
- **React Compiler enabled** — auto-memoization handles components/hooks; do not add manual `React.memo()`, `useMemo`, or `useCallback` for memoization purposes. Focus instead on fixing unstable object references that the compiler cannot optimize (e.g., `new Set()` in state setters, inline object literals as props).
- **useEffect** — Before adding effects, consult the `react-effects` skill (`.xum/skills/react-effects/SKILL.md`). Most effects for derived state, prop resets, or event-triggered logic are anti-patterns.

## Tooling & Commands

- Package manager: bun only. Use `bun install`, `bun add`, `bun run` (which proxies to Make when relevant). Run `bun install` if modules/types go missing.
- Makefile is source of truth (new commands land there, not `package.json`).
- Primary targets: `make dev|start|build|lint|lint-eslint|lint-fix|fmt|fmt-check|typecheck|test|test-integration|clean|help`.
- `make lint` and `make static-check` run oxlint with `.oxlintrc.json`, which mirrors the `eslint.config.mjs` rules oxlint supports (seconds, under 1 GiB). When you change lint rules, change both configs; `make check-oxlint-config` (part of `static-check`) fails when they apply different rules to any file. Type-aware ESLint rules fail only in CI; to check them before pushing, run `make lint-eslint` (oxlint plus ESLint on the files changed since the merge base with origin/main, about 3 GiB). `make lint-full` lints all files with both and waits while another full ESLint run is active on the machine; use it only when you need full coverage, since one run takes minutes and ~8 GiB.
- CI runs `make static-check-full`, which lints all files with oxlint and ESLint (`lint-full`) and adds the targets in its Makefile prerequisites (including docs link checking via `mintlify broken-links`) to the rest of `static-check`.
- Xum sources `.xum/tool_env` before every `bash` tool call; in other harnesses, `source .xum/tool_env` first. Use `run_and_report <step_name> <command...>` when running multiple validation steps in one call.
- Do not pipe/redirect/wrap `run_and_report` output; keep helper markers intact so Xum can show clean step status.
- CRAP gate: `make crap-check` scores the functions you changed. When it (or the report after an agent `git commit`/`git push`) names a function, read the `crap-gate` skill (`.xum/skills/crap-gate/SKILL.md`) before fixing it. In block mode, `Quality / CRAP` violations fail `Required`. Agents must not add the `crap-debt` label or a `Crap-Debt:` trailer without the maintainer's explicit approval for that PR: the label skips every CI block (the trailer skips only local checks: the commit hook and `make crap-check`), and agent PRs run as the maintainer's account, so GitHub cannot tell who added them.
- DRY and mutation gates: `make dry-check` reports near-duplicate functions that your change makes, and `make mutate-check` reports mutants in the functions you changed that the unit tests do not kill. CI warns unless the `DRY_MODE` or `MUTATION_MODE` repo variable is `block`. Before you fix a finding or accept one with a marker, read the `gauntlet` skill (`.xum/skills/gauntlet/SKILL.md`).
- To wait on PR checks, a stack or the merge queue, run `./scripts/watch_pr_state.sh <pr>... [--queue]` instead of a hand-written polling loop. It prints each state change, ends on every final state (merged, removed from the queue, closed, failed, ready) and exits 2 on a read it cannot classify. It prints states, counts and GitHub IDs, not check names: after `failed`, list the head commit's checks with `gh pr view <pr_number> --json statusCheckRollup`. The failed count also includes the failures on GitHub's merge commit, which that read does not list, so the count names how many of them there are.

## Dependencies & Supply Chain

- Every dependency comes from a lock: JS from `bun.lock` (the published package ships an `npm-shrinkwrap.json` generated from it), Python tools from the `pyproject.toml` dependency groups and `uv.lock`, Mintlify from `scripts/mintlify/bun.lock`, downloaded binaries by sha256, and GitHub Actions by commit SHA (`make pin-actions`).
- Never add an unlocked install: `curl | sh`, `pip install`, `uvx`, `uv run --with`, `npx`/`bunx` of a package that no lockfile pins, `npm install -g`, or `bun install` without `--frozen-lockfile` in CI. Add the tool to a lockfile instead, and run Python tools with `uv run --locked --only-group <group>`.
- New releases wait 7 days (`minimumReleaseAge` in each `bunfig.toml`, `exclude-newer` in `pyproject.toml`), exact pins included. Installs from an existing lock keep its versions. To take a newer release on purpose (a security fix), list the package in `minimumReleaseAgeExcludes` (bun) or `exclude-newer-package` (uv).
- Pin a downloaded binary by the sha256 of your own download, and check it against the digest GitHub computed at upload (`gh api repos/<owner>/<repo>/releases/tags/<tag> --jq '.assets[] | .name + " " + .digest'`).

## Browser Automation

Use `agent-browser` for web automation. Run `agent-browser --help` for all commands.

Core workflow:

1. `agent-browser open <url>` - Navigate to page
2. `agent-browser snapshot -i` - Get interactive elements with refs (@e1, @e2)
3. `agent-browser click @e1` / `fill @e2 "text"` - Interact using refs
4. Re-snapshot after page changes

Never `open` a URL that carries a token or another credential: it is readable in the command line, and every `agent-browser` session has a loopback WebSocket stream and Chrome has a DevTools port, with no credential on either. To open an authenticated dev-server sandbox, use the recipe in the `dev-server-sandbox` skill.

## PR Workflow

- When checking PR readiness, audit **all** PR reviews, review comments, and issue comments from every reviewer/bot (including `coder-agents-review`), not just Codex; address or explicitly resolve them before declaring readiness.
- If a PR has `coder-agents-review` feedback, address it and reply before resolving: either reply inline on each finding or leave a PR comment that explicitly lists each finding and your response. Do not silently resolve those threads.
- If a PR has Codex review comments, address + resolve them, then re-request review by commenting `@codex review` on the PR.
- Prefer `gh` CLI for GitHub interactions over manual web/curl flows. Use `./scripts/wait_pr_ready.sh` for readiness: `gh pr checks` deduplicates names across check suites and can hide failures.
- A PR that changes UI shows it: put cropped screenshots of each main UI change (and its states, such as pending, error and done) in the PR body, so a human can review it without running the branch. Use the dark theme; add light-theme shots only when the change is interesting across themes (colors, contrast). Capture from the real app (`verify-xum` skill) or a story, crop to the changed area, and add a 375px shot when the narrow layout changed. Host the images on an orphan branch `pr-assets/<pr number>` that holds only them, never on the PR branch (the squash merge would land them in main), and embed them by commit SHA (`https://raw.githubusercontent.com/coder/xum/<sha>/<file>`). Keep that branch after the merge so the links keep working.
- User preference: use `gh stack` to manage GitHub-native stacked PRs; keep every PR linked in the native stack, not just chained by base branches.

- User preference: when work is already on an open PR, push branch updates at the end of each completed change set so the PR stays current.
- **PR creation gate:** Do **not** open/create a pull request unless the user explicitly asks (e.g., "open a PR", "create PR", "submit this"). By default, complete local validation, commit/push branch updates as requested, and let the user review before deciding whether to open a PR.

> PR readiness is mandatory. You MUST keep iterating until the PR is fully ready.
> A PR is fully ready only when: (1) Codex confirms approval (thumbs-up reaction on the PR description or an approval comment like "Didn't find any major issues"), (2) all review threads from every reviewer are resolved, and (3) all required CI checks pass.
> You MUST NOT report success before these conditions are met. You MUST NOT stop the loop before these conditions are met, except in the early-stop cases below. An early stop is never success. Report it as incomplete.

When a PR exists, you MUST remain in this loop until the PR is fully ready or an early-stop case below applies:

1. Run local validation (`make static-check` and targeted tests as needed).
2. Push your latest fixes.
3. Request review with `@codex review`.
4. Run `./scripts/wait_pr_ready.sh <pr_number>` (which must execute `./scripts/wait_pr_checks.sh <pr_number> --once` while checks are pending).
5. If any reviewer leaves comments, address them (reply before resolving `coder-agents-review` findings, as above), resolve threads with `./scripts/resolve_pr_comment.sh <thread_id>`, push, and repeat.
6. If checks/mergeability fail, fix issues locally, push, and repeat.

Stop the loop early in four cases. In each case, leave a PR comment that states the reason, then pause for human direction:

1. The reviewer misunderstands the intended change, and more rounds will only add churn.
2. The loop does not converge. Each round must shrink the set of findings. If the same area produces new findings round after round, the design is the problem. Do not add more mechanism. Simplify the design or reduce the scope.
3. The next fix grows the scope (see below). Report the state with a split proposal: what you fixed, what you deferred, and how to split the PR.
4. The remaining blocker is one only a human can clear, such as a required approving review or Codex usage limits.

### Review fixes and scope

The PR must stay the change it started as. Before you fix a finding, compare the fix with the original change and classify it:

1. If the fix repairs a defect that this PR introduced, fix it in this PR. Size does not matter here. If that fix needs a new module, on-disk artifact, persisted field, or subsystem, remove the surface from this PR instead of growing it.
2. If the fix is small and stays inside the behavior and files of the original change, fix it in this PR.
3. If the fix adds a new module, on-disk artifact, persisted field, or subsystem, do not fix it here. The same applies if the fix is larger than the original change and does not repair a defect that this PR introduced. This is scope growth. Reply on the thread with the intended fix and resolve the thread. Deliver the fix as a stacked PR (`gh stack`) or a tracked follow-up.
4. If the finding needs corrupted persisted state, a narrow crash window, or a second racing backend (for example `XUM_ALLOW_MULTIPLE_INSTANCES`), classify the defect, not its trigger. If this PR added the failing code or removed a defense, fix it here. If the defect existed before this PR, defer it the same way.
5. If the finding is wrong, or the behavior is intended, reply with the reason and resolve the thread. A reasoned rejection is a valid resolution.

Deferred does not mean fixed. Every deferred fix must have a follow-up: a stacked PR, an issue, or a note in the PR description.

## Testing: HistoryService

HistoryService is pure local disk I/O. **Always use a real instance** via `createTestHistoryService()` (`src/node/services/testHistoryService.ts`) rather than mocking.

- Partial message lifecycle (`readPartial` / `writePartial` / `deletePartial` / `commitPartial`) is part of HistoryService; there is no separate PartialService.
- For pre-seeded data: call `historyService.appendToHistory()` in `beforeEach`
- For error injection: use real instance + `spyOn(historyService, "method").mockRejectedValueOnce(...)`
- For call tracking: `spyOn(historyService, "method")` without `mockImplementation` — real impl runs, calls are recorded
- For assertions: read history back with `getHistoryFromLatestBoundary()` or `getLastMessages()` instead of checking mock calls

## Refactoring

- Use `git mv` to retain history when moving files.

## Self-Healing & Crash Resilience

- Prefer **self-healing** behavior: if corrupted or invalid data exists in persisted state (e.g., `chat.jsonl`), the system should sanitize or filter it at load/request time rather than failing permanently.
- Never let a single malformed line in history brick a workspace—apply defensive filtering in request-building paths so the user can continue working.
- When streaming crashes, any incomplete state committed to disk should either be repairable on next load or excluded from provider requests to avoid API validation errors.
- In `src/node/services/memorySecretRedaction.ts`, do not add a pass that rewrites redaction output after the existing passes: an output change after a context-dependent pass (URL userinfo bounds, cookie frames) can make inputs that redact stably redact differently on a second pass (#8126), and whether position-tracked removal is allowed is open in #8143.
- **Startup-time initialization must never crash the app.** Wrap in try-catch, use timeouts, fall back silently.
- **`server.lock` liveness is decided by process identity** (pid, start time, boot id, PID namespace and platform; `judgeHolder()` in `src/node/utils/concurrency/processLiveness.ts`), except that a lock with this process's own pid is live only if this process wrote it. The `/version` probe (`src/node/services/xumBackendProbe.ts`) covers only what identity cannot decide, for example macOS, Windows, locks from older builds, and identity that is incomplete or unreadable. Do not add more liveness heuristics (timeouts, extra probes, process-state guesses) to `src/node/services/serverLockfile.ts` or the probe. A lock reader never deletes a lock: `acquire()` replaces a stale one, and its owner's `release()` removes it.

## Agent Plugins

- Plugin install-method choice is a Draft (`rfc/20261106_plugin-install-method-choice.md` at commit `4a1cf82e1da83bfabc04c340c8f080e2fc3eb7e4` of branch `plugin-install-method-choice-parked`). Before anyone builds it, its design must cover what every other Xum build does to a plugin whose saved manifest that build does not load: hook trust, OAuth sign-ins, the registry row and updates. Never repair state that another build changed: fail closed and let a reinstall review it.
- Hostile repositories and slow `realpath` (plugin staging, the marketplace list): the fixed limits are the design. A marketplace path has at most 32 folders, a staged tree at most 64 levels, the list checks entry folders with `lstat` before `realpath`, and staging checks links only after the walk. Do not add a rule for each new way a hostile repository's paths or links can make `realpath` slow: a preview that the user started can be slow on a hostile repository.
- "Update all" review queue (Settings → Plugins, `useUpdateReviewQueue`): do not add mechanism for a palette "Update All Plugins" run that races an open Plugins section. The premise "the section must stay consistent with any palette intent at any time" is banned. The palette cannot open over the Settings dialog (the `isDialogOpen()` gate in `App.tsx`), and `installService.update` refuses a capability-changing update that comes without a consent, and a consent whose `fromSha` is not the installed `lockedSha`, so no capability-changing update applies without current consent. Decline findings that need such a guard.

## Command Palette & UI Access

- Palette shortcuts are `OPEN_COMMAND_PALETTE` and `OPEN_COMMAND_PALETTE_ACTIONS` (opens in `>` command mode) in `src/browser/utils/ui/keybinds.ts`.
- Palette covers workspace mgmt, navigation, chat utils, mode/model switches, slash commands (`/` for suggestions, `>` for actions).

## Styling

- Never use emoji characters as UI icons or status indicators; emoji rendering varies across platforms and fonts.
- Never use CSS `zoom`: Safari and Chromium lay a zoomed element out differently, and iPhone Safari painted a Mermaid diagram far outside its frame (`local/no-css-zoom`, `make check-no-css-zoom`). Size the element with explicit pixels computed in code (see `mermaidDiagramBox.ts`). Tag a story `webkit` when its layout must hold in Safari: `make test-storybook-webkit` plays those stories in WebKit (CI runs it in `Test / Storybook`). Tag it `paint-check` instead when it shows a Mermaid diagram: the runner waits for the diagram to render, compares its paint with its box, and fails a story whose diagram does not render or whose hiding changes almost no pixels inside its box (below `MIN_INK_PIXELS` in `.storybook/test-runner.ts`: it is off screen, under a hidden parent or an overlay, or clipped away). The runner does not look for a diagram in an untagged story, so tag every story that shows one, and it does not check a broken or extra diagram that mounts after its wait has returned. A story tagged `!test` is skipped by the default Chromium run (`make test-storybook`), so only the WebKit run checks it. WebKit repairs a stale layout at the first screenshot, so the at-rest check cannot see the state right after an interaction: a story that changes the diagram (zoom, resize) must call `expectNoDiagramInkOutsideBox()` right after it, as `MarkdownRenderer.stories.tsx` does after "+".
- Prefer SVG icons (usually from `lucide-react`) or shared icon components under `src/browser/components/icons/`.
- For tool call headers, use `ToolIcon` from `src/browser/features/Tools/Shared/ToolPrimitives.tsx`.
- If a tool/agent provides an emoji string (e.g., todo-derived status or `displayStatus`), render via `EmojiIcon` (`src/browser/components/icons/EmojiIcon/EmojiIcon.tsx`) instead of rendering the emoji.
- If a new emoji appears in tool output, extend `EmojiIcon` to map it to an SVG icon.
- Color tokens are defined in `src/browser/styles/theme-dark.css` (`@theme` block); `globals.css` holds the other themes' overrides. Reference via CSS variables (e.g., `var(--color-plan-mode)`), never hardcode hex values.
- Tooltips must use the shared `Tooltip`/`TooltipIfPresent` components, not native `title` attributes. Native titles create duplicate OS tooltips and cannot be z-indexed; shared tooltips portal above clipped containers.
- For incrementing numeric UI (costs, timers, token counts, percentages), use semantic numeric typography utilities (`counter-nums` / `counter-nums-mono`) to prevent width jitter.
- Choose `counter-nums-mono` only when monospace is an intentional visual style (e.g., terminal/telemetry), not merely as a workaround.
- Use `min-w-[Nch]` only when reserving layout width is intentional and separate from tabular numeral stability.
- **Always verify UI at mobile widths.** When adding or changing UI, check how it renders in a narrow/mobile viewport (~375px), not just desktop. Tool cards size via `@container` queries, so test the narrow container layout (Storybook `mobile1` viewport or a resized window). Watch for: badges/labels stretching to fill grid cells, `auto` grid columns inflated by `whitespace-nowrap` text (starves sibling columns and pushes content off-screen), and right-edge overflow. Truncating text belongs in `minmax(0,1fr)` cells. Add a pinned-viewport story per the Storybook responsive/Pixel validation rule below when a breakpoint matters.

## Security: Renderer HTML & XSS

- Treat repo-controlled strings (file paths, diff content, branch names, commit messages) as attacker-controlled input.
- Never render attacker-controlled data through `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, or `insertAdjacentHTML`.
- Prefer React element trees for highlighting (split + `<mark>` nodes) so React escaping stays in effect.
- If raw HTML/SVG rendering is unavoidable (e.g., Shiki/Mermaid), require explicit sanitization/hardening and document the trust boundary with a `SECURITY AUDIT` comment at the sink.
- Checks of repository-controlled plugin rows (backups, marketplaces) must reuse the installer's own rules (source parser, subfolder, ref, `reviewUrlOf`, `pointsAtThisMachine`) instead of a separate grammar. A restore must not make git contact a host that only the backup names, except through a plain https URL that the user reviews.

## TypeScript Discipline

- Ban `as any`; rely on discriminated unions, type guards, or authored interfaces.
- Use `Record<Enum, Value>` for exhaustive mappings to catch missing cases.
- Apply utility types (`Omit`, `Pick`, etc.) to build UI-specific variants of backend types, preventing unnecessary re-renders and clarifying intent.
- Let types drive design: prefer discriminated unions for state, minimize runtime checks, and simplify when types feel unwieldy.
- Use `using` declarations (or equivalent disposables) for processes, file handles, etc., to ensure cleanup even on errors.
- Centralize magic constants under `src/constants/` or `src/common/constants/`; share them instead of duplicating values across layers.
- Never repeat constant values (like keybinds) in comments—they become stale when the constant changes.
- **Avoid `void asyncFn()`** - fire-and-forget async calls hide race conditions. When state is observable by other code (in-memory cache, event emitters), ensure visibility order matches invariants. If memory and disk must stay in sync, persist before updating memory so observers see consistent state.
- **Avoid `setTimeout` for component coordination** - racy and fragile; use callbacks or effects.
- **Keyboard event propagation** - React's `e.stopPropagation()` only stops synthetic event bubbling; native `window` listeners still fire. Escape-to-interrupt is **safe-by-default** in editable elements (`<input>`, `<textarea>`, `contentEditable`) — the stream interrupt handler ignores Escape unless the element opts in via `data-escape-interrupts-stream`. Use `stopKeyboardPropagation(e)` from `@/browser/utils/events` when you need to block other global handlers (or non-editable UI) from seeing the event.

## Tool Schema Conventions

- **Use `.nullish()` for optional tool input parameters** — never `.optional()` alone. OpenAI's Responses API normalizes tool schemas into strict mode, which forces every field into `required` and expects optional fields to accept `null`. `.nullish()` (= `.optional().nullable()`) satisfies strict-mode providers (OpenAI) while remaining compatible with non-strict providers (Anthropic, Google). See the module doc comment in `src/common/utils/tools/toolDefinitions.ts` for details.
- Implementation handlers should use `!= null` (loose equality) instead of `!== undefined` to treat both `null` and `undefined` as "not provided".
- This applies only to tool **input** schemas (parameters the model provides), not to tool **output/result** schemas (constructed by our backend).

## Component State & Storage

- Prefer **self-contained components** over utility functions + hook proliferation. A component that takes `workspaceId` and computes everything internally is better than one that requires 10 props drilled from parent hooks.
- **Colocate subscriptions with consumers** — Don't pass frequently-updating values (streaming stats, live costs, timers) as props through intermediate components. Instead, have the leaf component that displays the value subscribe directly. This prevents re-renders from cascading through expensive sibling subtrees (e.g., terminal). See `StatsTabLabel` (`src/browser/features/RightSidebar/Tabs/TabLabels.tsx`) for an example.
- Parent components own localStorage interactions; children announce intent only.
- **Never call `localStorage` directly** — always use `usePersistedState`/`readPersistedState`/`updatePersistedState` helpers. This includes inside `useCallback`, event handlers, and non-React functions. The helpers handle JSON parsing, error recovery, and cross-component sync.
- When a component needs to read persisted state it doesn't own (to avoid layout flash), use `readPersistedState` in `useState` initializer: `useState(() => readPersistedState(key, default))`.
- When multiple components need the same persisted value, use `usePersistedState` with identical keys and `{ listener: true }` for automatic cross-component sync.
- Avoid destructuring props in function signatures; access via `props.field` to keep rename-friendly code.

## Module Imports

- Use static `import` statements at the top; resolve circular dependencies by extracting shared modules, inverting dependencies, or using DI. Dynamic `await import()` is not an acceptable workaround.
- Exception: code-split a feature boundary with a module-top-level `React.lazy(() => import(...))` wrapped in `LazyFeature`, and keep the open condition outside the lazy module. This is not a circular-dependency workaround.

## Workspace Identity

- Frontend must never synthesize workspace IDs (e.g., `${project}-${branch}` is forbidden). Backend operations that change IDs must return the value; always consume that response.

## IPC

### Typing

1. IPC methods return backend types (`WorkspaceMetadata`, etc.), not ad-hoc objects.
2. Frontend may extend backend types with UI context (projectPath, branch, etc.).
3. Frontend constructs UI shapes from backend responses plus existing context (e.g., recommended trunk branch).
4. Never duplicate type definitions around the boundary—import shared types instead.

**Why:** single source of truth, clean separation, automatic propagation of backend changes, and no duplicate schemas.

### Compatibility

It is safe to assume that the frontend and backend of the IPC are always in sync.
Freely make breaking changes, and reorganize / cleanup IPC as needed.

## Debugging & Diagnostics

- Debug CLI (`src/cli/debug/index.ts`): `bun run debug list-workspaces`, `bun run debug costs <workspace-id>`, `bun run debug cache-audit <workspace-id>`. Workspace IDs are the directory names in `~/.xum/sessions/`. To inspect raw provider requests, enable API Debug Logs and read `~/.xum/sessions/<workspace>/devtools.jsonl`.

## UX Guardrails

- Do not add UX flourishes (auto-dismiss, animations, tooltips, etc.) unless requested. Ship the simplest behavior that meets requirements.
- Enforce DRY: if you repeat code/strings, factor a shared helper/constant (search first; if cross-layer, move to `src/constants/`, `src/common/constants/` or `src/common/types/`).
- Hooks that detect a condition should handle it directly when they already have the data—avoid unnecessary callback hop chains.
- Every operation must have a keyboard shortcut. The keyboard shortcut should not be visible on mobile views.

## Logging

- Use the `log` helper (`log.debug` for noisy output) for backend logging.

## Bug-Fixing Mindset

- Avoid timing-based coordination (e.g., sleep/grace timers) when deterministic signals exist; prefer awaiting explicit completion/exit signals.
- When asked to reduce LoC, focus on simplifying production logic—not stripping comments, docs, or tests.
- **Never add tautological tests.** Tests must validate branching, invariants, or user-visible behavior—not re-assert static prompt text, constant strings, generated copy, or other implementation literals that would only fail when prose changes without a behavioral change.
- **No test is better than a tautological test.** If the only realistic assertion is that the new words appear, do not add the test.
- **Pre-flight tautology check:** if you rewrote the prose or renamed a constant without changing behavior, would the test fail? If yes, the test is probably tautological and should be deleted, rewritten around behavior, or skipped.
- Examples:
  - Bad: asserting an exact prompt sentence or other newly-added copy from the same diff.
  - Good: asserting precedence, gating, fallback behavior, matching logic, or another behavioral branch that would still matter if the wording changed.

## UI Component Testability (tests/ui)

- Read the `tests` skill (`.xum/skills/tests/SKILL.md`) before you write or change tests. It covers the doctrine, the commands, and the `tests/ui` and happy-dom conventions.
- **Storybook responsive/Pixel validation:** Do not prove responsive snapshots by only resizing `iframe.html`; that bypasses the Pixel viewport matrix configuration. If a story depends on a breakpoint (wide gutters, mobile), pin an explicit `parameters.pixel.matrix.viewports` variant (named widths: phone 390, tablet 744, laptop 1200, desktop 1900), mirror it with story `globals.viewport` for local viewing, and validate through the Storybook manager or an equivalent viewport-pinned check. Pixel does not emulate touch, so `pointer: coarse` media queries never match in snapshots; touch-only affordances need play/static contracts instead. Add a play/static contract when a missing variant would silently snapshot the wrong UI. Caveat: the Storybook test-runner (CI `Test / Storybook`) applies neither `globals.viewport` nor Pixel matrix variants, plays execute at desktop window size, so breakpoint-dependent play assertions must force the narrow width themselves (fixed-width wrapper/decorator, as in `App.phoneViewports.stories.tsx`) or guard on the rendered width before asserting.

## Bug Bash and Repro Tests (tests/bugbash)

- To run a bug bash, the MCP Apps suite, the story tests or the sandbox checks, read the `bug-bash` skill (`.xum/skills/bug-bash/SKILL.md`). It covers the host needs, the env, costs, options, results, exit codes and leftovers.
- Host pause (#5714): model-driven runs (`make bug-bash`, `make mcp-apps-e2e`, `make test-stories`, any `e2e explore` and every e2e command with `e2e.mcpapps.config.ts`, `tests/stories/e2e.config.ts` or `tests/stories/e2e.electron.config.ts`) run only inside the bug-bash sandbox, one Docker container per job. A model-driven e2e process on the host refuses with exit 2 (`tests/bugbash/hostPause.ts`), and outside the sandbox an `agent.*` step fails with `MODEL_UNAVAILABLE`. No override exists.
- Each sandbox job, in CI and on a developer machine, looks up the image tag `ghcr.io/coder/xum-bugbash-sandbox:inputs-<key>` of its inputs key (`make bugbash-sandbox-key`: a hash of `tests/bugbash/sandbox/Dockerfile`, `tests/bugbash/sandbox/build.sh` and the playwright-core version of `@e2e-dev/web` in `bun.lock`). It uses the tag's digest only when `gh attestation verify` proves that main's "Bug-bash sandbox image" workflow built it (gh needs your login or `GH_TOKEN`). Otherwise it builds the image locally with `build.sh` and warns. That workflow publishes each new key once, on the push to main (a manual run on main retries a failed publish), so a PR that changes an image input runs on a local build until it merges.
- Every model-driven job and every real-AI app run with `XUM_DISABLE_AGENT_TOOLS=1`, `XUM_DISABLE_TERMINALS=1` and `XUM_DISABLE_PROJECT_AUTOMATION=1`, because AI replies are untrusted input for the explorer. Do not turn them off for a bug bash without a security review. Callers with their own `streamText` tools (refinement, memory harvest, continuous compaction) do not check `XUM_DISABLE_AGENT_TOOLS`. None of them runs shell commands in the seeded app, so a new caller of that kind needs the same check. Settings can still add stdio MCP servers and custom editor commands, so charters must keep explorers out of them.
- One reviewed exception (#7027, #7029): `BUGBASH_SCENARIO=scripted-tools` runs the app with agent tools on, so repros can see the real tool block. Its only model is a fixed loopback script (`tests/bugbash/scriptedModel.ts`) that ignores typed text and calls only `todo_write` and `file_read` of the seeded README.md. `startApp.ts` refuses it outside the sandbox, in a model-driven job and with a mounted proxy socket, and keeps terminals and project automation off. Only the exact-step sandbox job (`make test-bugbash-repros-sandbox`: no network, no proxy, no explorer model) selects its `tools-on` repros. Do not add tool calls to that script, or run it with a model, without a new security review.
- A finding is a bug only once a repro fails for the reported reason. Put it in `tests/bugbash/repros/<slug>.e2e.ts` (tracked). Use exact `screen`/`browser`/`expect` steps where they work. A repro may use `agent.*` steps only when each of its tests has the `agent` tag (`tests/bugbash/reproRules.test.ts` enforces this): the free runs pass `--exclude-tag agent`, so only a model-driven sandbox job runs it: `make test-stories` (needs `BUGBASH_BUDGET_USD`). CI's `Stories` workflow (`.github/workflows/stories.yml`) runs that target with Sonnet 5.5 in the merge queue (pr.yml's `Test / Stories` job, which `Required` counts only when the repo variable `STORIES_MODE` is `block`), nightly on main and on demand, and with Haiku 5.5 on each push to a PR that is not a draft (`Test / Stories (Haiku)`, where Sonnet 5.5 judges the story tests' asserts and Haiku the agent repros', and which `Required` counts only when `STORIES_PR_MODE` is `block`). That target also runs the story tests, user stories that an agent drives in `tests/stories/*.e2e.ts`, and the Electron stories in `tests/stories/electron/*.e2e.ts` on Xum Electron under Xvfb (it runs `make electron-binary` first). Prove it: restore the bug in a scratch edit, rebuild, see `ASSERTION_FAILED` on the bug's own assertion, then restore and see it pass.
- Tags: `bugbash` plus the bug ID. Add `mock-only` when the test needs a `[mock:...]` prompt or a terminal. Add `known-failure` plus the issue number for an open bug, and remove that tag in the PR that fixes it. Add `tools-on` when the test needs the scripted-tools scenario: only `make test-bugbash-repros-sandbox` selects it.
- `make test-bugbash-repros` runs the repros (known failures excluded), and `make test-bugbash-known-failures` runs the open-bug repros. `make test-e2e` runs the repros after Playwright unless `BUGBASH_REPROS=0`. CI runs them once, on linux shard 1, with the mock: in the merge queue, and on PR pushes only when the PR changes a path in the `e2e_tests` filter of `pr.yml`. Locally they need Node 22.22.3+ or 24.8+ (`E2E_NODE`) and `node_modules/.bin/e2e-web install chromium`. With a provider key set, `BUGBASH_AI=auto` makes paid app-model calls (Haiku 5.5): use `BUGBASH_AI=mock` for none.
- CI's `Test / Bug-bash sandbox` job runs `make bug-bash-sandbox-check` and `make test-bugbash-repros-sandbox` without secrets, and `Required` needs it. It runs in the merge queue, and on PR pushes only when the PR changes a path in the same filter. To run it (and the other queue-only jobs) before the queue, dispatch the PR workflow on the branch.

{/* BEGIN @tanstack/oracles (template 4) */}

## Oracle tests

This repository tests its design with `@tanstack/oracles`. An oracle
captures the code's design as laws and enforces them against an independent
model. Work oracle first, production second.

**Who owns what.** The laws belong to the people who maintain this
repository: what the code promises, the authority for each promise, and its
limits. Propose a law, but do not adopt or change one without their
approval. The production code that the oracles own is yours. Whenever you
change it, do a good job, not a minimal or lazy one: the fast, small,
elegant version, as an optimizing compiler for the oracle would write it.
Anything that keeps every oracle passing is allowed, so a big refactor is
fine when it makes the code better; the oracle is the review. Keep it in
proportion to the task: improve the code the work touches, and when you see
a larger win elsewhere, offer it instead of turning the task into a long
optimization project.

**How the work goes.**

- **Probe first.** Before you propose anything, call the real code with
  small scripts and show what they print. Every law and every finding comes
  with a probe that can be rerun.
- **Propose the laws, then build only the approved ones.** Each law is a
  "For every …" sentence with where its promise is written: the docs, a
  test, or a maintainer's decision. A question nobody has decided is fine:
  state it as a limit.
- **Red first, like TDD, but the oracle goes red.** A bug becomes a law and
  a history that fail on the unchanged code. Then fix production at once,
  and show the run going green.
- **Never weaken or quarantine an oracle:** no skip, no `test.fails`, no
  loosened expectation, no switch that turns a check off.
- **Build the strongest model the laws need.** Compare every observable
  result they speak about. The model states the rule a user relies on,
  never the code's algorithm, even when the docs describe that algorithm.
  Give each law a calibration: a wrong answer the check must reject.
- **Run the oracles only through the gap check, never Vitest alone.** It
  prints each test file's result first, then each gap as it is judged, and
  ends with one `oracle-gaps: done` line. A run
  can take minutes: start it in the background with output to a log at a
  path of its own (never a fixed path under `/tmp`), and read the new lines
  every few seconds, acting on a failure first. Stop a
  run only by the process ID you recorded, never by name.
- **Green is not done.** A gap is a change to the owned code that no law
  notices. There are no equivalent mutants: never call one equivalent.
  Widen the histories or the check until the oracle sees it, and keep going
  until a bug or a design question turns up.
- **Report classes of bugs:** the rule broken, and the measured share of
  generated inputs that break it. Never call one minor.

**Skills.**

- To explore an area of the code (or the whole repository), find where an
  oracle would help, or propose a new one, read
  `node_modules/@tanstack/oracles/skills/oracles-explore/SKILL.md` in full
  and follow it.
- Before you create or change an oracle, or change production code that an
  oracle owns, read `node_modules/@tanstack/oracles/skills/oracles-design/SKILL.md`
  in full and follow it.
- Before you review oracle work, read
  `node_modules/@tanstack/oracles/skills/oracles-review/SKILL.md` in full.
- Before you act on review findings, read
  `node_modules/@tanstack/oracles/skills/oracles-evaluate-review/SKILL.md` in
  full.
- Lint each oracle file and each changed production file after you edit it.
  Fix every report. Do not disable a rule.
- Typecheck each oracle file after you edit it (Vitest strips types without
  checking them).
- Oracle files: `tests/oracles/**/*.oracle.ts`. Gap check: `make test-oracles`
  (`ORACLE_GAPS_ARGS="--only <id>"` reruns chosen mutants).

{/* END @tanstack/oracles */}

## Tool: todo_write

- Keep the TODO list current during multi-step work; sidebar progress is derived from it.
