import * as fs from "node:fs";
import * as path from "node:path";
import { getXumHome } from "@/common/constants/paths";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import { ensurePrivateDirSync } from "@/node/utils/fs";
import writeFileAtomic from "@/node/utils/writeFileAtomic";
import { CredentialBroker, launchBroker } from "./credentialBroker";

const FILE_NAME = `xum-credential-broker-${process.platform}-${process.arch}`;

/** The helper that this build ships, in the desktop app or the npm package. */
function shippedBinary(distDir: string): string | undefined {
  const file = path
    .join(distDir, "native", FILE_NAME)
    // The system cannot start a program that is inside the app archive.
    .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  return fs.existsSync(file) ? file : undefined;
}

/**
 * The desktop app and an npm `xum` share the Xum home, and so the references in it. An install
 * without a helper runs the copy that another one left there: the keychain knows the program by its
 * signature, not by its path.
 */
export function resolveBrokerBinary(
  xumHome: string,
  distDir: string = path.resolve(__dirname, "../../..")
): string | undefined {
  const shipped = shippedBinary(distDir);
  const shared = path.join(xumHome, "runtime", "credential-broker", FILE_NAME);
  if (shipped === undefined) return fs.existsSync(shared) ? shared : undefined;
  try {
    const bytes = fs.readFileSync(shipped);
    if (!fs.existsSync(shared) || !fs.readFileSync(shared).equals(bytes)) {
      ensurePrivateDirSync(path.dirname(shared));
      writeFileAtomic.sync(shared, bytes, { mode: 0o700 });
    }
  } catch (error) {
    log.warn("[credential-broker] could not share the helper with other installs", {
      error: getErrorMessage(error),
    });
  }
  return shipped;
}

/** The broker of this process. The helper starts with the first use. */
export const appCredentialBroker = new CredentialBroker(() => {
  const xumHome = getXumHome();
  const binary = resolveBrokerBinary(xumHome);
  if (binary === undefined) throw new Error("this build of Xum has no credential broker");
  return launchBroker(binary, ["-audit", path.join(xumHome, "credential-audit.jsonl")]);
});
