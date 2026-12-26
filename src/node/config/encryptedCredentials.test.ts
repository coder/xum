import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { KeychainCredentialKey, type CredentialKey } from "./credentialKey";
import { ProvidersConfigStore } from "./providersConfigStore";

/** A keychain that the test can lock, and that can be turned off as with the opt-out. */
function fakeKey() {
  const bytes = crypto.randomBytes(32);
  const state = { locked: false, saveToFile: false };
  const key: CredentialKey = {
    read: () => (state.locked ? null : bytes),
    readForSaving: () => (state.locked || state.saveToFile ? null : bytes),
  };
  return Object.assign(state, { key });
}

describe("encrypted provider credentials", () => {
  let dir: string;
  let keychain: ReturnType<typeof fakeKey>;
  let store: ProvidersConfigStore;
  const config = {
    anthropic: {
      apiKey: "sk-secret-1",
      baseUrl: "https://proxy.example.com",
      headers: { "X-Team": "blue", Authorization: "Bearer secret-2" },
    },
    openai: { codexOauth: { type: "oauth", access: "secret-3", refresh: "secret-4", expires: 5 } },
    bedrock: { region: "us-east-1", accessKeyId: "secret-5", secretAccessKey: "secret-6" },
    ollama: { baseUrl: "http://localhost:11434" },
  };
  const onDisk = () => fs.readFileSync(store.providersFile, "utf-8");

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "xum-encrypted-credentials-"));
    keychain = fakeKey();
    store = new ProvidersConfigStore(dir, keychain.key);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("keeps secrets out of the file and gives them back on load", () => {
    store.saveProvidersConfig(config);
    expect(onDisk()).not.toContain("secret");
    expect(onDisk()).toContain("https://proxy.example.com");
    expect(onDisk()).toContain("X-Team");
    expect(store.loadProvidersConfig()).toEqual(config);
  });

  it("saves plaintext when there is no key, and still loads it later", () => {
    keychain.locked = true;
    store.saveProvidersConfig(config);
    expect(onDisk()).toContain("sk-secret-1");
    expect(store.loadProvidersConfig()).toEqual(config);
    keychain.locked = false;
    expect(store.loadProvidersConfig()).toEqual(config);
  });

  it("does not lose secrets when another field is saved while the keychain is locked", () => {
    store.saveProvidersConfig(config);
    keychain.locked = true;
    const loaded = store.loadProvidersConfig() as Record<string, Record<string, unknown>>;
    expect(loaded.anthropic.apiKey).toBeUndefined();
    store.saveProvidersConfig({
      ...loaded,
      anthropic: { ...loaded.anthropic, apiKey: "sk-secret-new", baseUrl: "https://b.example.com" },
    });
    keychain.locked = false;
    expect(store.loadProvidersConfig()).toEqual({
      ...config,
      anthropic: { ...config.anthropic, apiKey: "sk-secret-new", baseUrl: "https://b.example.com" },
    });
  });

  it("keeps what another Mac encrypted, until the user enters a new key for that provider", () => {
    store.saveProvidersConfig(config);
    const other = new ProvidersConfigStore(dir, fakeKey().key);
    const loaded = other.loadProvidersConfig() as Record<string, Record<string, unknown>>;
    other.saveProvidersConfig({ ...loaded, anthropic: { apiKey: "sk-secret-b" } });
    expect(other.loadProvidersConfig()?.anthropic).toEqual({ apiKey: "sk-secret-b" });
    expect(store.loadProvidersConfig()?.openai).toEqual(config.openai);
  });

  it("does not bring back a login that an older Xum removed", () => {
    store.saveProvidersConfig(config);
    const raw = JSON.parse(onDisk().replace(/^\/\/.*$/gm, "")) as Record<
      string,
      Record<string, unknown>
    >;
    delete raw.openai.codexOauth;
    fs.writeFileSync(store.providersFile, JSON.stringify(raw));
    expect(store.loadProvidersConfig()?.openai).toEqual({});
  });

  it("migrates a file from an older Xum and keeps its comments", () => {
    fs.writeFileSync(
      store.providersFile,
      `{\n  // my work account\n  "anthropic": { "apiKey": "sk-secret-1", "models": ["m"], },\n}\n`
    );
    store.migrateStoredCredentials();
    expect(onDisk()).toContain("// my work account");
    expect(onDisk()).not.toContain("secret");
    expect(store.loadProvidersConfig()).toEqual({
      anthropic: { apiKey: "sk-secret-1", models: ["m"] },
    });
    const migrated = onDisk();
    store.migrateStoredCredentials();
    expect(onDisk()).toBe(migrated);
  });

  it("writes everything back when the user chooses files, but not while it cannot decrypt", () => {
    store.saveProvidersConfig(config);
    const encrypted = onDisk();
    keychain.locked = true;
    store.migrateStoredCredentials();
    expect(onDisk()).toBe(encrypted);
    keychain.locked = false;
    keychain.saveToFile = true;
    store.migrateStoredCredentials();
    expect(new ProvidersConfigStore(dir).loadProvidersConfig()).toEqual(config);
  });

  it("leaves a damaged file alone", () => {
    const damaged = `{ "anthropic": { "apiKey": "sk-secret-1" `;
    fs.writeFileSync(store.providersFile, damaged);
    store.migrateStoredCredentials();
    expect(onDisk()).toBe(damaged);
  });
});

// Uses a keychain file of its own: tests must not touch the login keychain.
describe.skipIf(process.platform !== "darwin")("KeychainCredentialKey", () => {
  let dir: string;
  let keychain: string;
  const security = (...args: string[]) =>
    execFileSync("/usr/bin/security", args, { stdio: "pipe" });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "xum-keychain-"));
    keychain = path.join(dir, "test.keychain-db");
    security("create-keychain", "-p", "test", keychain);
    security("set-keychain-settings", keychain);
    security("unlock-keychain", "-p", "test", keychain);
  });
  afterEach(() => {
    security("delete-keychain", keychain);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("creates one key and gives it to every process", () => {
    expect(new KeychainCredentialKey(keychain).read()).toBeNull();
    const created = new KeychainCredentialKey(keychain).readForSaving();
    expect(created).toHaveLength(32);
    expect(new KeychainCredentialKey(keychain).read()).toEqual(created);
    expect(new KeychainCredentialKey(keychain).readForSaving()).toEqual(created);
  });

  it("does not use or replace an item that is not its key", () => {
    // Always with the path: without an existing one, `security` uses the login keychain.
    security("add-generic-password", "-a", "xum", "-s", "Xum credentials", "-w", "other", keychain);
    expect(new KeychainCredentialKey(keychain).readForSaving()).toBeNull();
    expect(
      security("find-generic-password", "-s", "Xum credentials", "-w", keychain).toString().trim()
    ).toBe("other");
  });
});
