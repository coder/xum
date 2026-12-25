/**
 * `xum credentials setup`: installs the credential helper on Linux, which needs an administrator
 * once. macOS needs no setup, because the keychain knows the helper by its signature.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import {
  INSTALLED_BROKER,
  shippedBrokerPath,
} from "@/node/services/credentialBroker/appCredentialBroker";
import { launchBroker } from "@/node/services/credentialBroker/credentialBroker";
import { getParseOptions } from "./argv";

function run(command: string, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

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
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "xum-credentials-"));
  try {
    // Root cannot read inside the mount of an AppImage.
    const helper = path.join(temp, "xum-credential-broker");
    try {
      await fs.copyFile(paths.shipped, helper);
    } catch {
      console.error("This build of Xum has no credential helper.");
      return 1;
    }
    await fs.chmod(helper, 0o755);
    return process.getuid?.() === 0
      ? await installAsRoot(helper)
      : await installWithSudo(helper, paths.installed);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function installAsRoot(helper: string): Promise<number> {
  const code = await run(helper, ["install"]);
  if (code === 0) console.log("Xum itself must run as another user than root to use it.");
  return code;
}

async function installWithSudo(helper: string, installed: string): Promise<number> {
  console.log("Installing the credential helper needs administrator rights.");
  const code = await run("sudo", ["--", helper, "install"]);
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
