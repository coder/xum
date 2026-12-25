import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createConfigStores, type ConfigStores } from "@/node/config";
import { CredentialBroker } from "./credentialBroker";
import { CredentialProtection } from "./credentialProtection";
import { FakeBroker } from "./fakeBroker.testHarness";

let root: string;
let stores: ConfigStores;
let fake: FakeBroker;
let broker: CredentialBroker;
let protection: CredentialProtection;
/** The secrets of the MCP store. */
let mcp: string[];
/** How many login services hold back their refreshes now. */
let holding = 0;
async function paused<T>(run: () => Promise<T>): Promise<T> {
  holding++;
  try {
    return await run();
  } finally {
    holding--;
  }
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "xum-protection-"));
  stores = createConfigStores(root);
  fake = new FakeBroker();
  broker = new CredentialBroker(fake.launch, () => root);
  mcp = ["SYNTH-mcp"];
  protection = new CredentialProtection({
    broker,
    config: stores.config,
    store: stores.providersConfigStore,
    leases: stores.fileLeaseManager,
    codexOauthService: { withoutRefreshes: (run) => paused(run) },
    mcpOauthService: {
      withoutRenewals: (run) => paused(run),
      sealCredentials: async () => {
        const next: string[] = [];
        for (const value of mcp) {
          const plain = value.startsWith("SYNTH");
          next.push(
            plain
              ? await broker.store({ value, label: "m", exchange: ["https://a.test/t"] })
              : value
          );
        }
        mcp = next;
        return { sealed: 1, kept: [] };
      },
      mapSecrets: (map) => {
        mcp = mcp.map(map);
        return Promise.resolve();
      },
    },
  });
  stores.providersConfigStore.saveProvidersConfig({
    anthropic: { apiKey: "SYNTH-key", cacheTtl: "1h" },
  });
});
afterEach(async () => {
  broker.dispose();
  await fake.crash();
  await fs.rm(root, { recursive: true, force: true });
});

const providersFile = () => fs.readFile(path.join(root, "providers.jsonc"), "utf-8");

test("going back to files restores every credential and stays off until it is turned on", async () => {
  await protection.start();
  expect((await protection.status()).protection).toEqual({ state: "protected" });
  expect(await providersFile()).not.toContain("SYNTH");

  expect(await protection.setStorage("file")).toMatchObject({
    success: true,
    data: { storage: "file", protection: { state: "unprotected" } },
  });
  // What an older Xum reads: the plain key, with the other settings, and no reference.
  const file = await providersFile();
  expect(file).toContain('"apiKey": "SYNTH-key"');
  expect(file).toContain('"cacheTtl": "1h"');
  expect(file).not.toContain("credentialRefs");
  expect(mcp).toEqual(["SYNTH-mcp"]);
  await protection.start();
  expect(await providersFile()).toBe(file);

  expect(await protection.setStorage("protected")).toMatchObject({
    data: { storage: "protected", protection: { state: "protected" } },
  });
  expect(await providersFile()).not.toContain("SYNTH");
});

test("a token that is refreshed while the user confirms reaches the file", async () => {
  await protection.start();
  const held: Record<string, number> = {};
  fake.onAdmin = (route) => {
    held[route] = holding;
    if (!route.endsWith("/allow-reveal")) return;
    for (const stored of fake.values.values()) stored.value += "-refreshed";
  };
  expect(await protection.setStorage("file")).toMatchObject({ success: true });
  expect(await providersFile()).toContain('"apiKey": "SYNTH-key-refreshed"');
  expect(mcp).toEqual(["SYNTH-mcp-refreshed"]);
  // Refreshes stop only for the moment that the values take to reach the files.
  expect(held["POST /v1/credentials/allow-reveal"]).toBe(0);
  expect(held["POST /v1/credentials/reveal"]).toBe(2);
});

test("a providers.jsonc that cannot be parsed is left alone, and so are its credentials", async () => {
  await protection.start();
  fake.pruned.length = 0;
  const damaged = `${(await providersFile()).slice(0, -3)}, "openai": { "apiKey": "SYNTH-2" }`;
  await fs.writeFile(path.join(root, "providers.jsonc"), damaged);
  await protection.start();
  expect(fake.pruned).toEqual([]);
  expect(await protection.setStorage("file")).toMatchObject({ success: false });
  expect(await providersFile()).toBe(damaged);
});

test("a refused confirmation changes nothing", async () => {
  await protection.start();
  const before = await providersFile();
  const references = mcp;
  fake.onAdmin = (route) =>
    route.endsWith("/reveal") ? new Error("the request was not confirmed") : undefined;
  expect(await protection.setStorage("file")).toEqual({
    success: false,
    error: "the request was not confirmed",
  });
  expect(await providersFile()).toBe(before);
  expect(mcp).toEqual(references);
  expect((await protection.status()).storage).toBe("protected");
});

test("the startup cleanup keeps every credential that is in use", async () => {
  await protection.start();
  const [request] = fake.pruned as Array<{ owner: string; keep: string[] }>;
  expect(request.owner).toBe(root);
  expect(request.keep.toSorted()).toEqual([...fake.values.keys()].toSorted());
});

test("names old copies that hold secrets, and only those", async () => {
  const write = (name: string, value: unknown) =>
    fs.writeFile(path.join(root, name), JSON.stringify(value));
  await write("providers.jsonc.bak-1", { anthropic: { apiKey: "SYNTH-old" } });
  await write("mcp-oauth.json.bak", { tokens: { refresh_token: "SYNTH-old" } });
  await write("providers.jsonc.bak-2", { ollama: { baseUrl: "http://localhost" } });
  await write("providers.jsonc.bak-3", {
    a: { credentialRefs: { apiKey: `xumcred_${"a".repeat(32)}` } },
  });
  await write("notes.json", { apiKey: "SYNTH-other" });
  expect((await protection.status()).leftovers).toEqual([
    "mcp-oauth.json.bak",
    "providers.jsonc.bak-1",
  ]);
});
