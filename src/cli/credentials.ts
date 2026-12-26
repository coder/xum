/**
 * `xum credentials setup`: installs the credential helper on Linux, which needs an administrator
 * once. macOS needs no setup, because the keychain knows the helper by its signature.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { Command } from "commander";
import {
  INSTALLED_BROKER,
  shippedBrokerPath,
} from "@/node/services/credentialBroker/appCredentialBroker";
import { launchBroker } from "@/node/services/credentialBroker/credentialBroker";
import { getParseOptions } from "./argv";

function run(command: string, args: string[], input: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "inherit", "inherit"] });
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
    // The command can end before it reads everything, as after a wrong password.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}

/**
 * Root runs this with the helper as its input. Any program of the user can change a file that the
 * user owns, also while sudo asks for the password. So root makes its own copy, and runs that only
 * if it is what Xum read before. sudo can keep variables of the user, so the script sets those that
 * pick a program or a folder.
 */
const INSTALL_AS_ROOT = `set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin:/run/current-system/sw/bin
unset TMPDIR
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cat > "$dir/helper"
echo "$1  $dir/helper" | sha256sum -c - > /dev/null
chmod 755 "$dir/helper"
"$dir/helper" install < /dev/null`;

/** `paths` and `platform` are for tests. */
export async function setup(
  paths = { shipped: shippedBrokerPath(), installed: INSTALLED_BROKER },
  platform: NodeJS.Platform = process.platform
): Promise<number> {
  if (platform === "darwin") {
    console.log("macOS needs no setup. Settings, Providers, Key storage shows the state.");
    return 0;
  }
  if (platform !== "linux") {
    console.error("This command works only on Linux.");
    return 1;
  }
  let helper: Buffer;
  try {
    helper = await fs.readFile(paths.shipped);
  } catch {
    console.error("This build of Xum has no credential helper.");
    return 1;
  }
  const hash = createHash("sha256").update(helper).digest("hex");
  const install = ["/bin/sh", "-c", INSTALL_AS_ROOT, "sh", hash];
  return process.getuid?.() === 0
    ? await installAsRoot(install, helper)
    : await installWithSudo(install, helper, paths.installed);
}

async function installAsRoot([shell, ...args]: string[], helper: Buffer): Promise<number> {
  const code = await run(shell, args, helper);
  if (code === 0) console.log("Xum itself must run as another user than root to use it.");
  return code;
}

async function installWithSudo(
  install: string[],
  helper: Buffer,
  installed: string
): Promise<number> {
  console.log("Installing the credential helper needs administrator rights.");
  const code = await run("sudo", ["--", ...install], helper);
  if (code !== 0) return code;
  const { hello, stop } = await launchBroker(installed, []);
  stop();
  if (hello.isolated) return 0;
  console.error(`The helper is installed but does not protect keys here: ${hello.reason ?? ""}`);
  return 1;
}

export async function main(): Promise<number> {
  let code = 0;
  const program = new Command()
    .name("xum credentials")
    .description("Protect the provider keys that Xum stores");
  program
    .command("setup")
    .description("Install the credential helper (Linux, asks for administrator rights)")
    .action(async () => {
      code = await setup();
    });
  await program.parseAsync(process.argv, getParseOptions());
  return code;
}
