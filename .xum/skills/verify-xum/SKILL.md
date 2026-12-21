---
name: verify-xum
description: Drives the real Xum web UI (a `make dev-server-sandbox` instance with the mock AI, isolated XUM_ROOT and free ports) through agent-browser to prove a change works the way a user sees it, with screenshots, ARIA snapshots, phone-width and WebKit captures and on-disk side effects as evidence. Use to verify a UI or backend change in this checkout end to end, to reproduce a reported Xum bug in the browser, or before claiming a Xum feature works.
---

# Verify Xum in the browser

`scripts/verify-xum.sh` starts one disposable Xum dev server from this checkout with the mock AI
(no model calls, no cost) and keeps the evidence after teardown. Its header lists the subcommands.
[features/README.md](features/README.md) has one recipe per user-facing feature: drive every entry
point of the one you changed.

This skill does not prove Electron (see the [dev-desktop-sandbox](../dev-desktop-sandbox/SKILL.md)
and [electron](../electron/SKILL.md) skills). Model-driven explorers and story tests run only in the
[bug-bash](../bug-bash/SKILL.md) sandbox.

## Threat model

CAUTION: Run this skill only on a host where you are the only local account. agent-browser starts
Chrome with a DevTools port on `127.0.0.1` (`--remote-debugging-port=0`) that asks for no
credentials and that agent-browser cannot turn off. While the signed-in app is open, any local
account that finds the port can drive the browser and take the stored token.

The skill trusts the checkout: launch runs its code, and Bun loads its `.env` files into the
server. Launch's refusals catch a `.env` line written for remote access, not a hostile checkout.

The bash tool's environment carries the live Xum's port, auth token (as `XUM_*` and `MUX_*`) and
provider keys. These rules hold on a single-account host too:

- **Never put the token in a command line: every local account can read argv.** Open pages only
  with `verify-xum.sh open <path>`. Failure seen: an agent read `server.lock` and ran
  `agent-browser open "http://127.0.0.1:<port>/?token=$TOKEN"`.
- Never run `agent-browser stream enable` in a run's session. The stream is a WebSocket on
  `127.0.0.1` with no credential (a web page on a loopback origin can reach it too), so another
  account could watch and drive the signed-in app. `open` turns it off. Close this workspace's Xum
  Browser tab first: it attaches to an agent-browser session it finds and turns its stream on
  (`ensureSessionAttachable` in `AgentBrowserSessionDiscoveryService.ts`).
- Never start a server or CLI by hand with your own environment. Use `launch`, `verify-xum.sh cli`,
  or the `env -i` form below for headless `xum run`.
- Text evidence is redacted, screenshots are not: do not capture a page that shows the token.

## Launch, doctor, cleanup

```bash
.xum/skills/verify-xum/scripts/verify-xum.sh launch
```

Linux only. Launch takes 2 to 3 minutes on a busy host (it gives up after
`VERIFY_XUM_READY_TIMEOUT`, default 600 s), so give the bash call `timeout_secs: 900`. It returns
when the app is usable and the [baseline](features/README.md#baseline-preconditions) is seeded, and
prints the run's URL. A refusal names its cause and the fix. Source edits hot-reload into the run,
so an edit needs no new launch.

`verify-xum.sh doctor` is read-only: run it whenever anything looks off. Any `FAIL` line means do
not drive this instance: run cleanup, then launch again.

**Run `verify-xum.sh cleanup` before you end the turn, after a failed run too.** It stops only this
run's processes, deletes the sandbox and keeps the evidence. Launch detaches the server's process
group, so the server outlives the bash call and the turn. About a third of the sampled runs ended
without cleanup.

## Drive

**Start every bash call with `eval "$(.xum/skills/verify-xum/scripts/verify-xum.sh env)"`.** The
bash tool keeps no environment between calls, and Xum strips `AGENT_BROWSER_SESSION` from every
command: without the `eval`, `agent-browser` drives the host-global default session, not the run's
page. The `eval` also puts `verify-xum.sh` on `PATH`.

```bash
eval "$(.xum/skills/verify-xum/scripts/verify-xum.sh env)"
verify-xum.sh open "/workspace/$VERIFY_XUM_WORKSPACE_ID" && verify-xum.sh idle &&
  agent-browser find role button click --name "Open settings" --exact
```

- **Chain each step with `&&` (or run it under `set -e`).** A failed wait otherwise sends the next
  keys to whatever has focus: in one run a palette query went into the composer, and the Enter
  after it sent that text as a chat message.
- `find` does not wait. After a step that navigates or opens a view, wait for the next target
  (`agent-browser wait '[aria-label="<name>"]'` or `agent-browser wait --text "<text>"`) before the
  next click or key. The URL changes before the view mounts, and an Escape sent too early leaves a
  dialog open that hides the page from `find`.
- Run `verify-xum.sh idle` before you click into a view that animates: a click while the right
  sidebar slides open lands where the target was and is lost. `idle` returns at once before a
  stream starts, so wait for the reply text or `Stop streaming` first.
- Use `find role <role> <action> --name "<name>" --exact` with the names in the recipes, not `@eN`
  refs, which change with every snapshot. Without `--exact`, `--name` matches substrings: the Review
  hunk is itself a button whose name starts with `Mark as read (M)`, so the click marks nothing.
  `find text "<text>" click --exact` is the fallback for rows without a role.
- Send a message in three steps: fill `Message`, run `verify-xum.sh send-ready`, then press Enter or
  choose `Send message`. An earlier Enter is refused with the alert
  `Transcript is still loading — …`, which stays until you choose `Dismiss`.
- `snapshot -i` lists only interactive elements. Use a full `snapshot` to read text, headings and
  states such as `INTERRUPTED`.
- Headless Chromium matches `(hover: none)`, so Tailwind's `hover:` and `group-hover:` never apply
  and a control that appears on hover (a sidebar row's archive icon) ignores clicks. Focus it
  (`agent-browser focus '[aria-label="<name>"]'`) and press Enter, the keyboard user's path.
- Pass absolute paths for any `agent-browser` output file: it resolves relative paths against its
  daemon's folder.
- Mock replies are `Mock response: <your text>`. `[mock:long-stream]` streams for about 20 s, long
  enough to press Stop. Other markers are in `src/node/services/mock/mockAiRouter.ts`.
- `verify-xum.sh cli <args>` runs `xum api` against the run. A plain `xum api` finds the live Xum
  through your environment. Headless `xum run` needs no server: run it under `env -i` with its two
  roots in the run's scratch folder (cleanup deletes it) and a fake key (it refuses to start without
  one, and the mock answers):

  ```bash
  env -i PATH="$PATH" HOME="$HOME" TMPDIR="$VERIFY_XUM_RUN/tmp" XUM_MOCK_AI=1 XUM_DISABLE_TELEMETRY=1 \
    ANTHROPIC_API_KEY=sk-ant-verify-xum-fake \
    XUM_ROOT="$VERIFY_XUM_RUN/scratch/cli-root" \
    XUM_RUN_SESSION_ROOT="$VERIFY_XUM_RUN/scratch/cli-sessions" \
    bun src/cli/index.ts run --standalone --dir "$VERIFY_XUM_PROJECT" --json "[mock:list-languages] hi"
  ```

## Gotchas

- When a wait times out, run `verify-xum.sh idle`. It exits 3 when the page shows
  `<name> failed to load.` or the boot screen's `Xum could not load`: Chrome failed queued module
  requests with `net::ERR_NETWORK_CHANGED` because a host network interface changed (a Docker
  container starting adds one). Run `agent-browser reload`, repeat the step, and note the reload in
  your report.
- When `idle` itself times out on `Loading Xum`, the load is slow, not broken: Vite transforms a
  module again after a source edit, and every module after a dependency re-optimization
  (`server.log`: `optimized dependencies changed. reloading`). Run `idle` once more, then
  `agent-browser reload`.
- On a cold Vite cache the first open of a lazily loaded panel (Review) can reload the page that
  way. The panel and its tab stay open: run `idle`, wait for the panel's text, and continue from the
  open tab.

## Evidence

`verify-xum.sh capture <feature>/<step>` writes `<step>.png`, `<step>.aria.txt` (full ARIA
snapshot) and `<step>.url.txt` under `$VERIFY_XUM_EVIDENCE/<feature>/`, where `<feature>` is the
recipe's file name. Save the output of a side-effect check next to them as
`$VERIFY_XUM_EVIDENCE/<feature>/<step>.txt` (`mkdir -p` first: only `capture` makes the folder).

Phone users run Safari, which is WebKit, and agent-browser is Chromium.
`verify-xum.sh webkit-capture <path> <feature>/<step>` loads `<path>` in a new Playwright WebKit
at a 390x844 phone viewport and writes `<step>-webkit.png` and a short report. When WebKit cannot
launch on the host it runs in Docker; when neither works it names both fixes.

- **Open the PNG: it is the evidence.** The report's width line sees only page-level overflow, and
  the PNG shows the viewport, not the whole page.
- It starts at `<path>`, so it shows what a URL and the server's state give (a transcript built
  earlier, a saved setting), not a state that only clicks reach (an open dialog). Report such a
  state as not captured and say what you checked instead.
- Playwright WebKit on Linux is not iOS Safari: a phone-width capture did not reproduce the iPhone
  Safari Mermaid overflow that led to this command. For a bug a user saw in iOS Safari, a clean
  capture does not close it: report it as not checked on a real iPhone.

## Proof standards

- Drive the path a user takes. No test-only routes and no state written behind the UI's back,
  except the seed and worktree edits that stand in for the user's own editor.
- Mock only at a production boundary: the mock AI stands in for the model provider. Do not stub
  Xum's own code, routes or stores to make a step pass.
- Name what the mock skips. It never calls a provider, and its tool calls are canned and leave the
  worktree alone. Report a change to provider requests or tool execution as not verified, or prove
  it at that boundary.
- Capture the action and the resulting state, not only the final screen, and check the side effect
  next to what is visible: rows in `$VERIFY_XUM_ROOT/sessions/<workspace id>/chat.jsonl`, entries in
  `$VERIFY_XUM_ROOT/config.json`, git state in the worktree, or `verify-xum.sh cli`.
- **Check every UI change at phone width too.** Run `agent-browser set viewport 375 812` and
  `verify-xum.sh idle`, repeat the changed recipe's steps with captures named `<step>-375`, and look
  for clipped text, controls that cover each other and content past the right edge
  (`agent-browser eval 'document.documentElement.scrollWidth <= innerWidth'` prints `true`). When the
  phone layout reaches a control another way or hides it, follow its own path or capture that it is
  absent, and say which. Then run `agent-browser set viewport 1280 720`. A change with no UI needs no
  phone pass: say so.
- For a change to layout, CSS, SVG or scrolling, add a `webkit-capture` of each page it reaches
  and read the `-webkit` PNG next to the `-375` one. Say which captures you could not make, and why.
- Report an entry point you could not drive with the command and the unmet precondition. Do not
  count it as verified through another path.
