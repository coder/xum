import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getXumHome } from "@/common/constants/paths";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import writeFileAtomic from "@/node/utils/writeFileAtomic";
import { CredentialBroker, launchBroker } from "./credentialBroker";

const FILE_NAME = `xum-credential-broker-${process.platform}-${process.arch}`;

async function readIfPresent(file: string): Promise<Buffer | undefined> {
  return fs.readFile(file).catch(() => undefined);
}

/**
 * The desktop app and an npm `xum` share the Xum home, and so the references in it. An install
 * without a helper runs the copy that another one left there: the keychain knows the program by its
 * signature, not by its path.
 */
export async function resolveBrokerBinary(
  xumHome: string,
  distDir: string = path.resolve(__dirname, "../../..")
): Promise<string | undefined> {
  const shipped = path
    .join(distDir, "native", FILE_NAME)
    // The system cannot start a program that is inside the app archive.
    .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  const shared = path.join(xumHome, "runtime", "credential-broker", FILE_NAME);
  const [shippedBytes, sharedBytes] = await Promise.all([shipped, shared].map(readIfPresent));
  if (shippedBytes === undefined) return sharedBytes === undefined ? undefined : shared;
  if (sharedBytes?.equals(shippedBytes) !== true) {
    try {
      await fs.mkdir(path.dirname(shared), { recursive: true, mode: 0o700 });
      await writeFileAtomic(shared, shippedBytes, { mode: 0o700 });
    } catch (error) {
      log.warn("[credential-broker] could not share the helper with other installs", {
        error: getErrorMessage(error),
      });
    }
  }
  return shipped;
}

/** The broker of this process. The helper starts with the first use. */
export const appCredentialBroker = new CredentialBroker(async () => {
  const xumHome = getXumHome();
  const binary = await resolveBrokerBinary(xumHome);
  if (binary === undefined) throw new Error("this build of Xum has no credential broker");
  return launchBroker(binary, ["-audit", path.join(xumHome, "credential-audit.jsonl")]);
}, getXumHome);
