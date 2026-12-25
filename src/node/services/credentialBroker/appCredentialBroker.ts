import * as fs from "node:fs";
import * as path from "node:path";
import { getXumHome } from "@/common/constants/paths";
import { CredentialBroker, launchBroker } from "./credentialBroker";

/** The helper of this build: the desktop app and the npm package both ship it in dist/native. */
export function findBrokerBinary(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  distDir: string = path.resolve(__dirname, "../../..")
): string | undefined {
  const file = path
    .join(distDir, "native", `xum-credential-broker-${platform}-${arch}`)
    // The system cannot start a program that is inside the app archive.
    .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  return fs.existsSync(file) ? file : undefined;
}

const binary = findBrokerBinary();

/** The broker of this process. The helper starts with the first use. */
export const appCredentialBroker = new CredentialBroker(
  binary === undefined
    ? undefined
    : () => launchBroker(binary, ["-audit", path.join(getXumHome(), "credential-audit.jsonl")])
);
