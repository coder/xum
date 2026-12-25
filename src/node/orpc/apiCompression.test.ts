import { afterEach, describe, expect, test } from "bun:test";
import express from "express";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as zlib from "node:zlib";
import { compressApiResponses } from "./apiCompression";

const LARGE = { rows: Array.from({ length: 500 }, (_, i) => `row ${i}`) };

describe("compressApiResponses", () => {
  let server: http.Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  async function serve(handler: express.RequestHandler): Promise<number> {
    const app = express();
    app.use("/api", compressApiResponses, handler);
    const started = http.createServer(app);
    server = started;
    await new Promise<void>((resolve) => started.listen(0, "127.0.0.1", resolve));
    return (started.address() as AddressInfo).port;
  }

  function get(port: number, encoding = "gzip"): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      http
        .get({ port, path: "/api/x", headers: { "Accept-Encoding": encoding } }, resolve)
        .on("error", reject);
    });
  }

  async function body(res: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  // Express sends the headers from inside `end`; oRPC calls writeHead itself.
  test.each<[string, express.RequestHandler]>([
    ["implicit headers", (_req, res) => void res.json(LARGE)],
    [
      "writeHead",
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(LARGE));
      },
    ],
  ])("gzips a large JSON reply sent with %s", async (_name, handler) => {
    const res = await get(await serve(handler));
    const bytes = await body(res);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers["content-length"]).toBeUndefined();
    expect(JSON.parse(zlib.gunzipSync(bytes).toString())).toEqual(LARGE);
  });

  test("leaves a small reply, an image and a client without gzip alone", async () => {
    const small = await get(await serve((_req, res) => void res.json({ ok: true })));
    expect(small.headers["content-encoding"]).toBeUndefined();
    expect((await body(small)).toString()).toBe('{"ok":true}');

    const pixels = Buffer.alloc(4096, 7);
    const image = await get(await serve((_req, res) => void res.type("png").send(pixels)));
    expect(image.headers["content-encoding"]).toBeUndefined();
    expect(await body(image)).toEqual(pixels);

    const plain = await get(await serve((_req, res) => void res.json(LARGE)), "identity");
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse((await body(plain)).toString())).toEqual(LARGE);
  });

  test("delivers each event while the stream stays open, and ends with the client", async () => {
    let closed: () => void = () => undefined;
    const closedByClient = new Promise<void>((resolve) => (closed = resolve));
    const port = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: 1\n\n");
      res.on("close", closed);
    });
    const res = await get(port);
    expect(res.headers["content-encoding"]).toBe("gzip");
    const first = await new Promise<string>((resolve) => {
      const gunzip = res.pipe(zlib.createGunzip());
      gunzip.on("error", () => undefined);
      gunzip.once("data", (chunk: Buffer) => resolve(chunk.toString()));
    });
    expect(first).toBe("data: 1\n\n");
    res.destroy();
    await closedByClient;
  });

  test("a body larger than every buffer arrives whole through backpressure", async () => {
    const chunk = Buffer.from(Array.from({ length: 64 * 1024 }, () => Math.random() * 256));
    const port = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      let left = 200;
      const send = (): void => {
        while (left > 0) {
          left -= 1;
          if (!res.write(chunk)) return void res.once("drain", send);
        }
        res.end();
      };
      send();
    });
    const bytes = zlib.gunzipSync(await body(await get(port)));
    expect(bytes.length).toBe(200 * chunk.length);
  });
});
