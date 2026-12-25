/**
 * Without a listener, Node answers SIGUSR1 by opening its debugger port, where any program of this
 * user can run code inside Xum. A listener takes the place of that default. `--inspect` still works.
 */
export function ignoreInspectorSignal(): void {
  // Windows has no SIGUSR1. `xum server` calls this from two entry points.
  if (process.platform !== "win32" && process.listenerCount("SIGUSR1") === 0) {
    process.on("SIGUSR1", () => undefined);
  }
}
