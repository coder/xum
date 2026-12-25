#!/usr/bin/env node
// CDM-01-007: Restrict all file/directory creation to owner-only permissions.
process.umask(0o077);

/**
 * Xum CLI entry point.
 *
 * LAZY LOADING REQUIREMENT:
 * We manually route subcommands before calling program.parse() to avoid
 * eagerly importing heavy modules. The desktop app imports Electron, which
 * fails when running CLI commands in non-GUI environments. Subcommands like
 * `run` and `server` import the AI SDK which has significant startup cost.
 *
 * By checking argv first, we only load the code path actually needed.
 *
 * ELECTRON DETECTION:
 * When run via `electron .` or as a packaged app, Electron sets process.versions.electron.
 * In that case, we launch the desktop app automatically. When run via `bun` or `node`,
 * we show CLI help instead.
 *
 * ARGV OFFSET:
 * In development (`electron .`), argv = [electron, ".", ...args] so first arg is at index 2.
 * In packaged apps (`./xum.AppImage`), argv = [app, ...args] so first arg is at index 1.
 * process.defaultApp is true in dev mode and undefined in packaged apps.
 */
import "@/node/compat/installLegacyMuxEnvironment";
import { ignoreInspectorSignal } from "@/node/utils/ignoreInspectorSignal";
import { Command } from "commander";
import { VERSION } from "../version";
import {
  CLI_GLOBAL_FLAGS,
  type CliEnvironment,
  WORKSPACE_COMMANDS,
  detectCliEnvironment,
  getParseOptions,
  getSubcommand,
  isCommandAvailable,
  isElectronLaunchArg,
  isWorkspaceCommand,
  shouldInitializeHome,
} from "./argv";
import { exitAfterStdoutFlush, trackStdioWrites } from "./processExit";
import { warnIfUnsupportedNode } from "./nodeVersion";

import { cleanupObsoleteXumBinArtifacts } from "@/common/constants/paths";
import { initializeXumHomeTransition } from "@/node/compat/xumTransition";

ignoreInspectorSignal();

interface CliModule {
  main: () => Promise<number>;
}

/** Commands that parse the arguments after their name themselves. Each loads only when it runs. */
const SELF_CONTAINED_COMMANDS = new Map<string | undefined, () => void>([
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ["credentials", () => runMain(require("./credentials") as CliModule)],
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ["tool", () => runMain(require("./tool") as CliModule)],
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ["server", () => void require("./server")],
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ["acp", () => void require("./acp")],
]);

void bootstrapCli();

async function bootstrapCli(): Promise<void> {
  try {
    // One stderr line on a Node older than xum server supports (#6968) or affected by
    // CVE-2026-111497. It never exits.
    warnIfUnsupportedNode();
    if (shouldInitializeHome(getSubcommand(), process.env)) {
      const transition = await initializeXumHomeTransition();
      cleanupObsoleteXumBinArtifacts(transition.activePath);
    }
  } catch {
    // Startup-time compatibility work must never stop the CLI or corrupt command output.
  }
  startCli();
}

/** Runs a subcommand module's main() and exits with its code. */
function runMain(cli: CliModule, flushTimeoutMs?: number): void {
  trackStdioWrites();
  void cli
    .main()
    .then((code) => exitAfterStdoutFlush(code, flushTimeoutMs))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      exitAfterStdoutFlush(1);
    });
}

// These modules define their own command name and parse only the remaining args.
function prepareHeadlessCommand(command: "run" | "workflow" | "trust", env: CliEnvironment): void {
  if (!isCommandAvailable(command, env)) {
    console.error(`The '${command}' command is only available via the CLI (bun xum ${command}).`);
    console.error("It is not bundled in Electron.");
    process.exit(1);
  }
  process.argv.splice(env.firstArgIndex, 1);
}

function startCli(): void {
  const env = detectCliEnvironment();
  const subcommand = getSubcommand(process.argv, env);
  const startSelfContained = SELF_CONTAINED_COMMANDS.get(subcommand);

  function launchDesktop(): void {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("../desktop/main");
  }

  // Route known subcommands to their dedicated entry points (each has its own Commander instance)

  if (subcommand === "run") {
    prepareHeadlessCommand("run", env);
    // Standalone NDJSON can include megabytes of attached images. Allow a long flush.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    runMain(require("./runCommand") as CliModule, 30_000);
  } else if (isWorkspaceCommand(subcommand)) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    runMain(require("./workspaceCommands") as CliModule);
  } else if (subcommand === "workflow" || subcommand === "wf") {
    prepareHeadlessCommand("workflow", env);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    runMain(require("./workflow") as CliModule);
  } else if (subcommand === "trust") {
    prepareHeadlessCommand("trust", env);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    runMain(require("./trust") as CliModule);
  } else if (startSelfContained) {
    process.argv.splice(env.firstArgIndex, 1);
    startSelfContained();
  } else if (subcommand === "api") {
    process.argv.splice(env.firstArgIndex, 1);
    // Must use native import() to load ESM module - trpc-cli requires ESM with top-level await.
    // Using Function constructor prevents TypeScript from converting this to require().
    // The .mjs extension is critical for Node.js to treat it as ESM.
    // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-unsafe-call
    void new Function("return import('./api.mjs')")();
  } else if (
    subcommand === "desktop" ||
    (env.isElectron && (subcommand === undefined || isElectronLaunchArg(subcommand, env)))
  ) {
    // Explicit `xum desktop`, or Electron runtime with no subcommand / Electron launch args
    if (!isCommandAvailable("desktop", env)) {
      console.error("The 'desktop' command requires Electron to be installed.");
      console.error("When installed via npm, use the packaged desktop app instead.");
      console.error("Download from: https://github.com/coder/mux/releases");
      process.exit(1);
    }
    launchDesktop();
  } else {
    // No subcommand (non-Electron), flags (--help, --version), or unknown commands
    const program = new Command();

    // VERSION comes from generated src/version.ts during builds.
    // For lint/typecheck contexts where that file may be missing or not fully type-resolved,
    // treat it as unknown and parse defensively.
    const versionRecord = VERSION as Record<string, unknown>;
    const gitDescribe =
      typeof versionRecord.git_describe === "string" ? versionRecord.git_describe : "unknown";
    const gitCommit =
      typeof versionRecord.git_commit === "string" ? versionRecord.git_commit : "unknown";

    // Global flags are defined in CLI_GLOBAL_FLAGS (argv.ts) for routing logic.
    // Commander auto-adds --help/-h. We define --version/-v below.
    program
      .name("xum")
      .description("Xum - AI agent orchestration")
      .version(`${gitDescribe} (${gitCommit})`, "-v, --version");

    // Sanity check: ensure version flags match CLI_GLOBAL_FLAGS
    if (process.env.NODE_ENV !== "production") {
      const versionFlags = ["-v", "--version"];
      for (const flag of versionFlags) {
        if (!CLI_GLOBAL_FLAGS.includes(flag as (typeof CLI_GLOBAL_FLAGS)[number])) {
          console.warn(`Warning: version flag "${flag}" not in CLI_GLOBAL_FLAGS`);
        }
      }
    }

    // Register subcommand stubs for help display (actual implementations are above)
    // `run` is only available via bun/node CLI, not bundled in Electron
    if (isCommandAvailable("run", env)) {
      program.command("run").description("Run an agent in a new workspace or with --standalone");
    }
    for (const [name, description] of Object.entries(WORKSPACE_COMMANDS)) {
      program.command(name).description(description);
    }
    if (isCommandAvailable("workflow", env)) {
      program
        .command("workflow")
        .alias("wf")
        .description("Run workflow scripts by explicit script path");
    }
    if (isCommandAvailable("trust", env)) {
      program.command("trust").description("Trust a project so repo-controlled automation can run");
    }
    program
      .command("credentials")
      .description("Protect the provider keys that Xum stores (Linux and Windows: one-time setup)");
    program.command("server").description("Start the HTTP/WebSocket ORPC server");
    program.command("acp").description("ACP stdio interface for editor integration");
    program.command("api").description("Interact with the xum API via a running server");
    program
      .command("tool")
      .description("Call Xum tools from a Xum bash call (bash-only mode experiment)");
    if (isCommandAvailable("desktop", env)) {
      program
        .command("desktop")
        .description(
          env.isElectron ? "Launch the desktop app" : "Launch the desktop app (requires Electron)"
        );
    }

    program.parse(process.argv, getParseOptions(env));
  }
}
