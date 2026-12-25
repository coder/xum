import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { BrokerHello, BrokerProcess } from "./credentialBroker";

interface StoredCredential {
  value: string;
  label: string;
  origins: string[];
  grants?: Record<string, string>;
}

/** The admin routes of `broker/`, and a forward route that reports the request instead of sending it. */
export class FakeBroker {
  readonly values = new Map<string, StoredCredential>();
  private nextId = 1;
  launches = 0;
  hello: Partial<BrokerHello> = {};
  /** Runs before each admin request; an Error answer fails the request. */
  onAdmin: (route: string) => Error | void | Promise<void> = () => undefined;
  corrupt = false;
  private servers: Array<{ server: http.Server; dir: string; exit: () => void }> = [];

  readonly launch = async (): Promise<BrokerProcess> => {
    this.launches++;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xum-fake-broker-"));
    const socket = path.join(dir, "s");
    const server = http.createServer((req, res) => {
      void this.answer(req).then(({ status, body }) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body === undefined ? "" : JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    let exit = () => undefined as void;
    const exited = new Promise<void>((resolve) => (exit = resolve));
    this.servers.push({ server, dir, exit });
    const hello = { protocol: 1 as const, socket, token: "session", isolated: true, ...this.hello };
    return { hello, exited, stop: () => exit() };
  };

  /** Ends every running helper, as a crash would. */
  async crash(): Promise<void> {
    for (const { server, dir, exit } of this.servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(dir, { recursive: true, force: true });
      exit();
    }
  }

  private async answer(req: http.IncomingMessage): Promise<{ status: number; body?: unknown }> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString();
    if (req.headers["x-xum-broker-token"] !== "session") return { status: 401 };
    if (req.url === "/v1/forward") {
      return { status: 200, body: { method: req.method, headers: req.headers, text } };
    }
    const route = `${req.method} ${req.url}`;
    const failure = await this.onAdmin(route);
    if (failure) return { status: 503, body: { error: { message: failure.message } } };
    if (req.method === "DELETE") {
      this.values.delete(path.basename(req.url ?? ""));
      return { status: 204 };
    }
    const input = JSON.parse(text) as StoredCredential & { id: string };
    if (req.url === "/v1/credentials/verify") {
      const match = !this.corrupt && this.values.get(input.id)?.value === input.value;
      return { status: 200, body: { match } };
    }
    const id = `xumcred_${(this.nextId++).toString(16).padStart(32, "0")}`;
    this.values.set(id, input);
    return { status: 201, body: { id } };
  }
}
