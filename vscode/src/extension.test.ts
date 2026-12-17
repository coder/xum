import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORPCError, os } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";

// Drives the real chat view provider through activate() against real local oRPC servers to check
// when bridged calls reuse the validated API client (#5196).

type Listener<T> = (event: T) => void;

class Emitter<T> {
  private readonly listeners = new Set<Listener<T>>();

  readonly event = (listener: Listener<T>) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };

  fire(event: T): void {
    for (const listener of this.listeners) listener(event);
  }
}

interface Disposable {
  dispose(): void;
}

const settings = new Map<string, unknown>();
const executedCommands: unknown[][] = [];
const configurationChanges = new Emitter<{ affectsConfiguration(section: string): boolean }>();
let registeredProvider: unknown = null;

const fakeUri = (value: string) => ({ toString: () => value });

// The real "vscode" module exists only inside the extension host, so there is nothing to restore.
// eslint-disable-next-line local/require-module-mock-restore -- no real "vscode" exports exist under bun to restore (see above)
void mock.module("vscode", () => ({
  Uri: {
    joinPath: (base: { toString(): string }, ...parts: string[]) =>
      fakeUri([base.toString(), ...parts].join("/")),
    file: (path: string) => fakeUri(`file://${path}`),
    parse: (value: string) => fakeUri(value),
  },
  window: {
    createOutputChannel: () => ({
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    }),
    registerWebviewViewProvider: (_viewId: string, provider: unknown) => {
      registeredProvider = provider;
      return { dispose: () => undefined };
    },
  },
  workspace: {
    workspaceFolders: undefined,
    getConfiguration: (section: string) => ({
      get: (key: string) => settings.get(`${section}.${key}`),
    }),
    onDidChangeConfiguration: configurationChanges.event,
  },
  commands: {
    registerCommand: () => ({ dispose: () => undefined }),
    executeCommand: (...args: unknown[]) => {
      executedCommands.push(args);
      notify();
      return Promise.resolve(undefined);
    },
  },
}));

const WORKSPACE = {
  id: "ws-1",
  name: "main",
  projectName: "xum",
  projectPath: "/tmp/xum",
  runtimeConfig: { type: "local" },
  createdAt: "2026-10-01T00:00:00.000Z",
};

const GET_OUTPUT = ["workspace", "backgroundBashes", "getOutput"];
const SUBSCRIBE = ["workspace", "backgroundBashes", "subscribe"];

// Every server request and posted message wakes waiters, so tests wait on signals, not time.
const waiters = new Set<() => void>();
function notify(): void {
  for (const waiter of [...waiters]) waiter();
}
async function until(predicate: () => boolean, label: string): Promise<void> {
  if (predicate()) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      waiters.delete(check);
      reject(new Error(`timed out waiting for ${label}`));
    }, 5_000);
    const check = () => {
      if (!predicate()) return;
      clearTimeout(timeout);
      waiters.delete(check);
      resolve();
    };
    waiters.add(check);
  });
}

function startServer(initialToken: string, workspaces: unknown[] = [WORKSPACE]) {
  const hits = new Map<string, number>();
  const state: {
    token: string;
    hold: Promise<void> | null;
    heldCalls: number;
    metadata: unknown[];
    metadataOpen: number;
    activityLists: number;
    activityHold: Promise<void> | null;
  } = {
    token: initialToken,
    // Queued workspace.onMetadata updates, delivered after the snapshot (#5109).
    metadata: [],
    metadataOpen: 0,
    activityLists: 0,
    // activity.list waits on this while set, with a snapshot the test can recognize.
    activityHold: null,
    // getOutput waits on this while set, so a test can hold a call in flight.
    hold: null,
    heldCalls: 0,
  };
  const authed = os.$context<{ authorization: string | null }>().use(({ context, next }) => {
    if (context.authorization !== `Bearer ${state.token}`) {
      throw new ORPCError("UNAUTHORIZED");
    }
    return next();
  });
  const router = {
    general: { ping: authed.handler(() => "pong") },
    workspace: {
      list: authed.handler(() => workspaces),
      onMetadata: authed.handler(async function* ({ signal }) {
        // Open subscriptions; the client closing one aborts its request.
        state.metadataOpen += 1;
        notify();
        signal?.addEventListener("abort", () => {
          state.metadataOpen -= 1;
          notify();
        });
        yield { type: "snapshot", workspaces };
        // Stop once the client closes the subscription: a loop that outlives it re-arms until()'s
        // 5 s timer for the rest of the process, which stalled later test files (#7297).
        while (!signal?.aborted) {
          const update = state.metadata.shift();
          if (update) yield update;
          // The abort listener above notifies waiters, so the close also ends this wait and its timer.
          else await until(() => state.metadata.length > 0 || signal?.aborted === true, "a metadata update").catch(() => undefined);
        }
      }),
      onChat: authed.handler(async function* () {
        yield { type: "caught-up" };
        await new Promise(() => undefined);
      }),
      activity: {
        list: authed.handler(async () => {
          state.activityLists += 1;
          notify();
          const hold = state.activityHold;
          if (!hold) return {};
          await hold;
          return { [WORKSPACE.id]: { activeBashMonitorCount: 7 } };
        }),
        subscribe: authed.handler(async function* () {
          await new Promise(() => undefined);
          yield { type: "heartbeat" };
        }),
      },
      backgroundBashes: {
        getOutput: authed.handler(async () => {
          const hold = state.hold;
          if (hold) {
            state.heldCalls += 1;
            notify();
            await hold;
          }
          return {
            success: true,
            data: { status: "running", output: "line", nextOffset: 4, truncatedStart: false },
          };
        }),
        subscribe: authed.handler(async function* () {
          yield { processes: [], foregroundToolCallIds: [] };
          throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "stream lost" });
        }),
      },
    },
  };
  const handler = new RPCHandler(router);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      hits.set(path, (hits.get(path) ?? 0) + 1);
      notify();
      if (path === "/health") return Response.json({ status: "ok" });
      const { matched, response } = await handler.handle(request, {
        prefix: "/orpc",
        context: { authorization: request.headers.get("authorization") },
      });
      return matched ? response : new Response("not found", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    state,
    hits: (path: string) => hits.get(path) ?? 0,
    validations: () => hits.get("/orpc/general/ping") ?? 0,
    getOutputs: () => hits.get("/orpc/workspace/backgroundBashes/getOutput") ?? 0,
    stop: () => server.stop(true),
  };
}

type TestServer = ReturnType<typeof startServer>;

interface PostedMessage {
  type: string;
  requestId?: string;
  ok?: boolean;
  error?: string;
  kind?: string;
  streamId?: string;
}

const SECRET_KEY = "mux.serverAuthToken";
const servers: TestServer[] = [];
const subscriptions: Disposable[] = [];
let activate: (context: unknown) => Promise<void>;
let xumRoot: string;
const savedXumRoot = process.env.XUM_ROOT;

beforeAll(async () => {
  // Discovery must never read the host's server lockfile.
  xumRoot = await mkdtemp(join(tmpdir(), "xum-vscode-ext-"));
  process.env.XUM_ROOT = xumRoot;
  ({ activate } = (await import("./extension")) as unknown as {
    activate: (context: unknown) => Promise<void>;
  });
});

afterAll(async () => {
  if (savedXumRoot === undefined) delete process.env.XUM_ROOT;
  else process.env.XUM_ROOT = savedXumRoot;
  await rm(xumRoot, { recursive: true, force: true });
});

afterEach(() => {
  for (const subscription of subscriptions.splice(0)) subscription.dispose();
  for (const server of servers.splice(0)) void server.stop();
  settings.clear();
});

async function setup(workspaces?: unknown[]) {
  const server = startServer("token-a", workspaces);
  servers.push(server);
  settings.set("mux.connectionMode", "server-only");
  settings.set("mux.serverUrl", server.url);

  const secrets = new Map<string, string>([[SECRET_KEY, "token-a"]]);
  const secretChanges = new Emitter<{ key: string }>();
  const memento = () => {
    const values = new Map<string, unknown>();
    return {
      get: (key: string) => values.get(key),
      update: (key: string, value: unknown) => {
        values.set(key, value);
        return Promise.resolve();
      },
    };
  };
  const context = {
    subscriptions,
    extensionUri: fakeUri("file:///extension"),
    workspaceState: memento(),
    globalState: memento(),
    secrets: {
      get: (key: string) => Promise.resolve(secrets.get(key)),
      onDidChange: secretChanges.event,
    },
  };

  registeredProvider = null;
  await activate(context);
  const provider = registeredProvider as { resolveWebviewView(view: unknown): void } | null;
  if (!provider) throw new Error("activate did not register the chat view provider");

  const posted: PostedMessage[] = [];
  let receive: ((message: unknown) => void) | null = null;
  const view = {
    visible: true,
    webview: {
      options: {},
      html: "",
      cspSource: "vscode-resource:",
      asWebviewUri: (uri: unknown) => uri,
      onDidReceiveMessage: (handler: (message: unknown) => void) => {
        receive = handler;
        return { dispose: () => undefined };
      },
      postMessage: (message: PostedMessage) => {
        posted.push(message);
        notify();
        return Promise.resolve(true);
      },
    },
    onDidChangeVisibility: () => ({ dispose: () => undefined }),
    onDidDispose: () => ({ dispose: () => undefined }),
  };
  provider.resolveWebviewView(view);
  const send = (message: unknown) => {
    if (!receive) throw new Error("the provider did not subscribe to webview messages");
    receive(message);
  };

  const workspaceLists = () => posted.filter((message) => message.type === "workspaces").length;
  const refresh = async (type: "ready" | "refreshWorkspaces") => {
    const before = workspaceLists();
    send({ type });
    await until(() => workspaceLists() > before, `${type} to post the workspace list`);
  };
  await refresh("ready");

  let nextRequestId = 0;
  const startCall = (path: string[] = GET_OUTPUT) => {
    const requestId = `req-${++nextRequestId}`;
    send({
      type: "orpcCall",
      requestId,
      path,
      input: { workspaceId: WORKSPACE.id, processId: "bash-1", tailBytes: 1000 },
    });
    return requestId;
  };
  const response = async (requestId: string) => {
    const find = () =>
      posted.find((message) => message.type === "orpcResponse" && message.requestId === requestId);
    await until(() => find() !== undefined, `the response to ${requestId}`);
    return find()!;
  };
  const call = async (path?: string[]) => response(startCall(path));

  return {
    server,
    posted,
    refresh,
    startCall,
    response,
    call,
    cancel: (requestId: string) => send({ type: "orpcCancel", requestId }),
    send,
    setSecret: (token: string) => secrets.set(SECRET_KEY, token),
    fireSecretChange: () => secretChanges.fire({ key: SECRET_KEY }),
  };
}

describe("chat view bridged oRPC calls reuse the validated API client (#5196)", () => {
  test("a burst and a run of calls validate the connection once", async () => {
    const harness = await setup();
    const { server } = harness;
    const health = server.hits("/health");
    const validations = server.validations();

    const burst = await Promise.all(
      Array.from({ length: 5 }, () => harness.response(harness.startCall()))
    );
    for (let i = 0; i < 3; i++) burst.push(await harness.call());

    expect(burst.every((message) => message.ok === true)).toBe(true);
    expect(server.hits("/health") - health).toBe(1);
    expect(server.validations() - validations).toBe(1);
    expect(server.getOutputs()).toBe(8);
  });

  test("a rejected call drops the client and the next call re-validates once, never reusing a failed validation", async () => {
    const harness = await setup();
    const { server } = harness;
    expect((await harness.call()).ok).toBe(true);
    const validations = server.validations();

    // The server restarted with a new token; no secret change event fires.
    server.state.token = "token-b";
    const rejected = await harness.call();
    expect(rejected.ok).toBe(false);
    expect(server.validations()).toBe(validations);

    const refused = await harness.call();
    expect(refused.error).toContain("rejected the auth token");
    expect(server.validations()).toBe(validations + 1);

    harness.setSecret("token-b");
    expect((await harness.call()).ok).toBe(true);
    expect((await harness.call()).ok).toBe(true);
    expect(server.validations()).toBe(validations + 2);
  });

  test("a bridged stream that errors drops the client", async () => {
    const harness = await setup();
    const { server, posted } = harness;
    const stream = await harness.call(SUBSCRIBE);
    expect(stream.kind).toBe("stream");
    await until(
      () =>
        posted.some(
          (message) => message.type === "orpcStreamError" && message.streamId === stream.streamId
        ),
      "the stream error"
    );
    const validations = server.validations();

    expect((await harness.call()).ok).toBe(true);
    expect(server.validations()).toBe(validations + 1);
  });

  test("a cancelled call keeps the client", async () => {
    const harness = await setup();
    const { server } = harness;
    expect((await harness.call()).ok).toBe(true);
    const validations = server.validations();

    let release: () => void = () => undefined;
    server.state.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = harness.startCall();
    await until(() => server.state.heldCalls === 1, "the server to hold the call");
    server.state.hold = null;
    harness.cancel(held);

    expect((await harness.call()).ok).toBe(true);
    expect((await harness.call()).ok).toBe(true);
    expect(server.validations()).toBe(validations);
    release();
  });

  test("a workspace refresh makes the next call validate again", async () => {
    const harness = await setup();
    const { server } = harness;
    expect((await harness.call()).ok).toBe(true);

    await harness.refresh("refreshWorkspaces");
    const validations = server.validations();
    expect((await harness.call()).ok).toBe(true);
    expect((await harness.call()).ok).toBe(true);
    expect(server.validations()).toBe(validations + 1);
  });

  test("a changed server URL or auth token secret drops the client", async () => {
    const harness = await setup();
    const serverA = harness.server;
    expect((await harness.call()).ok).toBe(true);

    const serverB = startServer("token-a");
    servers.push(serverB);
    settings.set("mux.serverUrl", serverB.url);
    configurationChanges.fire({ affectsConfiguration: (section) => section === "mux.serverUrl" });
    const callsToA = serverA.getOutputs();
    expect((await harness.call()).ok).toBe(true);
    expect(serverB.validations()).toBe(1);
    expect(serverB.getOutputs()).toBe(1);
    expect(serverA.getOutputs()).toBe(callsToA);

    harness.fireSecretChange();
    expect((await harness.call()).ok).toBe(true);
    expect(serverB.validations()).toBe(2);
  });

  test("a late failure from a replaced client does not drop its replacement", async () => {
    const harness = await setup();
    const { server } = harness;
    expect((await harness.call()).ok).toBe(true);

    let fail: (error: Error) => void = () => undefined;
    server.state.hold = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    const held = harness.startCall();
    await until(() => server.state.heldCalls === 1, "the server to hold the call");
    server.state.hold = null;

    await harness.refresh("refreshWorkspaces");
    expect((await harness.call()).ok).toBe(true);
    const validations = server.validations();

    fail(new Error("process table unavailable"));
    expect((await harness.response(held)).ok).toBe(false);

    expect((await harness.call()).ok).toBe(true);
    expect(server.validations()).toBe(validations);
  });
});

describe("chat view live workspace list and dock activity (#5109)", () => {
  const child = (extra: Record<string, unknown> = {}) => ({
    ...WORKSPACE,
    id: "ws-child",
    name: "child",
    parentWorkspaceId: WORKSPACE.id,
    ...extra,
  });
  type Posted = PostedMessage & { workspaces?: { id: string }[]; activity?: object };
  const lists = (posted: Posted[]) => posted.filter((message) => message.type === "workspaces");

  test("a burst of metadata events re-posts the list only when the projection changes", async () => {
    // Users have ~4.5k workspaces; these are older, so they sort after the others.
    const synthetic = Array.from({ length: 4_500 }, (_, i) => ({
      ...WORKSPACE,
      id: `ws-s${i}`,
      name: `s${i}`,
      createdAt: "2026-09-01T00:00:00.000Z",
    }));
    const harness = await setup([WORKSPACE, ...synthetic]);
    const posted = harness.posted as Posted[];
    const before = lists(posted).length;
    const update = (metadata: unknown, workspaceId = "ws-child") =>
      harness.server.state.metadata.push({ workspaceId, metadata });

    // 21 events; only the creation, the rename, the archive and the last creation change what
    // the webview is sent.
    for (let i = 0; i < 5; i++) update({ ...synthetic[i], namedWorkspacePath: `/p${i}` }, `ws-s${i}`);
    update(child()); // created
    for (let i = 0; i < 5; i++) update(child({ namedWorkspacePath: `/tmp/c${i}` }));
    update(child({ title: "Explorer" })); // renamed
    for (let i = 0; i < 5; i++) update(child({ title: "Explorer", namedWorkspacePath: `/x${i}` }));
    update(child({ archivedAt: "2026-10-04T00:00:00.000Z" })); // archived: drops out
    update(null, "ws-gone"); // removal of an unknown workspace changes nothing
    update(null);
    // A last creation marks the end of the burst: every event before it has been handled.
    update(child({ id: "ws-last", name: "last" }), "ws-last");
    notify();
    await until(() => lists(posted).length - before >= 4, "the end of the burst");

    const ids = lists(posted)
      .slice(before)
      .map((message) => {
        const listed = message.workspaces?.map((w) => w.id) ?? [];
        expect(listed.filter((id) => id.startsWith("ws-s"))).toHaveLength(synthetic.length);
        return listed.filter((id) => !id.startsWith("ws-s"));
      });
    // Sorted by recency, then name.
    expect(ids).toEqual([
      ["ws-child", "ws-1"],
      ["ws-child", "ws-1"],
      ["ws-1"],
      ["ws-last", "ws-1"],
    ]);
  });

  test("a changed server URL or auth token closes the subscription until the next refresh", async () => {
    for (const change of ["url", "secret"] as const) {
      const harness = await setup();
      const { state } = harness.server;
      await until(() => state.metadataOpen === 1, "the metadata subscription");
      if (change === "url") {
        configurationChanges.fire({ affectsConfiguration: (section) => section === "mux.serverUrl" });
      } else {
        harness.fireSecretChange();
      }
      await until(() => state.metadataOpen === 0, `the ${change} change to close it`);
      await harness.refresh("refreshWorkspaces");
      await until(() => state.metadataOpen === 1, "a new subscription after the refresh");
    }
  });

  test("an update the webview never sees still refreshes the host's copy", async () => {
    const titled = { ...WORKSPACE, title: "Main", runtimeConfig: { type: "worktree", srcBaseDir: "/src" } };
    const harness = await setup([titled]);
    const posted = harness.posted as Posted[];
    const before = lists(posted).length;
    // With a display title set, a rename changes only `name`, which the webview is never sent.
    harness.server.state.metadata.push({ workspaceId: WORKSPACE.id, metadata: { ...titled, name: "renamed" } });
    // A creation marks the end; its re-sort must keep the renamed copy.
    harness.server.state.metadata.push({ workspaceId: "ws-child", metadata: child() });
    notify();
    await until(() => lists(posted).length > before, "the creation post");
    executedCommands.length = 0;
    harness.send({ type: "openWorkspace", workspaceId: WORKSPACE.id });
    await until(() => executedCommands.length > 0, "the workspace to open");
    expect(String(executedCommands[0][1])).toBe("file:///src/xum/renamed");
  });

  test("the activity pump follows the selection and its descendants, and restarts when they change", async () => {
    const harness = await setup();
    const { state } = harness.server;
    state.metadata.push({ workspaceId: "ws-child", metadata: child() });
    notify();
    await until(() => lists(harness.posted as Posted[]).length >= 2, "the child to be listed");

    harness.send({ type: "selectWorkspace", workspaceId: WORKSPACE.id });
    await until(() => state.activityLists === 1, "the activity read for the selection");
    const activity = () =>
      (harness.posted as Posted[]).filter((message) => message.type === "workspaceActivity");
    await until(() => activity().length === 1, "the first activity post");
    expect(Object.keys(activity()[0].activity ?? {})).toEqual(["ws-1", "ws-child"]);

    // Neither an unrelated update nor a rename (a re-post) restarts the running pump.
    state.metadata.push({ workspaceId: "ws-child", metadata: child({ namedWorkspacePath: "/x" }) });
    state.metadata.push({ workspaceId: "ws-child", metadata: child({ title: "Renamed" }) });
    // Removing the descendant restarts it for the smaller set.
    state.metadata.push({ workspaceId: "ws-child", metadata: null });
    notify();
    await until(() => state.activityLists === 2, "the activity pump to restart");
    await until(() => activity().length === 2, "the restarted pump's post");
    expect(Object.keys(activity()[1].activity ?? {})).toEqual(["ws-1"]);

    harness.send({ type: "selectWorkspace", workspaceId: null });
    harness.send({ type: "selectWorkspace", workspaceId: WORKSPACE.id });
    await until(() => state.activityLists === 3, "a new pump for the new selection");
  });

  test("a workspace the selection created joins the dock: its creator is sent and its activity pumped", async () => {
    const harness = await setup();
    const posted = harness.posted as Posted[];
    const activityKeys = () =>
      posted
        .filter((message) => message.type === "workspaceActivity")
        .map((message) => Object.keys(message.activity ?? {}));
    harness.send({ type: "selectWorkspace", workspaceId: WORKSPACE.id });
    await until(() => activityKeys().length === 1, "the first activity post");

    // A task(kind: "workspace") target names its creator and has no parent.
    const target = { ...WORKSPACE, id: "ws-target", name: "target", creatorWorkspaceId: WORKSPACE.id };
    harness.server.state.metadata.push({ workspaceId: target.id, metadata: target });
    notify();
    await until(() => activityKeys().length === 2, "the pump to restart for the created workspace");
    expect(activityKeys()[1]).toEqual(["ws-1", "ws-target"]);

    const listed = lists(posted)
      .at(-1)
      ?.workspaces?.find((workspace) => workspace.id === target.id) as
      | { task?: { creatorWorkspaceId?: string } }
      | undefined;
    expect(listed?.task?.creatorWorkspaceId).toBe(WORKSPACE.id);
  });

  test("a replaced activity pump's late snapshot posts nothing", async () => {
    const harness = await setup();
    const { state } = harness.server;
    state.metadata.push({ workspaceId: "ws-child", metadata: child() });
    notify();
    await until(() => lists(harness.posted as Posted[]).length >= 2, "the child to be listed");
    let release = () => undefined as void;
    state.activityHold = new Promise<void>((resolve) => (release = resolve));
    harness.send({ type: "selectWorkspace", workspaceId: WORKSPACE.id });
    await until(() => state.activityLists === 1, "the first pump's read to be held");
    state.activityHold = null;

    // Removing the descendant replaces the pump while the first read is still in flight.
    state.metadata.push({ workspaceId: "ws-child", metadata: null });
    notify();
    const activity = () =>
      (harness.posted as Posted[]).filter((message) => message.type === "workspaceActivity");
    await until(() => activity().length === 1, "the replacement's post");
    release();
    await harness.call(); // a round trip after the held read has answered
    expect(activity().map((message) => message.activity)).toEqual([
      {
        "ws-1": {
          activeBashMonitorCount: 0,
          activeBashExitWakeCount: 0,
          streaming: false,
          activeWorkflowRunIds: [],
        },
      },
    ]);
  });
});
