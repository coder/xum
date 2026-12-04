---
name: dev-server-sandbox
description: Run one or more isolated xum dev-server instances (fresh temp XUM_ROOT seeded from your providers and projects, free ports), in parallel across worktrees, and call or open their authenticated backend without leaking its token. To verify a change in the browser with the mock AI, use verify-xum instead.
---

# `dev-server` sandbox instances

`make dev-server` allows one server per XUM_ROOT (`server.lock`). `make dev-server-sandbox` gives
each instance a fresh temporary XUM_ROOT and free ports, so several can run at once, also from
different git worktrees. Flags: `bun scripts/dev-server-sandbox.ts --help` (pass them as
`DEV_SERVER_SANDBOX_ARGS="..."`). Env overrides: the header comment of
`scripts/dev-server-sandbox.ts`.

The sandbox root, under the system temp dir, gets a copy of your `providers.jsonc`, which may hold
API keys, and never `secrets.json`. `KEEP_SANDBOX=1` leaves it on disk after the server exits.

## Start it in the background

The server runs until you stop it, so start it as a monitored background bash. The wake carries no
output: read the banner (`XUM_ROOT`, the `Backend` and `Frontend` ports) with `task_await`.

```ts
bash({
  script: "make dev-server-sandbox",
  display_name: "Dev Server Sandbox",
  run_in_background: true,
  timeout_secs: 1800,
  monitor: {
    filter: "ready|listening|localhost|ERROR|EADDRINUSE|failed|Failed",
    cooldown_ms: 1000,
    max_events: 3,
  },
});
```

## Call the backend

The backend requires the run's token, which it records in `<XUM_ROOT>/server.lock`. Keep it out of
every command line (see the verify-xum [Threat model](../verify-xum/SKILL.md#threat-model)): node
gets only the lockfile path, and `curl` reads the header on stdin from the `printf` builtin.

```bash
TOKEN=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).token' "$XUM_ROOT/server.lock")
printf 'Authorization: Bearer %s\n' "$TOKEN" | curl -s -X POST -H @- "http://127.0.0.1:$BACKEND_PORT/api/config/getConfig"
```

`XUM_ROOT=<sandbox root> xum api ...` reads the token from the lockfile too.

`XUM_DEV_SERVER_NO_AUTH=1` starts a backend that any local account can control, and
`XUM_VITE_ALLOWED_HOSTS=all` lets any web page that rebinds its DNS name to this machine read the
checkout through Vite. Use either only on a host that no other account, machine or browser can
reach.

## Open the UI in agent-browser

**Read the verify-xum [Threat model](../verify-xum/SKILL.md#threat-model) first: it applies to this
sandbox too.** To verify a change with the mock AI, use [verify-xum](../verify-xum/SKILL.md): it
launches its own sandbox and opens pages for you. For this sandbox, set `XUM_ROOT` and `VITE_PORT`
to the values it printed, then open the app once with this recipe. It turns the session's stream
off and checks it, and hands the token URL to `agent-browser batch` on stdin:

```bash
S=xum-sandbox-$VITE_PORT # one session per sandbox; the name goes on every agent-browser command, here and later
ab() { agent-browser --session "$S" "$@"; }
off() { ab --json stream status | node -e 'try { process.exit(JSON.parse(require("fs").readFileSync(0, "utf8")).data.enabled === false ? 0 : 1); } catch { process.exit(1); }'; }
fail() { echo "agent-browser: $1, so the token was not sent" >&2; false; }
if [[ ! $VITE_PORT =~ ^[0-9]+$ || ! -r $XUM_ROOT/server.lock ]]; then fail "set VITE_PORT (digits) and XUM_ROOT (the sandbox root, with a server.lock)"
elif ! ab open about:blank >/dev/null; then fail "'open about:blank' failed"
elif ! { ab stream disable >/dev/null 2>&1 || off; }; then fail "'stream disable' failed and the stream is still on"
elif ! off; then fail "'stream status' does not show the stream off"
elif out=$(node -e '
const [lock, port] = process.argv.slice(1);
const token = JSON.parse(require("fs").readFileSync(lock, "utf8")).token;
const url = `http://localhost:${port}/?token=${encodeURIComponent(token)}`;
process.stdout.write(JSON.stringify([["open", url]]));
' "$XUM_ROOT/server.lock" "$VITE_PORT" | ab batch --bail 2>&1); then
  off || {
    ab close >/dev/null 2>&1 &&
      echo "agent-browser: its stream came back on, so the session was closed" >&2 ||
      echo "agent-browser: its stream is on and the session could not be closed: close it yourself" >&2
    false
  }
else
  sed 's/token=[^&[:space:]]*/token=<redacted>/g' <<<"$out" >&2; false
fi
```

Pass `--session "xum-sandbox-$VITE_PORT"` on every later `agent-browser` command: the bash tool
keeps no environment, and the port keeps two sandboxes apart. The app keeps the token, so later
commands carry none. A new `agent-browser` daemon (after `close`, or after it idles out) turns the
stream on again: run the recipe again before you open the app.
