import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getXumHome } from "@/common/constants/paths";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import writeFileAtomic from "@/node/utils/writeFileAtomic";
import { CredentialBroker, launchBroker, type BrokerProcess } from "./credentialBroker";

const EXTENSION = process.platform === "win32" ? ".exe" : "";
const FILE_NAME = `xum-credential-broker-${process.platform}-${process.arch}${EXTENSION}`;
/**
 * Where `xum credentials setup` installs the helper (see broker/store_linux.go and
 * broker/store_windows.go). Only an administrator writes there.
 */
export const INSTALLED_BROKERS: Partial<Record<NodeJS.Platform, string>> = {
  linux: "/usr/local/libexec/xum-credential-broker",
  win32: path.win32.join(
    process.env.ProgramFiles ?? "C:\\Program Files",
    "Xum Credential Broker",
    "xum-credential-broker.exe"
  ),
};

/** The helper that this build ships, whether it exists or not. */
export function shippedBrokerPath(distDir: string = path.resolve(__dirname, "../../..")): string {
  return (
    path
      .join(distDir, "native", FILE_NAME)
      // The system cannot start a program that is inside the app archive.
      .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`)
  );
}

async function readIfPresent(file: string): Promise<Buffer | undefined> {
  return fs.readFile(file).catch(() => undefined);
}

async function firstFile(files: string[]): Promise<string | undefined> {
  for (const file of files) {
    if ((await fs.stat(file).catch(() => undefined))?.isFile()) return file;
  }
  return undefined;
}

function sharedBrokerPath(xumHome: string): string {
  return path.join(xumHome, "runtime", "credential-broker", FILE_NAME);
}

async function shareBroker(shared: string, shipped: string): Promise<void> {
  try {
    const [helper, current] = await Promise.all([fs.readFile(shipped), readIfPresent(shared)]);
    if (current?.equals(helper)) return;
    await fs.mkdir(path.dirname(shared), { recursive: true, mode: 0o700 });
    await writeFileAtomic(shared, helper, { mode: 0o700 });
  } catch (error) {
    log.warn("[credential-broker] could not share the helper with other installs", {
      error: getErrorMessage(error),
    });
  }
}

/**
 * On macOS, the desktop app and an npm `xum` share the Xum home, and so the references in it. An
 * install without a helper runs the copy that another one left there: the keychain knows the
 * program by its signature, not by its path. On the other systems the installed helper is the
 * protected one, and the shipped one only says that it is not set up.
 */
export async function resolveBrokerBinary(
  xumHome: string,
  shipped: string = shippedBrokerPath(),
  platform: NodeJS.Platform = process.platform
): Promise<string | undefined> {
  const installed = INSTALLED_BROKERS[platform];
  return firstFile(installed ? [installed, shipped] : [shipped, sharedBrokerPath(xumHome)]);
}

/** Coder's helper, as the keychain knows it (see scripts/macos-signing/check-npm-helper.sh). */
const HELPER_REQUIREMENT =
  'identifier "com.coder.xum.credential-broker" and anchor apple generic and certificate leaf[subject.OU] = "4399GN35BJ"';

/**
 * Whether a program is the real helper. Any program of the user can put another one in the Xum home,
 * which says that it protects keys and gets the next one.
 */
export async function isGenuineBroker(
  binary: string,
  platform: NodeJS.Platform = process.platform
): Promise<boolean> {
  if (platform !== "darwin") return binary === INSTALLED_BROKERS[platform];
  const args = ["--verify", "--strict", `-R=${HELPER_REQUIREMENT}`, binary];
  return new Promise((resolve) => {
    execFile("/usr/bin/codesign", args, { timeout: 10_000 }, (error) => resolve(error === null));
  });
}

/** Starts the helper of this install. The parameters are for tests. */
export async function launchAppBroker(
  xumHome: string,
  shipped: string = shippedBrokerPath(),
  platform: NodeJS.Platform = process.platform,
  isGenuine: typeof isGenuineBroker = isGenuineBroker
): Promise<BrokerProcess> {
  const binary = await resolveBrokerBinary(xumHome, shipped, platform);
  if (binary === undefined) throw new Error("this build of Xum has no credential broker");
  const genuine = await isGenuine(binary, platform);
  const started = await launchBroker(binary, [
    "-audit",
    path.join(xumHome, "credential-audit.jsonl"),
  ]);
  if (started.hello.isolated && !genuine) {
    const reason = "the credential helper is not the one that Coder signed";
    return { ...started, hello: { ...started.hello, isolated: false, reason } };
  }
  // A local build without a signature must not replace a helper that can open the store.
  if (platform === "darwin" && binary === shipped && started.hello.isolated) {
    await shareBroker(sharedBrokerPath(xumHome), shipped);
  }
  return started;
}

/** The broker of this process. The helper starts with the first use. */
export const appCredentialBroker = new CredentialBroker(
  () => launchAppBroker(getXumHome()),
  getXumHome
);
