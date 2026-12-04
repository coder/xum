---
name: tests
description: Where and how to write Xum tests - unit vs tests/ipc, tests/ui and tests/e2e, mocks and the mock AI router, happy-dom portals, Storybook stories and Pixel viewports. Use before adding or changing a test or a story.
---

# Testing

## Which test

- Prefer two kinds: unit tests of pure or well-isolated logic (colocated `*.test.ts[x]`, no mocks
  needed), and true integration tests with real runtimes, filesystems and processes.
- `tests/ipc`: backend behavior through IPC calls only. Touch backend state directly only to set up
  an expensive case (a long history) or when the side effect is the contract (createProject makes
  the directory).
- `tests/ui`: the full app in happy-dom with the real backend, driven as a user (start from
  `createAppHarness()` in `tests/ui/harness/`). An isolated component or util belongs in a unit
  test instead.
- `tests/e2e`: Playwright on Electron, slow; only for browser behavior happy-dom cannot show.

## Mocks

- Needing a mock is a hint to restructure the code (keep utils pure, pass effects in). Never assert
  implementation details through mocks.
- LLMs: a real provider only for tests of the provider integration (a context-exceeded error is
  recognized); `mockAiRouter` (`src/node/services/mock/`) for logic around a response (messages
  queue after it); neither for code that never touches an agent (opening a terminal). Call
  `validateApiKeys()` only in tests that reach a real provider.

## When

- Fix a bug test-first: reproduce it in a failing test, fix, see it pass.
- A simplification often needs no new test; added complexity does. If it needs a new harness,
  propose the harness, then put the tests there.
- **TDD means committed repo tests**, never a `/tmp` or scratch script.
- Run targeted tests (`bun test <file>`, `bun x jest <file> -t "<name>"`), not whole suites. Wait on
  CI only after the local targeted checks pass.
- **Never kill the running Xum process** to test; use typecheck, static checks and targeted tests.

## tests/ui rules

- Trigger the behavior under test through the UI (click delete), never through the API
  (`env.orpc.workspace.remove()`) or `updatePersistedState`: frontend navigation, state and error
  handling are where these bugs live. API calls are fine for setup, teardown or skipping an
  expensive step; backend detail belongs in `tests/ipc`.
- Radix portals (Dialog, Popover, Tooltip) render into `document.body`, not `view.container`: query
  `within(view.container.ownerDocument.body)` for them and `view.container` for everything else.
  Type with `userEvent` so controlled inputs update. If portal content still does not appear,
  render it conditionally (`{isOpen && ...}`, as `AgentModePicker` does) or move the test to
  `tests/e2e`.
- `waitFor` callbacks throw a message that names what is missing. Name helpers after user actions
  (`openBaseSelectorDropdown()`).

## Waiting

Reviewers keep flagging fixed sleeps in tests: an `await Bun.sleep(50)` before asserting that a
state file changed failed 4 of 33 runs on a loaded host. Wait on the condition (`waitFor`, an
event, the file) with a bound and a failure message.

## Storybook

- Every UI change shows in at least one story (often an existing one). Set the state with play
  functions (`storybook/test`: `within`, `userEvent`, `waitFor`), never with props added only for
  stories. Story data is deterministic: no `Math.random()` or `Date.now()`.
- Play helpers (scroll settling after markdown or Mermaid renders, dialogs, the diagram paint
  check) are in `src/browser/stories/storyPlayHelpers.ts`.
- Breakpoints: pin `parameters.pixel.matrix.viewports` (phone 390, tablet 744, laptop 1200, desktop
  1900; default laptop) and mirror it in `globals.viewport`. Resizing `iframe.html` proves nothing
  about a Pixel snapshot, and Pixel never matches `pointer: coarse`, so touch-only UI needs a play
  assertion. The test runner (`make test-storybook`, CI `Test / Storybook`) ignores both settings
  and plays at desktop size. A fixed-width wrapper (`App.phoneViewports.stories.tsx`) narrows the
  layout but not `matchMedia` or `vw`; a play that needs the real viewport needs its story id in
  `PINNED_VIEWPORT_STORIES` (`.storybook/test-runner.ts`).
- Tag a story `webkit` when its layout must hold in Safari, and `paint-check` when it shows a
  Mermaid diagram (size the diagram in code, as `mermaidDiagramBox.ts` does). The runner checks
  only tagged stories, at rest: a play that changes a diagram (zoom, resize) calls
  `expectNoDiagramInkOutsideBox()` right after, as `MarkdownRenderer.stories.tsx` does.

When infrastructure forces an exception to these rules, say why in a comment at the test.
