import { expect, test } from "bun:test";
import * as net from "node:net";
import { request } from "undici/index.js";
import { providerDispatcher } from "./providerDispatcher";

// undici closes an idle connection after 4 s when the server names no keep-alive limit, and its
// timers are coarse: this long after a response, that default has always fired.
const PAST_UNDICI_DEFAULT_KEEP_ALIVE_MS = 6_500;

test("an idle provider connection is reused after undici's default keep-alive time", async () => {
  const sockets: net.Socket[] = [];
  // A raw server, so that no `Keep-Alive` header overrides the client's own timeout.
  const server = net.createServer((socket) => {
    sockets.push(socket);
    let head = "";
    socket.on("data", (chunk) => {
      head += chunk.toString("latin1");
      if (!head.endsWith("\r\n\r\n")) return;
      head = "";
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const get = async () => {
    const response = await request(url, { dispatcher: providerDispatcher });
    return response.body.text();
  };
  try {
    expect(await get()).toBe("ok");
    await new Promise((resolve) => setTimeout(resolve, PAST_UNDICI_DEFAULT_KEEP_ALIVE_MS));
    expect(await get()).toBe("ok");
    expect(sockets).toHaveLength(1);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
}, 20_000);
