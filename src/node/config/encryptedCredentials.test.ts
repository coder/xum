import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { execFileSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { KeychainCredentialKey, type CredentialKey, type SecurityTool } from "./credentialKey";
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

/** `security` with one keychain in memory, and its exit codes. */
function fakeSecurity() {
  const state = { item: null as string | null, locked: false, calls: [] as string[][] };
  const fail = (status: number) => Object.assign(new Error("security failed"), { status });
  const run: SecurityTool = (args, input = "") => {
    state.calls.push(args);
    if (state.locked) throw fail(36);
    if (args[0] === "find-generic-password") {
      if (state.item === null) throw fail(44);
      return `${state.item}\n`;
    }
    if (state.item !== null) throw fail(45);
    state.item = /-w "([^"]*)"/.exec(input)?.[1] ?? null;
    return "";
  };
  return Object.assign(state, { run });
}

describe("KeychainCredentialKey", () => {
  afterEach(() => {
    delete process.env.XUM_CREDENTIAL_STORAGE;
    setSystemTime();
  });

  it("creates the key only for a save, once, and never shows it in the arguments", () => {
    const security = fakeSecurity();
    const key = new KeychainCredentialKey(security.run);
    expect(key.read()).toBeNull();
    expect(security.item).toBeNull();
    const created = key.readForSaving();
    expect(created?.toString("hex")).toBe(security.item ?? "");
    expect(created).toHaveLength(32);
    expect(security.calls.flat()).not.toContain(security.item);
    const calls = security.calls.length;
    expect(key.read()).toEqual(created);
    expect(security.calls).toHaveLength(calls);
  });

  it("uses the key of another process that saved one at the same time", () => {
    const security = fakeSecurity();
    const other = "ab".repeat(32);
    const key = new KeychainCredentialKey((args, input) => {
      if (args[0] === "-i") security.item = other;
      return security.run(args, input);
    });
    expect(key.readForSaving()?.toString("hex")).toBe(other);
    expect(security.item).toBe(other);
  });

  it("has no key while the keychain is locked, and tries again later", () => {
    const security = fakeSecurity();
    const created = new KeychainCredentialKey(security.run).readForSaving();
    security.locked = true;
    const key = new KeychainCredentialKey(security.run);
    setSystemTime(new Date("2026-01-01T00:00:00Z"));
    expect(key.read()).toBeNull();
    const calls = security.calls.length;
    expect(key.readForSaving()).toBeNull();
    expect(security.calls).toHaveLength(calls);
    security.locked = false;
    setSystemTime(new Date("2026-01-01T00:01:00Z"));
    expect(key.read()).toEqual(created);
  });

  it("does not use or replace an item that is not its key", () => {
    const security = fakeSecurity();
    security.item = "other";
    expect(new KeychainCredentialKey(security.run).readForSaving()).toBeNull();
    expect(security.item).toBe("other");
  });

  it("only reads when the user chose plaintext files", () => {
    const security = fakeSecurity();
    const created = new KeychainCredentialKey(security.run).readForSaving();
    process.env.XUM_CREDENTIAL_STORAGE = "file";
    const key = new KeychainCredentialKey(security.run);
    expect(key.readForSaving()).toBeNull();
    expect(key.read()).toEqual(created);
  });

  // With a keychain file of its own. Without an existing file, `security` uses the login keychain.
  it.skipIf(process.platform !== "darwin")("works with the real tool", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xum-keychain-"));
    const keychain = path.join(dir, "test.keychain-db");
    const security = (args: string[], input = "") =>
      execFileSync("/usr/bin/security", args, { input, encoding: "utf8", stdio: "pipe" });
    const inTestKeychain: SecurityTool = (args, input) => {
      if (!fs.existsSync(keychain)) throw new Error("the test keychain is gone");
      return args[0] === "-i"
        ? security(args, input?.replace(/\n$/, ` "${keychain}"\n`))
        : security([...args, keychain]);
    };
    security(["create-keychain", "-p", "test", keychain]);
    try {
      expect(new KeychainCredentialKey(inTestKeychain).read()).toBeNull();
      const created = new KeychainCredentialKey(inTestKeychain).readForSaving();
      expect(created).toHaveLength(32);
      expect(new KeychainCredentialKey(inTestKeychain).readForSaving()).toEqual(created);
    } finally {
      security(["delete-keychain", keychain]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
