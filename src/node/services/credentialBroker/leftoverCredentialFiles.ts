import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CREDENTIAL_PLACEHOLDER } from "@/node/config/credentialRefs";

const COPY_NAME = /^(providers\.jsonc|mcp-oauth\.json)[.~-].+/;
const SECRET_FIELD =
  /"(?:apiKey|bearerToken|secretAccessKey|access|refresh|clientSecret|access_token|refresh_token|client_secret)"\s*:\s*"([^"]+)"/g;
// A copy with every model catalog is a few hundred KB.
const MAX_BYTES = 5 * 1024 * 1024;

/** Copies of the credential files, made by hand or by a tool, that the import does not touch. */
export async function findLeftoverCredentialFiles(xumHome: string): Promise<string[]> {
  const names = await fs.readdir(xumHome).catch((): string[] => []);
  const found = await Promise.all(
    names
      .filter((name) => COPY_NAME.test(name) && !name.endsWith(".lock"))
      .map(async (name) => {
        const file = path.join(xumHome, name);
        const stat = await fs.stat(file).catch(() => undefined);
        if (!stat?.isFile() || stat.size > MAX_BYTES) return undefined;
        const text = await fs.readFile(file, "utf-8").catch(() => "");
        const secrets = [...text.matchAll(SECRET_FIELD)].filter(
          ([, value]) => !CREDENTIAL_PLACEHOLDER.test(value) && !value.startsWith("op://")
        );
        return secrets.length > 0 ? name : undefined;
      })
  );
  return found.filter((name) => name !== undefined).sort();
}
