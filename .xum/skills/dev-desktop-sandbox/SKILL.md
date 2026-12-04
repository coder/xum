---
name: dev-desktop-sandbox
description: Run isolated xum desktop (Electron) instances (temp XUM_ROOT + free ports)
---

# Desktop (Electron) sandbox instances

`make dev` + `make start` (Electron) uses `XUM_ROOT` for persisted state (config, sessions, worktrees, etc.). Running multiple Electron instances against the same xum root is noisy and risky during development.

This skill documents the repo workflow for starting **multiple** desktop dev instances in parallel (including from different git worktrees) by giving each instance its own temporary `XUM_ROOT`.

## Quick start

```bash
make dev-desktop-sandbox
```

## What it does

`scripts/dev-desktop-sandbox.ts` seeds a temporary `XUM_ROOT` and strips provider env vars as the [dev-server sandbox](../dev-server-sandbox/SKILL.md) does, then:

- Runs `make dev` on a free Vite port, waits for Vite, and runs `make build-static` (Electron expects `dist/splash.html`)
- Launches Electron with the sandbox root, multiple instances allowed, and `XUM_SERVER_PORT=0` by default (avoids `EADDRINUSE` if your `config.json` pins `apiServerPort`)

## Agent usage with `bash.monitor`

When launching an Electron sandbox for dogfooding, prefer a monitored background bash so Xum wakes the workspace on Vite/Electron readiness or startup failures without manual polling.

```ts
bash({
  script: "make dev-desktop-sandbox",
  display_name: "Desktop Sandbox",
  run_in_background: true,
  timeout_secs: 1800,
  monitor: {
    filter: "Vite|ready|localhost|Electron|ERROR|EADDRINUSE|failed|Failed",
    cooldown_ms: 1000,
    max_events: 5,
  },
});
```

After a readiness wake, read the sandbox output with `task_await` to find the ports, then connect with the Electron or agent-browser workflow.

## Options

Flags: `bun scripts/dev-desktop-sandbox.ts --help`. Env overrides (seed root, Vite port and timeout, `ELECTRON_DEBUG_PORT`, `KEEP_SANDBOX`, `MAKE`): the header comment of `scripts/dev-desktop-sandbox.ts`. `XUM_SERVER_PORT=<port>` pins the API server port.

## Optional: deeper Electron isolation (`XUM_E2E=1`)

Even with a unique `XUM_ROOT`, Electron's `userData` directory (localStorage, window state, single-instance lock, etc.) is not automatically relocated unless `XUM_E2E=1` is set.

If you want **full** isolation (including `userData`), run:

```bash
XUM_E2E=1 make dev-desktop-sandbox
```

## Security notes

See [dev-server-sandbox](../dev-server-sandbox/SKILL.md#security-notes): the same seeding applies, so the sandbox root holds `providers.jsonc` (which may contain API keys) and never `secrets.json`.
