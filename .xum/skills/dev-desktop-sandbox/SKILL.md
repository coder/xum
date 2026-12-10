---
name: dev-desktop-sandbox
description: Run one or more isolated xum desktop (Electron) dev instances (fresh temp XUM_ROOT, free Vite and Electron debug ports) in parallel across worktrees, to dogfood the desktop shell or drive it over CDP. Use when a check needs Electron rather than the web UI.
---

# Desktop (Electron) sandbox instances

`make dev-desktop-sandbox` starts Vite and Electron on a fresh temporary XUM_ROOT, seeded as the
[dev-server sandbox](../dev-server-sandbox/SKILL.md) seeds its root (your `providers.jsonc`
included), so several desktop instances can run at once. Flags:
`bun scripts/dev-desktop-sandbox.ts --help`. Env overrides: the header comment of
`scripts/dev-desktop-sandbox.ts`.

Start it as the dev-server sandbox [starts in the background](../dev-server-sandbox/SKILL.md#start-it-in-the-background),
with `script: "make dev-desktop-sandbox"` and `Vite|Electron` added to the monitor filter. Read the
banner with `task_await`, then drive the app with the [electron](../electron/SKILL.md) skill on the
`Electron debug:` port it prints.

That port is a DevTools port with no credential, like agent-browser's (see the verify-xum
[Threat model](../verify-xum/SKILL.md#threat-model)): on a host with other local accounts, set
`ELECTRON_DEBUG_PORT=0`.

Even with its own XUM_ROOT, Electron keeps the shared `userData` folder (localStorage, window
state, the single-instance lock). `XUM_E2E=1 make dev-desktop-sandbox` moves it into the sandbox
root, and also skips the splash screen and the DevTools window (`isE2ETest` in
`src/desktop/main.ts`).
