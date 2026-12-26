import * as crypto from "crypto";
import { isPlainObject } from "@/common/utils/isPlainObject";
import type { CredentialKey } from "./credentialKey";

/**
 * Holds the encrypted secrets of a section (a provider, an MCP sign-in) on disk, in place of the
 * fields themselves: a Xum from before the encryption keeps the unknown field and shows the
 * section as not configured, where it would send an encrypted value as the key. The name also makes
 * xum_config_read redact it.
 */
export const ENCRYPTED_CREDENTIALS_FIELD = "encryptedCredentials";

const PREFIX = "v1:";
const IV_BYTES = 12;
const TAG_BYTES = 16;

type Section = Record<string, unknown>;
type SecretPath = readonly [string] | readonly [string, string];
interface Secret {
  path: SecretPath;
  value: string;
}
/** The places in a section that can hold a secret. */
export type SecretPaths = (section: Section) => readonly SecretPath[];

function encrypt(secrets: Secret[], key: Buffer): string {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(secrets), "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

/** Null when this key did not encrypt the value, for example in a file from another Mac. */
function decrypt(value: string, key: Buffer): Secret[] | null {
  if (!value.startsWith(PREFIX)) return null;
  const bytes = Buffer.from(value.slice(PREFIX.length), "base64");
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, bytes.subarray(0, IV_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const data = bytes.subarray(IV_BYTES + TAG_BYTES);
    return JSON.parse(
      decipher.update(data, undefined, "utf8") + decipher.final("utf8")
    ) as Secret[];
  } catch {
    return null;
  }
}

function valueAt(section: Section, [key, field]: SecretPath): unknown {
  const value = section[key];
  if (field === undefined) return value;
  return isPlainObject(value) ? value[field] : undefined;
}

function withValueAt(section: Section, [key, field]: SecretPath, value: unknown): Section {
  if (field !== undefined) {
    const parent = isPlainObject(section[key]) ? section[key] : {};
    return { ...section, [key]: withValueAt(parent, [field], value) };
  }
  const { [key]: _previous, ...others } = section;
  return value === undefined ? others : { ...others, [key]: value };
}

function plainSecrets(section: Section, secretPaths: SecretPaths): Secret[] {
  return secretPaths(section).flatMap((path) => {
    const value = valueAt(section, path);
    return typeof value === "string" && value.trim() !== "" ? [{ path, value }] : [];
  });
}

/**
 * Disk to memory: puts the secrets back in their fields. A section that cannot be decrypted now
 * keeps the encrypted field, so a later save does not lose it.
 */
export function decryptSection(section: Section, credentialKey: CredentialKey): Section {
  const { [ENCRYPTED_CREDENTIALS_FIELD]: encrypted, ...plain } = section;
  if (typeof encrypted !== "string") return section;
  const key = credentialKey.read();
  const secrets = key && decrypt(encrypted, key);
  if (!secrets) return section;
  return (
    secrets
      // A value next to the encrypted field is newer: a hand edit or an older Xum wrote it. A
      // login or header list that is gone was removed there.
      .filter(({ path }) => valueAt(plain, path) === undefined)
      .filter(({ path }) => path.length === 1 || isPlainObject(plain[path[0]]))
      .reduce((next, { path, value }) => withValueAt(next, path, value), plain)
  );
}

/** Memory to disk: encrypts the secrets, or leaves them as they are without a key. */
export function encryptSection(
  section: Section,
  secretPaths: SecretPaths,
  credentialKey: CredentialKey
): Section {
  // Decrypts first what an earlier read could not, so the new field holds those secrets too.
  const plain = decryptSection(section, credentialKey);
  const secrets = plainSecrets(plain, secretPaths);
  const key = secrets.length > 0 ? credentialKey.readForSaving() : null;
  if (!key) return plain;
  const stripped = secrets.reduce((next, { path }) => withValueAt(next, path, undefined), plain);
  return { ...stripped, [ENCRYPTED_CREDENTIALS_FIELD]: encrypt(secrets, key) };
}

/** Whether a save would move the secrets of this section, as it is on disk. */
export function needsMigration(
  section: Section,
  secretPaths: SecretPaths,
  credentialKey: CredentialKey
): boolean {
  const hasPlain = plainSecrets(section, secretPaths).length > 0;
  const hasEncrypted = section[ENCRYPTED_CREDENTIALS_FIELD] !== undefined;
  if (!hasPlain && !hasEncrypted) return false;
  if (credentialKey.readForSaving()) return hasPlain;
  return hasEncrypted && decryptSection(section, credentialKey) !== section;
}
