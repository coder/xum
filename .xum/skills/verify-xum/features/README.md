# Xum verification map

One recipe per user-facing feature of the Xum web UI, driven with the `verify-xum` harness and the
driving rules of [SKILL.md](../SKILL.md#drive). Update a feature's file in the same change as the
feature. A new file takes the shape of the others: `scripts/verifyXumFeatures.test.ts` checks it,
and that the Features list below links it.

## Baseline preconditions

- `verify-xum.sh launch` started the run, and `verify-xum.sh doctor` prints only `ok` lines.
- The seed holds the trusted project `demo-app` (one commit on `main`: `README.md`, `src/math.ts`)
  and the workspace `Verify playground` (branch `verify-playground`, id `$VERIFY_XUM_WORKSPACE_ID`,
  worktree `$VERIFY_XUM_WORKTREE`) with an empty transcript.
- Onboarding is marked seen, tutorials are off, and a fake Anthropic provider is configured, so
  the composer sends. The mock AI answers every turn.

## Running the recipes

- Start every recipe whose preconditions name `Verify playground` by opening it, even after
  another recipe: the workspaces and command-palette recipes end on `release-notes`, and the
  recipes read evidence from `$VERIFY_XUM_WORKSPACE_ID`. Run
  `verify-xum.sh open "/workspace/$VERIFY_XUM_WORKSPACE_ID" && verify-xum.sh idle`. A new browser
  session starts with the project collapsed, and the recipes choose workspace rows by name, so
  expand it. This form fails only when the button is there and the click fails, so it is safe in an
  `&&` chain:

  ```bash
  { [[ $(agent-browser eval '!!document.querySelector("[aria-label=\"Expand project demo-app\"]")') != true ]] \
    || agent-browser find role button click --name "Expand project demo-app" --exact; }
  ```

- Run recipes in the order of the list below when you drive more than one. A recipe that changes a
  setting restores it at its end.
- Shortcuts are the Linux bindings that agent-browser presses (`src/browser/utils/ui/keybinds.ts`).

## Features

- [Workspaces](./workspaces.md) covers creating a workspace from the project composer, opening it
  from the sidebar, archiving and restoring it, and the CLI view of the list.
- [Chat](./chat.md) covers sending a message, the streamed reply, Stop, and the transcript after a
  reload.
- [Review](./review.md) covers the Review tab's diff of uncommitted worktree changes, marking a
  hunk as read, and the sidebar's keyboard toggle.
- [Command palette](./command-palette.md) covers opening the palette, switching workspaces, and
  running a command.
- [Settings](./settings.md) covers opening Settings, changing a preference, and its persistence.
