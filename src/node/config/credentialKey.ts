import { execFileSync } from "child_process";
import * as crypto from "crypto";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";

/** The key that encrypts stored credentials. Null means: there is none now, so use plaintext. */
export interface CredentialKey {
  /** For credentials that are already encrypted. */
  read(): Buffer | null;
  /** For credentials that are saved now. Creates the key on first use. */
  readForSaving(): Buffer | null;
}

const SERVICE = "Xum credentials";
const ACCOUNT = "xum";
const KEY_HEX = /^[0-9a-f]{64}$/;
// Exit codes of `security`.
const ITEM_NOT_FOUND = 44;
const DUPLICATE_ITEM = 45;
// A locked keychain can open a password dialog, and nobody may be there to answer it.
const SECURITY_TIMEOUT_MS = 10_000;
const RETRY_AFTER_MS = 30_000;

function exitCode(error: unknown): unknown {
  return (error as { status?: unknown }).status;
}

/**
 * Keeps the key in the user's login keychain, through Apple's `security` tool as Claude Code does,
 * because `xum server` runs on plain Node and has no Electron safeStorage. Any program of the user
 * can run the same tool: this keeps secrets out of files, and is no barrier against a program that
 * looks for them.
 */
export class KeychainCredentialKey implements CredentialKey {
  private key: Buffer | null = null;
  private retryAt = 0;

  /** `keychainPath` replaces the login keychain in tests. */
  constructor(private readonly keychainPath?: string) {}

  read(): Buffer | null {
    return this.load(false);
  }

  readForSaving(): Buffer | null {
    // The way back to plaintext files, which an older Xum needs after a downgrade.
    return process.env.XUM_CREDENTIAL_STORAGE === "file" ? null : this.load(true);
  }

  private load(create: boolean): Buffer | null {
    if (this.key || Date.now() < this.retryAt) return this.key;
    try {
      this.key = this.find();
      if (!this.key && create) {
        this.add(crypto.randomBytes(32));
        this.key = this.find();
      }
    } catch (error) {
      this.retryAt = Date.now() + RETRY_AFTER_MS;
      log.warn("Could not use the macOS Keychain for credentials", {
        error: getErrorMessage(error),
      });
    }
    return this.key;
  }

  /** Null when the keychain has no key. Throws when it is locked or missing. */
  private find(): Buffer | null {
    const args = ["find-generic-password", "-a", ACCOUNT, "-s", SERVICE, "-w"];
    let hex: string;
    try {
      hex = this.security(this.keychainPath ? [...args, this.keychainPath] : args).trim();
    } catch (error) {
      if (exitCode(error) === ITEM_NOT_FOUND) return null;
      throw error;
    }
    if (!KEY_HEX.test(hex)) throw new Error(`The Keychain item "${SERVICE}" is not a Xum key`);
    return Buffer.from(hex, "hex");
  }

  private add(key: Buffer): void {
    const target = this.keychainPath ? ` "${this.keychainPath}"` : "";
    try {
      // On stdin, because every user of the machine can read the arguments of a process.
      this.security(
        ["-i"],
        `add-generic-password -a "${ACCOUNT}" -s "${SERVICE}" -w "${key.toString("hex")}"${target}\n`
      );
    } catch (error) {
      // Another Xum process added its key first: that one counts.
      if (exitCode(error) !== DUPLICATE_ITEM) throw error;
    }
  }

  private security(args: string[], input = ""): string {
    return execFileSync("/usr/bin/security", args, {
      input,
      encoding: "utf8",
      stdio: "pipe",
      timeout: SECURITY_TIMEOUT_MS,
    });
  }
}

const NO_KEY: CredentialKey = { read: () => null, readForSaving: () => null };

/** One per process, so each process reads the keychain once. Tests must not touch the real one. */
export const appCredentialKey: CredentialKey =
  process.platform === "darwin" && process.env.NODE_ENV !== "test"
    ? new KeychainCredentialKey()
    : NO_KEY;
