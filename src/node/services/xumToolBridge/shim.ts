import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { shellQuote } from "@/common/utils/shell";
import { VERSION } from "@/version";

/** How this process starts its own Xum CLI. */
export interface XumCliLaunch {
  /** node, bun, or the Electron binary, which runs the script as Node. */
  readonly execPath: string;
  /** The CLI router script, `dist/cli/index.js` in a build. */
  readonly entry: string;
  readonly electron: boolean;
}

/** The `xum` shim of one CLI launch, and what a sandboxed call must read to run it. */
export interface XumShim {
  readonly dir: string;
  readonly readPaths: readonly string[];
}

const CLI_ENTRY = /[\\/]cli[\\/]index\.[cm]?[jt]s$/;

/**
 * The launch of this process's CLI: its runtime binary and the router script it started from.
 * Null when the process did not start from the router (the Docker server bundle), which has no
 * `xum tool` to run. Bun sets `require.main` only in the entry module, so a CLI that bun runs from
 * source falls back to its script argument.
 */
export function resolveXumCliLaunch(
  mainFilename: string | undefined = require.main?.filename ?? process.argv[1],
  execPath: string = process.execPath,
  versions: NodeJS.ProcessVersions = process.versions
): XumCliLaunch | null {
  if (mainFilename === undefined || !CLI_ENTRY.test(mainFilename)) return null;
  return { execPath, entry: mainFilename, electron: "electron" in versions };
}

function shimScript(launch: XumCliLaunch): string {
  return [
    "#!/bin/sh",
    "# Written by Xum: runs the Xum build whose bridge serves `xum tool` in this bash call.",
    ...(launch.electron ? ["export ELECTRON_RUN_AS_NODE=1"] : []),
    `exec ${shellQuote(launch.execPath)} ${shellQuote(launch.entry)} "$@"`,
    "",
  ].join("\n");
}

/**
 * Writes `<xumHome>/runtime/bin/<version>-<hash>/xum` (mode 0555) unless it already holds this
 * launch. The content hash in the folder name keeps two builds that share a version (dirty
 * worktrees) from replacing each other's shim. The folder is outside every sandbox write root,
 * so a sandboxed command cannot replace the shim that a later call runs.
 */
export async function ensureXumShim(xumHome: string, launch: XumCliLaunch): Promise<XumShim> {
  const content = shimScript(launch);
  const hash = createHash("sha256").update(content).digest("hex").slice(0, 12);
  const version = VERSION.git_describe.replace(/[^A-Za-z0-9._-]/g, "_");
  const dir = path.join(xumHome, "runtime", "bin", `${version}-${hash}`);
  const file = path.join(dir, "xum");
  const current = await fs.readFile(file, "utf8").catch(() => undefined);
  if (current !== content) {
    await fs.mkdir(dir, { recursive: true });
    const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    await fs.writeFile(temp, content, { flag: "wx" });
    try {
      // Explicit: the CLI's umask (077) would drop group and other bits from a create mode.
      await fs.chmod(temp, 0o555);
      await fs.rename(temp, file);
    } catch (error) {
      await fs.rm(temp, { force: true });
      throw error;
    }
  }
  return { dir, readPaths: [dir, ...installReadPaths(launch)] };
}

/**
 * What the sandbox must open for the launch to run: the router's package (dist/cli/index.js needs
 * its node_modules) and the runtime, which for the macOS app is its whole bundle (frameworks and
 * app.asar.unpacked sit beside the binary).
 */
function installReadPaths(launch: XumCliLaunch): string[] {
  const packageRoot = path.resolve(path.dirname(launch.entry), "..", "..");
  const appBundle = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(launch.execPath)?.[1];
  return [packageRoot, appBundle ?? launch.execPath];
}
