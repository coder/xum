import { describe, expect, test } from "bun:test";
import { buildConnectionLink, pairingBaseUrls } from "./pairDeviceQr";

describe("buildConnectionLink", () => {
  test("URL-encodes the token", () => {
    expect(buildConnectionLink("http://10.0.0.2:8462", "a/b+c d")).toBe(
      "http://10.0.0.2:8462/?token=a%2Fb%2Bc%20d"
    );
  });

  test("keeps a reverse-proxy path prefix on the base URL", () => {
    expect(buildConnectionLink("https://devbox.tail4e2c.ts.net/xum", "tok")).toBe(
      "https://devbox.tail4e2c.ts.net/xum/?token=tok"
    );
  });
});

describe("pairingBaseUrls", () => {
  test("deduplicates network addresses and excludes loopback, wildcard and invalid entries", () => {
    const lan = "http://192.0.2.10:8462";
    expect(
      pairingBaseUrls({
        baseUrl: "http://127.0.0.1:8462",
        networkBaseUrls: [
          "http://localhost:8462",
          "http://local.localhost.:8462",
          "http://127.23.0.1:3000",
          "https://user@example.org",
          "http://example.org?test",
          "http://example.org#test",
          "ftp://example.org",
          "http://[::1]:3000",
          "http://0.0.0.0:3000",
          "invalid",
          lan,
          lan,
        ],
      })
    ).toEqual([lan]);
  });
  test("keeps a reachable base address after the network endpoints", () => {
    expect(
      pairingBaseUrls({
        baseUrl: "https://example.org/xum",
        networkBaseUrls: ["http://[2001:db8::1]:1234"],
      })
    ).toEqual(["http://[2001:db8::1]:1234", "https://example.org/xum"]);
  });
});
