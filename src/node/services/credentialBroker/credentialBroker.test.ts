import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { MockAgent, request } from "undici/index.js";
import * as jsonc from "jsonc-parser";
import { FileLeaseManager } from "@/node/config/fileLeaseManager";
import { ProvidersConfigStore, type ProvidersConfig } from "@/node/config/providersConfigStore";
import { resolveBrokerBinary } from "./appCredentialBroker";
import { CredentialBroker } from "./credentialBroker";
import { FakeBroker } from "./fakeBroker.testHarness";
import { credentialOrigins, sealProviderCredentials } from "./sealProviderCredentials";

const KEY = "synthetic-anthropic-key";
const noHelper = () => {
  throw new Error("no credential broker");
};

let root: string;
let fake: FakeBroker;
let broker: CredentialBroker;
let store: ProvidersConfigStore;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "xum-broker-test-"));
  fake = new FakeBroker();
  broker = new CredentialBroker(fake.launch);
  store = new ProvidersConfigStore(root);
});
afterEach(async () => {
  broker.dispose();
  await fake.crash();
  await fs.rm(root, { recursive: true, force: true });
});

const seal = (using = broker) =>
  sealProviderCredentials({ broker: using, store, leases: new FileLeaseManager(root) });
const rawFile = () => fs.readFile(store.providersFile, "utf-8");
const save = (config: ProvidersConfig) => store.saveProvidersConfig(config);

describe("sealProviderCredentials", () => {
  test("moves keys and secret headers, and keeps every other setting", async () => {
    save({
      anthropic: { apiKey: KEY, cacheTtl: "1h" },
      gateway: {
        providerType: "openai-compatible",
        baseUrl: "https://gateway.test:8443/v1",
        apiKey: "synthetic-gateway-key",
        headers: { "X-Auth-Token": "synthetic-header", "X-Team": "blue" },
      },
    });
    const result = await seal();
    expect(result).toMatchObject({ sealed: 3, kept: [] });
    expect(await rawFile()).not.toMatch(/synthetic-/);
    expect([...fake.values.values()]).toEqual([
      { value: KEY, label: "anthropic apiKey", origins: ["https://api.anthropic.com"] },
      {
        value: "synthetic-gateway-key",
        label: "gateway apiKey",
        origins: ["https://gateway.test:8443"],
      },
      {
        value: "synthetic-header",
        label: "gateway X-Auth-Token",
        origins: ["https://gateway.test:8443"],
      },
    ]);
    const loaded = store.loadProvidersConfig() as Record<string, Record<string, unknown>>;
    expect(loaded.anthropic.cacheTtl).toBe("1h");
    expect(loaded.gateway.headers).toMatchObject({ "X-Team": "blue" });
    expect(fake.values.get(loaded.anthropic.apiKey as string)?.value).toBe(KEY);

    const before = await rawFile();
    expect(await seal()).toMatchObject({ sealed: 0, kept: [] });
    expect(await rawFile()).toBe(before);
  });

  const failures: Array<[string, () => CredentialBroker]> = [
    ["this build has no helper", () => new CredentialBroker(noHelper)],
    [
      "the helper is not isolated",
      () => {
        fake.hello = { isolated: false, reason: "unsigned" };
        return broker;
      },
    ],
    [
      "the helper speaks another protocol",
      () => {
        fake.hello = { protocol: 2 as unknown as 1 };
        return new CredentialBroker(async () => {
          const started = await fake.launch();
          if (started.hello.protocol !== 1) throw new Error("protocol");
          return started;
        });
      },
    ],
    [
      "the keychain is locked",
      () => {
        fake.onAdmin = () => new Error("the keychain is locked");
        return broker;
      },
    ],
    [
      "the stored copy does not verify",
      () => {
        fake.corrupt = true;
        return broker;
      },
    ],
  ];
  test.each(failures)("leaves the file untouched when %s", async (_name, arrange) => {
    save({ anthropic: { apiKey: KEY } });
    const before = await rawFile();
    expect((await seal(arrange())).sealed).toBe(0);
    expect(await rawFile()).toBe(before);
    expect(fake.values.size).toBe(0);
  });

  test("keeps a key that the user changed while it was stored", async () => {
    save({ anthropic: { apiKey: KEY } });
    fake.onAdmin = (route) => {
      if (route.endsWith("/verify")) save({ anthropic: { apiKey: "typed-meanwhile" } });
    };
    expect((await seal()).sealed).toBe(0);
    expect(store.loadProvidersConfig()?.anthropic?.apiKey).toBe("typed-meanwhile");
    expect(fake.values.size).toBe(0);
  });

  test("reports a credential whose server is unknown and leaves it usable", async () => {
    save({ unknown: { apiKey: "synthetic-unknown" } } as ProvidersConfig);
    expect((await seal()).kept).toEqual([
      { provider: "unknown", field: "apiKey", reason: "Xum does not know which server gets it" },
    ]);
    expect((jsonc.parse(await rawFile()) as { unknown: unknown }).unknown).toEqual({
      apiKey: "synthetic-unknown",
    });
  });

  test("binds a key to the base URL that is in use", () => {
    const env = { ANTHROPIC_BASE_URL: "https://proxy.test/anthropic" };
    expect(credentialOrigins("anthropic", {}, env)).toEqual([
      "https://api.anthropic.com",
      "https://proxy.test",
    ]);
    expect(credentialOrigins("anthropic", { baseUrl: "https://mine.test/v1" }, env)).toEqual([
      "https://mine.test",
    ]);
  });
});

describe("CredentialBroker routing", () => {
  const direct = () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get("https://api.test")
      .intercept({ path: "/v1/x?a=1", method: "POST" })
      .reply(200, "direct");
    return agent;
  };
  const send = async (headers: Record<string, string>) => {
    const response = await request("https://api.test/v1/x?a=1", {
      method: "POST",
      headers,
      body: "payload",
      dispatcher: direct().compose(broker.interceptor),
    });
    return response.body.text();
  };

  test("a request without a placeholder does not start the helper", async () => {
    expect(await send({ authorization: "Bearer plain" })).toBe("direct");
    expect(fake.launches).toBe(0);
  });

  test("a request with a placeholder goes to the helper, also after the helper crashed", async () => {
    const authorization = `Bearer xumcred_${"c".repeat(32)}`;
    for (const launches of [1, 2]) {
      const seen = JSON.parse(await send({ authorization, "x-other": "1" })) as {
        method: string;
        text: string;
        headers: Record<string, string>;
      };
      expect(seen).toMatchObject({ method: "POST", text: "payload" });
      expect(seen.headers).toMatchObject({
        authorization,
        "x-other": "1",
        "x-xum-broker-target": "https://api.test/v1/x?a=1",
      });
      expect(fake.launches).toBe(launches);
      await fake.crash();
    }
  });

  test("a request with a placeholder fails when no helper starts", async () => {
    broker = new CredentialBroker(noHelper);
    const sent = send({ authorization: `Bearer xumcred_${"c".repeat(32)}` });
    expect(sent).rejects.toThrow("no credential broker");
    await sent.catch(() => undefined);
  });
});

test("an install without a helper uses the one that another install shared", async () => {
  const name = `xum-credential-broker-${process.platform}-${process.arch}`;
  const [desktop, npm, home] = ["desktop", "npm", "home"].map((dir) => path.join(root, dir));
  const shipped = path.join(desktop, "native", name);
  await fs.mkdir(path.dirname(shipped), { recursive: true });
  expect(await resolveBrokerBinary(home, npm)).toBeUndefined();
  for (const version of ["v1", "v2"]) {
    await fs.writeFile(shipped, version);
    expect(await resolveBrokerBinary(home, desktop)).toBe(shipped);
    const shared = (await resolveBrokerBinary(home, npm))!;
    expect(await fs.readFile(shared, "utf-8")).toBe(version);
    expect((await fs.stat(shared)).mode & 0o777).toBe(0o700);
  }
});
