import { SUPPORTED_XUM_PROTOCOL_SCHEMES } from "@/common/compat/legacyMux";

/**
 * CLI environment detection for correct argv parsing across:
 * - bun/node direct invocation
 * - Electron dev mode (electron .)
 * - Packaged Electron app (./xum.AppImage)
 */

export interface CliEnvironment {
  /** Running under Electron runtime */
  isElectron: boolean;
  /** Running as packaged Electron app (not dev mode) */
  isPackagedElectron: boolean;
  /** Index of first user argument in process.argv */
  firstArgIndex: number;
}

/**
 * Detect CLI environment from process state.
 *
 * | Environment                        | isElectron | defaultApp | firstArgIndex |
 * |------------------------------------|------------|------------|---------------|
 * | bun/node                           | false      | undefined  | 2             |
 * | electron with ELECTRON_RUN_AS_NODE | false      | undefined  | 2             |
 * | electron dev                       | true       | true       | 2             |
 * | packaged electron                  | true       | undefined  | 1             |
 *
 * ELECTRON_RUN_AS_NODE makes the Electron binary plain Node (argv = [binary, script, ...args]):
 * the desktop app's `xum` shim starts the CLI that way.
 */
export function detectCliEnvironment(
  versions: Record<string, string | undefined> = process.versions,
  defaultApp: boolean | undefined = process.defaultApp,
  runAsNode: string | undefined = process.env.ELECTRON_RUN_AS_NODE
): CliEnvironment {
  const isElectron = "electron" in versions && (runAsNode === undefined || runAsNode === "");
  const isPackagedElectron = isElectron && !defaultApp;
  const firstArgIndex = isPackagedElectron ? 1 : 2;
  return { isElectron, isPackagedElectron, firstArgIndex };
}

/**
 * Get Commander parse options for current environment.
 * Use with: program.parse(process.argv, getParseOptions())
 */
export function getParseOptions(env: CliEnvironment = detectCliEnvironment()): {
  from: "electron" | "node";
} {
  return { from: env.isPackagedElectron ? "electron" : "node" };
}

/**
 * Get the subcommand from argv (e.g., "server", "api", "run").
 */
export function getSubcommand(
  argv: string[] = process.argv,
  env: CliEnvironment = detectCliEnvironment()
): string | undefined {
  return argv[env.firstArgIndex];
}

/**
 * Get args for a subcommand after the subcommand name has been spliced out.
 * This is what subcommand handlers (server.ts, api.ts, run.ts) use after
 * index.ts removes the subcommand name from process.argv.
 *
 * @example
 * // Original: ["electron", ".", "api", "--help"]
 * // After index.ts splices: ["electron", ".", "--help"]
 * // getArgsAfterSplice returns: ["--help"]
 */
export function getArgsAfterSplice(
  argv: string[] = process.argv,
  env: CliEnvironment = detectCliEnvironment()
): string[] {
  return argv.slice(env.firstArgIndex);
}

/**
 * Global CLI flags that should show help/version, not launch desktop.
 * Commander auto-adds --help/-h. We add --version/-v in index.ts.
 *
 * IMPORTANT: If you add new global flags to the CLI in index.ts,
 * add them here too so packaged Electron routes them correctly.
 */
export const CLI_GLOBAL_FLAGS = ["--help", "-h", "--version", "-v"] as const;

/**
 * Check if the subcommand is an Electron launch arg (not a real CLI command).
 * In dev mode, "." or flags before the app path should launch desktop.
 * In packaged mode, Electron flags (--no-sandbox, etc.) should launch desktop,
 * but CLI flags (--help, --version) should show CLI help.
 */
export function isElectronLaunchArg(
  subcommand: string | undefined,
  env: CliEnvironment = detectCliEnvironment()
): boolean {
  if (!env.isElectron) return false;

  // In packaged Electron, Windows/Linux deep links are passed in argv.
  // Treat canonical xum:// and legacy mux:// as desktop launch args.
  if (
    subcommand != null &&
    SUPPORTED_XUM_PROTOCOL_SCHEMES.some((scheme) => subcommand.startsWith(`${scheme}://`))
  ) {
    return true;
  }

  if (env.isPackagedElectron) {
    // In packaged: flags that aren't CLI flags should launch desktop
    return Boolean(
      subcommand?.startsWith("-") &&
      !CLI_GLOBAL_FLAGS.includes(subcommand as (typeof CLI_GLOBAL_FLAGS)[number])
    );
  }

  // Dev mode: "." or any flag launches desktop
  return subcommand === "." || subcommand?.startsWith("-") === true;
}

export const WORKSPACE_COMMANDS: Record<string, string> = {
  ls: "List workspaces (unarchived by default)",
  ps: "List active and queued workspaces",
  logs: "Read workspace messages or a request result",
  wait: "Wait for the answer of a run and print it",
  send: "Send a message to a workspace",
  stop: "Stop work in a workspace",
  archive: "Archive an idle workspace",
  unarchive: "Restore an archived workspace",
  rm: "Remove a workspace",
};

export function isWorkspaceCommand(command: string | undefined): boolean {
  return command != null && Object.hasOwn(WORKSPACE_COMMANDS, command);
}

// The tool bridge already initialized its home. Workspace shells can inherit a
// different root, so don't migrate the default home before resolving the binding.
export function shouldInitializeHome(command: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if (command === "run") return !env.XUM_WORKSPACE_ROOT && !env.XUM_WORKSPACE_SANDBOX;
  return command !== "tool" && !isWorkspaceCommand(command);
}

/**
 * Check if a command is available in the current environment.
 * - "run" requires bun/node - it's not bundled in Electron.
 * - "desktop" only works when running inside Electron runtime.
 */
export function isCommandAvailable(
  command: string,
  env: CliEnvironment = detectCliEnvironment()
): boolean {
  if (command === "run" || command === "workflow" || command === "trust") {
    // Headless CLI commands are only available in bun/node, not bundled in Electron.
    return !env.isElectron;
  }
  if (command === "desktop") {
    // Desktop command only works when running inside Electron runtime.
    // When run via node/bun (npx mux), require("../desktop/main") fails because
    // the Electron APIs aren't available. Users should download the packaged app.
    return env.isElectron;
  }
  return true;
}
