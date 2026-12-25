import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as jsonc from "jsonc-parser";
import { parseCodexOauthAuth } from "@/node/utils/codexOauthAuth";
import { ProvidersConfigStore, type ProvidersConfig } from "./providersConfigStore";

const KEY_ID = `xumcred_${"a".repeat(32)}`;
const HEADER_ID = `xumcred_${"b".repeat(32)}`;

describe("credential references in providers.jsonc", () => {
  let root: string;
  let store: ProvidersConfigStore;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "xum-credential-refs-"));
    store = new ProvidersConfigStore(root);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const onDisk = () =>
    jsonc.parse(fs.readFileSync(store.providersFile, "utf-8")) as Record<
      string,
      Record<string, unknown>
    >;
  const writeRaw = (value: unknown) =>
    fs.writeFileSync(store.providersFile, JSON.stringify(value), "utf-8");

  test("a placeholder leaves its field on disk and returns on load", () => {
    const config: ProvidersConfig = {
      gateway: {
        apiKey: KEY_ID,
        baseUrl: "https://gateway.test",
        headers: { "X-Api-Key": HEADER_ID, "X-Team": "blue" },
      },
    };
    store.saveProvidersConfig(config);
    expect(onDisk().gateway).toEqual({
      baseUrl: "https://gateway.test",
      headers: { "X-Team": "blue" },
      credentialRefs: { apiKey: KEY_ID, headers: { "X-Api-Key": HEADER_ID } },
    });
    expect(store.loadProvidersConfig()).toEqual(config);
  });

  test("a key that an older Xum saved next to the reference wins", () => {
    writeRaw({ anthropic: { apiKey: "typed-later", credentialRefs: { apiKey: KEY_ID } } });
    const loaded = store.loadProvidersConfig();
    expect(loaded?.anthropic?.apiKey).toBe("typed-later");
    store.saveProvidersConfig(loaded!);
    expect(onDisk().anthropic).toEqual({ apiKey: "typed-later" });
  });

  test("clearing a key drops its reference", () => {
    store.saveProvidersConfig({ anthropic: { apiKey: KEY_ID, cacheTtl: "1h" } });
    const loaded = store.loadProvidersConfig()!;
    delete loaded.anthropic!.apiKey;
    store.saveProvidersConfig(loaded);
    expect(onDisk().anthropic).toEqual({ cacheTtl: "1h" });
  });

  test("a sealed login reads as signed out in an older Xum, and as signed in here", () => {
    const codexOauth = { type: "oauth", access: KEY_ID, refresh: HEADER_ID, expires: 5 };
    store.saveProvidersConfig({ openai: { codexOauth } });
    const raw = onDisk().openai;
    expect(raw).toEqual({
      codexOauth: { type: "oauth", expires: 5 },
      credentialRefs: { codexOauth: { access: KEY_ID, refresh: HEADER_ID } },
    });
    expect(parseCodexOauthAuth(raw.codexOauth)).toBeNull();
    expect(parseCodexOauthAuth(store.loadProvidersConfig()?.openai?.codexOauth)).toMatchObject({
      access: KEY_ID,
      refresh: HEADER_ID,
    });
  });

  test("a login that an older Xum removed stays removed", () => {
    writeRaw({
      openai: { credentialRefs: { codexOauth: { access: KEY_ID, refresh: HEADER_ID } } },
    });
    expect(store.loadProvidersConfig()).toEqual({ openai: {} });
  });

  test("malformed references and sections never break loading", () => {
    writeRaw({
      anthropic: { credentialRefs: { apiKey: "not-a-placeholder", headers: [KEY_ID] } },
      openai: { credentialRefs: "x", apiKey: "sk-plain" },
      broken: null,
    });
    expect(store.loadProvidersConfig() as unknown).toEqual({
      anthropic: {},
      openai: { apiKey: "sk-plain" },
      broken: null,
    });
  });
});
