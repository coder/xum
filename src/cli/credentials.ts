/**
 * `xum credentials setup`: installs the credential helper on Linux and Windows, which needs an
 * administrator once. macOS needs no setup, because the keychain knows the helper by its signature.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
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

function run(command: string, args: string[], env = process.env): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", env });
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

/** Runs `helper` on Windows after the prompt for an administrator. `args` is PowerShell. */
function runElevated(helper: string, args: string): Promise<number> {
  const script = `$ErrorActionPreference = "Stop"
    $process = Start-Process -FilePath $env:XUM_HELPER -ArgumentList ${args} -Verb RunAs -WindowStyle Hidden -Wait -PassThru
    exit $process.ExitCode`;
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    ...process.env,
    XUM_HELPER: helper,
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
  if (platform === "win32") return installWithPrompt(paths.shipped);
  if (platform !== "linux") {
    console.error("This command works only on Linux and Windows.");
    return 1;
  }
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "xum-credentials-"));
  try {
    // Root cannot read inside the mount of an AppImage.
    const helper = path.join(temp, "xum-credential-broker");
    try {
      await fs.copyFile(paths.shipped, helper);
    } catch {
      return reportNoHelper();
    }
    await fs.chmod(helper, 0o755);
    return process.getuid?.() === 0
      ? await installAsRoot(helper)
      : await installWithSudo(helper, paths.installed);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

function reportNoHelper(): number {
  console.error("This build of Xum has no credential helper.");
  return 1;
}

async function installAsRoot(helper: string): Promise<number> {
  const code = await run(helper, ["install"]);
  if (code === 0) console.log("Xum itself must run as another user than root to use it.");
  return code;
}

async function installWithSudo(helper: string, installed: string): Promise<number> {
  console.log("Installing the credential helper needs administrator rights.");
  const code = await run("sudo", ["--", helper, "install"]);
  return code === 0 ? checkProtection(installed) : code;
}

async function installWithPrompt(helper: string): Promise<number> {
  if (!existsSync(helper)) return reportNoHelper();
  console.log("Installing the credential service needs administrator rights.");
  const code = await runElevated(helper, "install");
  if (code === 0) return checkProtection(helper);
  console.error(`The setup failed. To see why, run as administrator: "${helper}" install`);
  return code;
}

async function checkProtection(helper: string): Promise<number> {
  const { hello, stop } = await launchBroker(helper, []);
  stop();
  if (hello.isolated) return 0;
  console.error(`The helper is installed but does not protect keys here: ${hello.reason ?? ""}`);
  return 1;
}

/** Lets the user turn the protection off in Settings, which writes the keys back to files. */
export async function allowExport(platform = process.platform): Promise<number> {
  if (platform === "win32") {
    const programs = process.env.ProgramFiles ?? "C:\\Program Files";
    const installed = path.join(programs, "Xum Credential Broker", "xum-credential-broker.exe");
    // The administrator who confirms can be another user, so the command names this one.
    const user = "([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)";
    return runElevated(installed, `allow-export, ${user}`);
  }
  if (platform === "linux") return run("sudo", ["--", INSTALLED_BROKER, "allow-export"]);
  console.log("This system needs no command. Turn off the protection in Settings, Providers.");
  return 0;
}

export async function main(): Promise<number> {
  let code = 0;
  const program = new Command()
    .name("xum credentials")
    .description("Protect the provider keys that Xum stores");
  program
    .command("setup")
    .description("Install the credential helper (Linux and Windows, asks for administrator rights)")
    .action(async () => {
      code = await setup();
    });
  program
    .command("allow-export")
    .description("For 5 minutes, allow Settings to write the keys back to files")
    .action(async () => {
      code = await allowExport();
    });
  await program.parseAsync(process.argv, getParseOptions());
  return code;
}
