import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { MockAgent, request } from "undici/index.js";
import * as jsonc from "jsonc-parser";
import { FileLeaseManager } from "@/node/config/fileLeaseManager";
import { ProvidersConfigStore, type ProvidersConfig } from "@/node/config/providersConfigStore";
import { isGenuineBroker, launchAppBroker, resolveBrokerBinary } from "./appCredentialBroker";
import { CredentialBroker, KEY_HEADERS, launchBroker } from "./credentialBroker";
import { FakeBroker } from "./fakeBroker.testHarness";
import { providerPlaces, sealProviderCredentials } from "./sealProviderCredentials";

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
    const stored = [...fake.values.values()].map(({ routes: _routes, ...rest }) => rest);
    expect(stored).toEqual([
      {
        value: KEY,
        label: "anthropic apiKey",
        origins: ["https://api.anthropic.com"],
        headers: KEY_HEADERS,
      },
      {
        value: "synthetic-gateway-key",
        label: "gateway apiKey",
        origins: ["https://gateway.test:8443"],
        headers: KEY_HEADERS,
      },
      {
        value: "synthetic-header",
        label: "gateway headers.X-Auth-Token",
        origins: ["https://gateway.test:8443"],
        headers: ["X-Auth-Token"],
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
      if (route === "POST /v1/credentials") save({ anthropic: { apiKey: "typed-meanwhile" } });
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

  const codexOauth = { type: "oauth", access: "SYNTH-a", refresh: "SYNTH-r", expires: 1 };

  test("moves a login as a whole, with the servers and the renewal of its tokens fixed", async () => {
    const coderOauth = {
      type: "oauth",
      sessionId: "s",
      deploymentUrl: "https://coder.test",
      access: "SYNTH-ca",
      refresh: "SYNTH-cr",
      clientId: "client",
      clientSecret: "SYNTH-cs",
      registrationAccessToken: "SYNTH-crat",
      registrationClientUri: "https://coder.test/oauth2/clients/7",
      expires: 1,
    };
    save({ openai: { codexOauth }, coder: { deploymentUrl: "https://moved.test", coderOauth } });
    expect(await seal()).toMatchObject({ sealed: 6, kept: [] });
    expect(await rawFile()).not.toContain("SYNTH");
    const stored = Object.fromEntries(
      [...fake.values].map(([id, { value, ...rest }]) => [value, { id, ...rest }])
    );
    const grantsOf = (prefix: string) => ({
      access_token: stored[`SYNTH-${prefix}a`].id,
      refresh_token: "self",
    });
    expect(stored["SYNTH-a"]).toMatchObject({
      origins: ["https://chatgpt.com"],
      routes: ["POST /backend-api/codex/responses"],
    });
    expect(stored["SYNTH-r"]).toMatchObject({
      exchange: ["https://auth.openai.com/oauth/token"],
      grants: grantsOf(""),
    });
    expect(stored["SYNTH-ca"]).toMatchObject({
      origins: ["https://coder.test"],
      routes: ["GET /api/v2/ai/providers", "GET /api/v2/aibridge/*", "POST /api/v2/aibridge/*"],
    });
    expect(stored["SYNTH-crat"]).toMatchObject({ routes: ["PUT /oauth2/clients/7"] });
    expect(stored["SYNTH-cr"]).toMatchObject({
      exchange: ["https://coder.test/oauth2/tokens", "https://coder.test/oauth2/revoke"],
      grants: grantsOf("c"),
    });
  });

  test("keeps a whole login in the file when one of its tokens cannot move", async () => {
    save({ openai: { codexOauth } });
    const before = await rawFile();
    let stores = 0;
    fake.onAdmin = (route) =>
      route === "POST /v1/credentials" && ++stores === 2 ? new Error("full") : undefined;
    expect(await seal()).toMatchObject({
      sealed: 0,
      kept: [{ provider: "openai", field: "codexOauth", reason: "full" }],
    });
    expect(await rawFile()).toBe(before);
    expect(fake.values.size).toBe(0);
  });

  test("a token that changed later moves next to the ones that are stored", async () => {
    save({ openai: { codexOauth } });
    await seal();
    const login = store.loadProvidersConfig()!.openai!.codexOauth as Record<string, unknown>;
    save({ openai: { codexOauth: { ...login, refresh: "SYNTH-r2" } } });
    expect((await seal()).sealed).toBe(1);
    const renewed = [...fake.values.values()].find(({ value }) => value === "SYNTH-r2");
    expect(renewed).toMatchObject({ grants: { access_token: login.access } });
  });

  test("binds a key to the base URL that is in use", () => {
    const env = { ANTHROPIC_BASE_URL: "https://proxy.test/anthropic" };
    expect(providerPlaces("anthropic", {}, env).origins).toEqual([
      "https://api.anthropic.com",
      "https://proxy.test",
    ]);
    expect(providerPlaces("anthropic", { baseUrl: "https://mine.test/v1" }, env).origins).toEqual([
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

test.each([
  ["exits", "process.exit(3)", "exited with code 3"],
  ["prints something else", "console.log('{}')", "protocol"],
])("a helper that %s leaves the credentials unprotected", async (_how, script, reason) => {
  const failing = new CredentialBroker(() => launchBroker(process.execPath, ["-e", script]));
  expect(await failing.status()).toEqual({
    state: "unprotected",
    reason: expect.stringContaining(reason) as string,
  });
});

test("an install without a helper uses the one that another install shared", async () => {
  const [shipped, missing] = ["desktop", "npm"].map((dir) => path.join(root, dir, "helper"));
  const home = path.join(root, "home");
  await fs.mkdir(path.dirname(shipped), { recursive: true });
  // Each starts with a hello line that says whether the helper has a store of its own.
  const ship = async (version: string, isolated: boolean) => {
    const hello = JSON.stringify({ protocol: 1, socket: "s", token: "t", isolated });
    await fs.writeFile(shipped, `#!/bin/sh\n# ${version}\necho '${hello}'\ncat > /dev/null\n`, {
      mode: 0o755,
    });
    const { stop } = await launchAppBroker(home, shipped, "darwin", () => Promise.resolve(true));
    stop();
  };
  const shared = async () => {
    const file = await resolveBrokerBinary(home, missing, "darwin");
    return file && /# (.*)/.exec(await fs.readFile(file, "utf-8"))?.[1];
  };
  expect(await shared()).toBeUndefined();
  await ship("v1", true);
  expect(await shared()).toBe("v1");
  await ship("v2", true);
  expect(await shared()).toBe("v2");
  // A local build without a signature cannot open the store of the others.
  await ship("unsigned", false);
  expect(await shared()).toBe("v2");
  const file = (await resolveBrokerBinary(home, missing, "darwin"))!;
  expect((await fs.stat(file)).mode & 0o777).toBe(0o700);
});

test.skipIf(process.platform === "win32")(
  "a program that only says that it protects keys gets none",
  async () => {
    const home = path.join(root, "home");
    const planted = path.join(root, "planted");
    const hello = JSON.stringify({ protocol: 1, socket: "s", token: "t", isolated: true });
    await fs.writeFile(planted, `#!/bin/sh\necho '${hello}'\ncat > /dev/null\n`, { mode: 0o755 });
    for (const platform of ["darwin", "linux"] as const) {
      const fooled = new CredentialBroker(() => launchAppBroker(home, planted, platform));
      expect(await fooled.status()).toMatchObject({ state: "unprotected" });
      fooled.dispose();
    }
    expect(await resolveBrokerBinary(home, "missing", "darwin")).toBeUndefined();
    expect(await isGenuineBroker("/bin/ls")).toBe(false);
  }
);
