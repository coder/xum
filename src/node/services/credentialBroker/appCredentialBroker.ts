import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getXumHome } from "@/common/constants/paths";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import writeFileAtomic from "@/node/utils/writeFileAtomic";
import { CredentialBroker, launchBroker } from "./credentialBroker";

const EXTENSION = process.platform === "win32" ? ".exe" : "";
const FILE_NAME = `xum-credential-broker-${process.platform}-${process.arch}${EXTENSION}`;
/** Where `xum credentials setup` installs the helper on Linux (see broker/store_linux.go). */
export const INSTALLED_BROKER = "/usr/local/libexec/xum-credential-broker";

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

/** The installed helper is the protected one; the shipped one only says that it is not set up. */
async function resolveLinuxBroker(shipped: string): Promise<string | undefined> {
  for (const file of [INSTALLED_BROKER, shipped]) {
    if ((await fs.stat(file).catch(() => undefined))?.isFile()) return file;
  }
  return undefined;
}

async function shareBroker(shared: string, helper: Buffer): Promise<void> {
  try {
    await fs.mkdir(path.dirname(shared), { recursive: true, mode: 0o700 });
    await writeFileAtomic(shared, helper, { mode: 0o700 });
  } catch (error) {
    log.warn("[credential-broker] could not share the helper with other installs", {
      error: getErrorMessage(error),
    });
  }
}

/**
 * On macOS and Windows, the desktop app and an npm `xum` share the Xum home, and so the references
 * in it. An install without a helper runs the copy that another one left there: the keychain knows
 * the program by its signature, not by its path, and the service on Windows serves every program.
 */
export async function resolveBrokerBinary(
  xumHome: string,
  shipped: string = shippedBrokerPath(),
  platform: NodeJS.Platform = process.platform
): Promise<string | undefined> {
  if (platform === "linux") return resolveLinuxBroker(shipped);
  const shared = path.join(xumHome, "runtime", "credential-broker", FILE_NAME);
  const [shippedBytes, sharedBytes] = await Promise.all([shipped, shared].map(readIfPresent));
  if (shippedBytes === undefined) return sharedBytes === undefined ? undefined : shared;
  if (sharedBytes?.equals(shippedBytes) !== true) await shareBroker(shared, shippedBytes);
  return shipped;
}

/** The broker of this process. The helper starts with the first use. */
export const appCredentialBroker = new CredentialBroker(async () => {
  const xumHome = getXumHome();
  const binary = await resolveBrokerBinary(xumHome);
  if (binary === undefined) throw new Error("this build of Xum has no credential broker");
  return launchBroker(binary, ["-audit", path.join(xumHome, "credential-audit.jsonl")]);
}, getXumHome);
