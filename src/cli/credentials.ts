/**
 * `xum credentials setup`: installs the credential helper on Linux and Windows, which needs an
 * administrator once. macOS needs no setup, because the keychain knows the helper by its signature.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { Command } from "commander";
import {
  INSTALLED_BROKERS,
  shippedBrokerPath,
} from "@/node/services/credentialBroker/appCredentialBroker";
import { launchBroker } from "@/node/services/credentialBroker/credentialBroker";
import { getParseOptions } from "./argv";

interface RunOptions {
  input?: Buffer;
  env?: NodeJS.ProcessEnv;
}

function run(command: string, args: string[], { input, env }: RunOptions = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: [input ? "pipe" : "inherit", "inherit", "inherit"],
      env,
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
    // The command can end before it reads everything, as after a wrong password.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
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

/**
 * The same for the administrator on Windows. It uses no command from a module, because the user can
 * put modules in front of those of the system.
 */
function installAsAdministrator(helper: string, hash: string): string {
  return `$ErrorActionPreference = "Stop"
    $bytes = [IO.File]::ReadAllBytes('${helper.replaceAll("'", "''")}')
    $hash = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace("-", "")
    if ($hash -ne "${hash}") { exit 3 }
    $dir = [IO.Path]::Combine([Environment]::GetFolderPath("ProgramFiles"), "Xum Credential Broker")
    [void][IO.Directory]::CreateDirectory($dir)
    $copy = [IO.Path]::Combine($dir, "setup-" + [Guid]::NewGuid() + ".exe")
    try {
      [IO.File]::WriteAllBytes($copy, $bytes)
      & $copy install
      $code = $LASTEXITCODE
    } finally {
      [IO.File]::Delete($copy)
    }
    exit $code`;
}

/** Runs a program on Windows after the prompt for an administrator. Both are PowerShell. */
function runElevated(program: string, args: string): Promise<number> {
  const script = `$ErrorActionPreference = "Stop"
    $process = Start-Process -FilePath ${program} -ArgumentList ${args} -Verb RunAs -WindowStyle Hidden -Wait -PassThru
    exit $process.ExitCode`;
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
}

/** `paths` and `platform` are for tests. */
export async function setup(
  paths: { shipped: string; installed?: string } = { shipped: shippedBrokerPath() },
  platform: NodeJS.Platform = process.platform
): Promise<number> {
  const installed = paths.installed ?? INSTALLED_BROKERS[platform] ?? "";
  if (platform === "darwin") {
    console.log("macOS needs no setup. Settings, Providers, Key storage shows the state.");
    return 0;
  }
  if (platform !== "linux" && platform !== "win32") {
    console.error("This command works only on Linux and Windows.");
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
  if (platform === "win32") return installWithPrompt(paths.shipped, hash, installed);
  const install = ["/bin/sh", "-c", INSTALL_AS_ROOT, "sh", hash];
  return process.getuid?.() === 0
    ? await installAsRoot(install, helper)
    : await installWithSudo(install, helper, installed);
}

async function installAsRoot([shell, ...args]: string[], input: Buffer): Promise<number> {
  const code = await run(shell, args, { input });
  if (code === 0) console.log("Xum itself must run as another user than root to use it.");
  return code;
}

async function installWithSudo(
  install: string[],
  input: Buffer,
  installed: string
): Promise<number> {
  console.log("Installing the credential helper needs administrator rights.");
  const code = await run("sudo", ["--", ...install], { input });
  return code === 0 ? checkProtection(installed) : code;
}

async function installWithPrompt(helper: string, hash: string, installed: string): Promise<number> {
  console.log("Installing the credential service needs administrator rights.");
  const script = Buffer.from(installAsAdministrator(helper, hash), "utf16le").toString("base64");
  const code = await runElevated(
    '"$PSHOME\\powershell.exe"',
    `"-NoProfile", "-NonInteractive", "-EncodedCommand", "${script}"`
  );
  if (code === 0) return checkProtection(installed);
  console.error(`The setup failed with exit code ${code}.`);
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
  const installed = INSTALLED_BROKERS[platform];
  if (platform === "win32") {
    // The administrator who confirms can be another user, so the command names this one.
    const user = "([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)";
    return runElevated(`"${installed ?? ""}"`, `allow-export, ${user}`);
  }
  if (installed) return run("sudo", ["--", installed, "allow-export"]);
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
