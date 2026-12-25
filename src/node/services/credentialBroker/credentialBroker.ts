import { spawn } from "node:child_process";
import * as net from "node:net";
import * as readline from "node:readline";
// Real undici under Bun too (the bare specifier is Bun's shim), so the tests run this code.
import { Agent, request, type buildConnector, type Dispatcher } from "undici/index.js";
import { z } from "zod";
import { CREDENTIAL_PLACEHOLDER } from "@/node/config/credentialRefs";
import { getErrorMessage } from "@/common/utils/errors";

const PROTOCOL = 1;
const HELLO_TIMEOUT_MS = 10_000;
const ADMIN_TIMEOUT_MS = 10_000;
/** The user confirms this one in a dialog on the Mac. */
const REVEAL_TIMEOUT_MS = 5 * 60_000;
const TOKEN_HEADER = "x-xum-broker-token";
const TARGET_HEADER = "x-xum-broker-target";
export const EXCHANGE_HEADER = "x-xum-broker-exchange";

const HelloSchema = z.object({
  protocol: z.literal(PROTOCOL),
  socket: z.string().min(1),
  token: z.string().min(1),
  isolated: z.boolean(),
  reason: z.string().optional(),
});

export type BrokerHello = z.infer<typeof HelloSchema>;

export interface BrokerProcess {
  hello: BrokerHello;
  exited: Promise<void>;
  stop: () => void;
}

/** The only places in a request that the broker puts a credential in (see Record in broker/proxy.go). */
export interface CredentialUse {
  /** Servers that get it, in one of `headers`, alone or as a bearer token. */
  origins?: string[];
  headers?: string[];
  /** OAuth endpoints that get it in the body or as the client password. */
  exchange?: string[];
  /** Which credential takes each secret field of the answers of those endpoints. */
  grants?: Record<string, string>;
}

/** The headers that carry a key in the APIs Xum calls. */
export const KEY_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "api-key"];

export type BrokerStatus =
  | { state: "protected" }
  /** Credentials stay in the config files, as before the broker. */
  | { state: "unprotected"; reason: string };

interface SocketAgentOptions {
  connect: buildConnector.connector;
  bodyTimeout: number;
  headersTimeout: number;
}
type SocketAgentConstructor = new (options: SocketAgentOptions) => Dispatcher;
// src/common/types/undici.d.ts narrows Agent's declared type to a stub (see pinnedHttpsFetch.ts).
const SocketAgent = Agent as SocketAgentConstructor;

const NEVER_STARTED: Dispatcher.DispatchController = {
  aborted: true,
  paused: false,
  reason: null,
  abort: () => undefined,
  pause: () => undefined,
  resume: () => undefined,
};

function connectTo(socketPath: string): buildConnector.connector {
  return (_options, callback) => {
    const socket = net.connect(socketPath);
    // undici sets the IP type of service where the runtime can, and a Unix socket refuses it.
    Object.assign(socket, { setTypeOfService: undefined });
    socket.once("connect", () => {
      socket.off("error", fail);
      callback(null, socket);
    });
    const fail = (error: Error) => callback(error, null);
    socket.once("error", fail);
  };
}

interface Session {
  hello: BrokerHello;
  agent: Dispatcher;
  stop: () => void;
}

/** Starts the helper. It ends when this process does, because its stdin closes. */
export async function launchBroker(binary: string, args: string[]): Promise<BrokerProcess> {
  const child = spawn(binary, args, {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  const stop = () => child.kill();
  try {
    const line = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("the credential broker did not start in time")),
        HELLO_TIMEOUT_MS
      );
      const settle = (done: () => void) => {
        clearTimeout(timer);
        done();
      };
      child.once("error", (error) => settle(() => reject(error)));
      child.once("exit", (code) =>
        settle(() => reject(new Error(`the credential broker exited with code ${String(code)}`)))
      );
      readline
        .createInterface({ input: child.stdout })
        .once("line", (text) => settle(() => resolve(text)));
    });
    const hello = HelloSchema.parse(JSON.parse(line));
    // `xum run` must be able to end while the helper still runs.
    child.unref();
    for (const pipe of [child.stdin, child.stdout]) (pipe as Partial<net.Socket>).unref?.();
    return { hello, exited, stop };
  } catch (error) {
    stop();
    throw error;
  }
}

/**
 * The Xum side of the credential broker (`broker/`): stores credentials in it, and routes requests
 * that carry a placeholder through it. Xum never reads a stored value back.
 */
export class CredentialBroker {
  private session: Promise<Session> | undefined;

  /** `owner` names the Xum home that refers to what this broker stores. */
  constructor(
    private readonly launch: () => Promise<BrokerProcess>,
    private readonly owner: () => string = () => ""
  ) {}

  /** Never throws: a broker that cannot start leaves credentials where they are. */
  async status(): Promise<BrokerStatus> {
    try {
      const { hello } = await this.connect();
      return hello.isolated
        ? { state: "protected" }
        : { state: "unprotected", reason: hello.reason ?? "the broker is not isolated" };
    } catch (error) {
      return { state: "unprotected", reason: getErrorMessage(error) };
    }
  }

  /** Stores a value and returns its placeholder, after the broker confirmed the stored copy. */
  async store(input: { value: string; label: string } & CredentialUse): Promise<string> {
    const { id } = z
      .object({ id: z.string().regex(CREDENTIAL_PLACEHOLDER) })
      .parse(await this.admin("POST", "/v1/credentials", { ...input, owner: this.owner() }));
    const { match } = z
      .object({ match: z.boolean() })
      .parse(await this.admin("POST", "/v1/credentials/verify", { id, value: input.value }));
    if (!match) {
      await this.remove(id);
      throw new Error("the stored credential does not match");
    }
    return id;
  }

  async remove(id: string): Promise<void> {
    await this.admin("DELETE", `/v1/credentials/${id}`);
  }

  /** Asks the user, outside Xum, whether the values of `ids` can leave the broker. */
  async allowReveal(ids: string[]): Promise<void> {
    await this.admin("POST", "/v1/credentials/allow-reveal", { ids }, REVEAL_TIMEOUT_MS);
  }

  /** The values of `ids`, for going back to files. Works once, soon after allowReveal. */
  async reveal(ids: string[]): Promise<Record<string, string>> {
    const answer = await this.admin("POST", "/v1/credentials/reveal", { ids });
    return z.object({ values: z.record(z.string(), z.string()) }).parse(answer).values;
  }

  /** Removes the credentials of this Xum home that are old and not in `keep`. */
  async prune(keep: string[]): Promise<void> {
    await this.admin("POST", "/v1/credentials/prune", { owner: this.owner(), keep });
  }

  /** Sends requests with a placeholder in a header through the broker, and the others as before. */
  readonly interceptor: Dispatcher.DispatcherComposeInterceptor =
    (dispatch) => (options, handler) => {
      const headers = headerPairs(options.headers);
      if (!headers.some(needsBroker)) {
        return dispatch(options, handler);
      }
      this.connect().then(
        ({ hello, agent }) => {
          const target = new URL(options.path, options.origin).href;
          agent.dispatch(
            {
              ...options,
              origin: "http://broker",
              path: "/v1/forward",
              headers: [
                ...headers.filter(([name]) => name.toLowerCase() !== "host"),
                [TOKEN_HEADER, hello.token],
                [TARGET_HEADER, target],
              ].flat(),
            },
            handler
          );
        },
        (error: unknown) =>
          handler.onResponseError?.(
            NEVER_STARTED,
            new Error(`Credential broker: ${getErrorMessage(error)}`)
          )
      );
      return true;
    };

  dispose(): void {
    const session = this.session;
    this.session = undefined;
    session?.then(
      ({ agent, stop }) => {
        stop();
        void agent.destroy();
      },
      () => undefined
    );
  }

  private connect(): Promise<Session> {
    if (this.session) return this.session;
    const session = (async (): Promise<Session> => {
      const { hello, exited, stop } = await this.launch();
      const agent = new SocketAgent({
        connect: connectTo(hello.socket),
        // A model can pause for a long time; the caller cancels through its signal.
        bodyTimeout: 0,
        headersTimeout: 0,
      });
      // The next request starts a new helper.
      void exited.then(() => {
        if (this.session === session) this.session = undefined;
      });
      return { hello, agent, stop };
    })();
    this.session = session;
    session.catch(() => {
      if (this.session === session) this.session = undefined;
    });
    return session;
  }

  private async admin(
    method: "POST" | "DELETE",
    path: string,
    body?: unknown,
    timeoutMs = ADMIN_TIMEOUT_MS
  ): Promise<unknown> {
    const { hello, agent } = await this.connect();
    const response = await request(`http://broker${path}`, {
      method,
      dispatcher: agent,
      headers: { [TOKEN_HEADER]: hello.token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.body.text();
    if (response.statusCode >= 300) {
      const parsed = z
        .object({ error: z.object({ message: z.string() }) })
        .safeParse(text === "" ? undefined : JSON.parse(text));
      throw new Error(
        parsed.success ? parsed.data.error.message : `broker status ${response.statusCode}`
      );
    }
    return text === "" ? undefined : JSON.parse(text);
  }
}

function needsBroker([name, value]: [string, string]): boolean {
  // HTTP Basic hides a placeholder in base64, so an OAuth request says itself that it has one.
  return CREDENTIAL_PLACEHOLDER.test(value) || name.toLowerCase() === EXCHANGE_HEADER;
}

function headerPairs(headers: Dispatcher.DispatchOptions["headers"]): Array<[string, string]> {
  if (headers == null) return [];
  if (Array.isArray(headers)) {
    const pairs: Array<[string, string]> = [];
    for (let i = 0; i + 1 < headers.length; i += 2) {
      pairs.push([String(headers[i]), String(headers[i + 1])]);
    }
    return pairs;
  }
  const entries =
    Symbol.iterator in headers
      ? [...(headers as Iterable<[string, string | string[] | undefined]>)]
      : Object.entries(headers);
  return entries.flatMap(([name, value]) =>
    value === undefined
      ? []
      : (Array.isArray(value) ? value : [value]).map((v): [string, string] => [name, String(v)])
  );
}
