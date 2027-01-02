import { expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ORPCError, os, type Router } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { z } from "zod";
import { WORKSPACE_BINDINGS_DIR, WORKSPACE_OWNER_LOCK } from "@/common/workspaceBinding";
import { ServerLockfile } from "@/node/services/serverLockfile";
import { DisposableTempDir } from "@/node/services/tempDir";
import { connectWorkspaceCli } from "./workspaceClient";
import { connected, main } from "./workspaceCommands";

function cli(root: string, args: string[], env?: Record<string, string>) {
  return Bun.spawn([process.execPath, join(__dirname, "index.ts"), ...args], {
    env: { HOME: root, XUM_ROOT: root, NO_COLOR: "1", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function read(proc: ReturnType<typeof cli>) {
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

function serve(workspaceCli: Router<object>) {
  const rpc = new RPCHandler({ workspaceCli });
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/version")
        return Response.json({ workspaceCliInstanceId: "fixture" });
      const result = await rpc.handle(request, { prefix: "/orpc" });
      return result.response ?? new Response(null, { status: 404 });
    },
  });
}

const workspace = { workspaceId: "W", name: "work", status: "running", projectPath: "/project" };

test("ps selects active work and ls includes idle work from the selected root", async () => {
  using root = new DisposableTempDir();
  const idle = { ...workspace, workspaceId: "idle", status: "idle" };
  using server = serve({
    list: os
      .input(z.object({ activeOnly: z.boolean().optional() }))
      .handler(({ input }) => (input.activeOnly ? [workspace] : [workspace, idle])),
  });
  await new ServerLockfile(root.path).acquire(server.url.origin, "");
  const active = await read(cli(root.path, ["ps", "--json"]));
  expect(active).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(active.stdout)).toEqual([workspace]);
  const all = await read(cli(root.path, ["ls", "--json"]));
  expect(JSON.parse(all.stdout)).toEqual([workspace, idle]);
});

test("archive commands and list filters use the selected root and never imply removal", async () => {
  using root = new DisposableTempDir();
  const target = z.strictObject({ workspaceId: z.string() });
  const archived = { ...workspace, workspaceId: "A", status: "archived" };
  const effects: string[] = [];
  using server = serve({
    archive: os.input(target).handler(({ input }) => {
      effects.push(`archive ${input.workspaceId}`);
      return { ok: true };
    }),
    unarchive: os.input(target).handler(({ input }) => {
      effects.push(`unarchive ${input.workspaceId}`);
      return { ok: true };
    }),
    list: os.input(z.object({ scope: z.enum(["archived", "all"]) })).handler(({ input }) => {
      effects.push(`list ${input.scope}`);
      return input.scope === "archived" ? [archived] : [workspace, archived];
    }),
  });
  await new ServerLockfile(root.path).acquire(server.url.origin, "");
  for (const args of [
    ["archive"],
    ["unarchive"],
    ["archive", "A", "--yes"],
    ["ls", "--all", "--archived"],
    ["ps", "--archived"],
  ]) {
    expect((await read(cli(root.path, args))).code).toBe(1);
  }
  expect(effects).toEqual([]);
  expect(await read(cli(root.path, ["archive", "A"]))).toMatchObject({ code: 0, stdout: "A\n" });
  expect((await read(cli(root.path, ["ls", "--archived", "-q"]))).stdout).toBe("A\n");
  const all = await read(cli(root.path, ["ls", "--all", "--json"]));
  expect(JSON.parse(all.stdout)).toEqual([workspace, archived]);
  const restored = await read(cli(root.path, ["unarchive", "A", "--json"]));
  expect(JSON.parse(restored.stdout)).toEqual({ ok: true });
  expect(effects).toEqual(["archive A", "list archived", "list all", "unarchive A"]);
});

const submission = z.looseObject({ requestId: z.uuid(), message: z.string() });
const lookup = z.object({ requestId: z.uuid() });

test("run uses the selected parent without imposing standalone defaults and detach does not follow", async () => {
  using root = new DisposableTempDir();
  const runs: Array<z.infer<typeof submission>> = [];
  using server = serve({
    run: os.input(submission).handler(({ input }) => {
      runs.push(input);
      return { requestId: input.requestId, workspaceId: "child", state: "queued" };
    }),
  });
  await new ServerLockfile(root.path).acquire(server.url.origin, "");
  const inherited = { XUM_WORKSPACE_ID: "default" };
  const result = await read(
    cli(
      root.path,
      [
        "run",
        "--detach",
        "--agent",
        "reader",
        "--model",
        "test:model",
        "--thinking",
        "high",
        "--title",
        "test",
        "--isolation",
        "none",
        "--parent-id",
        "selected",
        "do",
        "it",
      ],
      inherited
    )
  );
  expect(result).toMatchObject({ code: 0, stdout: "child\n" });
  expect(result.stderr).toContain(runs[0].requestId);
  expect(runs[0]).toMatchObject({
    parentId: "selected",
    agentId: "reader",
    model: "test:model",
    thinking: "high",
    title: "test",
    isolation: "none",
    message: "do it",
    detach: true,
  });
  expect(runs[0]).not.toHaveProperty("dir");
  await read(cli(root.path, ["run", "--detach", "-d", "src", "test"], inherited));
  expect(runs[1]).toMatchObject({ parentId: "default", dir: resolve("src") });
  await read(cli(root.path, ["run", "--detach", "test"]));
  expect(runs[2]).toMatchObject({ agentId: "exec", dir: process.cwd() });
  expect(runs[2].model).toBeUndefined();
  expect(runs[2].thinking).toBeUndefined();
  expect(runs[2].runtime).toBeUndefined();
  expect(new Set(runs.map((run) => run.requestId)).size).toBe(3);
});

test("a disconnected wait reopens only its request, and logs retrieves it without a new send", async () => {
  using root = new DisposableTempDir();
  const answer = Promise.withResolvers<string>();
  const sends: string[] = [];
  const follows: string[] = [];
  using server = serve({
    send: os.input(submission.extend({ workspaceId: z.string() })).handler(({ input }) => {
      sends.push(input.requestId);
      return { requestId: input.requestId, workspaceId: input.workspaceId, state: "queued" };
    }),
    follow: os.input(lookup).handler(async function* ({ input }) {
      follows.push(input.requestId);
      yield { ...input, workspaceId: "W", state: "running" };
      if (follows.length === 1) {
        answer.resolve("request B");
        return;
      }
      yield { ...input, workspaceId: "W", state: "completed", answer: await answer.promise };
    }),
    status: os.input(lookup).handler(({ input }) => ({
      ...input,
      workspaceId: "W",
      state: "completed",
      answer: "request B",
    })),
  });
  await new ServerLockfile(root.path).acquire(server.url.origin, "");
  const result = await read(cli(root.path, ["send", "W", "--wait", "Retest", "--json"]));
  expect(result.code).toBe(0);
  expect(sends).toHaveLength(1);
  expect(follows).toEqual([sends[0], sends[0]]);
  expect(result.stderr).toContain(sends[0]);
  expect(JSON.parse(result.stdout)).toEqual({
    requestId: sends[0],
    workspaceId: "W",
    state: "completed",
    answer: "request B",
  });
  const replay = await read(cli(root.path, ["logs", "--request", sends[0], "-q"]));
  expect(replay).toEqual({ code: 0, stdout: "request B\n", stderr: "" });
  const queued = await read(cli(root.path, ["send", "W", "other"]));
  expect(queued.code).toBe(0);
  expect(sends).toHaveLength(2);
  expect(follows).toHaveLength(2);
});

test("Ctrl-C detaches a connected run without stopping the workspace", async () => {
  using root = new DisposableTempDir();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let stops = 0;
  using server = serve({
    run: os
      .input(submission)
      .handler(({ input }) => ({ requestId: input.requestId, workspaceId: "W", state: "running" })),
    follow: os.input(lookup).handler(async function* ({ input }) {
      yield { ...input, workspaceId: "W", state: "running" };
      started.resolve();
      await finish.promise;
    }),
    stop: os.handler(() => {
      stops++;
      return { ok: true };
    }),
  });
  await new ServerLockfile(root.path).acquire(server.url.origin, "");
  const proc = cli(root.path, ["run", "--wait", "check"]);
  try {
    await Promise.race([started.promise, proc.exited]);
    proc.kill("SIGINT");
    const result = await read(proc);
    expect(result).toMatchObject({ code: 130, stdout: "" });
    expect(stops).toBe(0);
  } finally {
    finish.resolve();
    if (proc.exitCode == null) proc.kill();
  }
});

test("an ambiguous submission is not repeated even if the endpoint drops the response", async () => {
  using root = new DisposableTempDir();
  let submissions = 0;
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/version")
        return Response.json({ workspaceCliInstanceId: "fixture" });
      submissions++;
      return new Response("lost response", { status: 502 });
    },
  });
  await new ServerLockfile(root.path).acquire(server.url.origin, "");
  const result = await read(cli(root.path, ["send", "W", "message", "--wait"]));
  expect(result.code).toBe(1);
  expect(result.stderr).toMatch(/[0-9a-f-]{36}/);
  expect(submissions).toBe(1);
});

test("stop and confirmed removal are distinct and headless-only options fail before mutation", async () => {
  using root = new DisposableTempDir();
  const effects: string[] = [];
  const target = z.object({ workspaceId: z.string() });
  using server = serve({
    stop: os.input(target).handler(({ input }) => {
      effects.push(`stop ${input.workspaceId}`);
      return { ok: true };
    }),
    remove: os.input(target.extend({ confirmed: z.literal(true) })).handler(({ input }) => {
      effects.push(`remove ${input.workspaceId}`);
      return { ok: true };
    }),
    run: os.input(submission).handler(() => {
      effects.push("run");
      return {};
    }),
  });
  await new ServerLockfile(root.path).acquire(server.url.origin, "");
  for (const args of [
    ["rm", "W"],
    ["run", "--budget", "1", "check"],
    ["run", "--no-mcp-config", "check"],
    ["run", "--standalone", "--detach", "check"],
    ["run", "--standalone", "--parent-id", "W", "check"],
  ]) {
    expect((await read(cli(root.path, args))).code).toBe(1);
  }
  expect(effects).toEqual([]);
  expect((await read(cli(root.path, ["stop", "W"]))).code).toBe(0);
  expect((await read(cli(root.path, ["rm", "W", "--yes"]))).code).toBe(0);
  expect(effects).toEqual(["stop W", "remove W"]);
});

test("a same-root shell cannot fall back to a human even through a symlink, a distinct root is independent", async () => {
  using root = new DisposableTempDir();
  using other = new DisposableTempDir();
  const alias = join(other.path, "alias");
  await symlink(root.path, alias, "junction");
  using server = serve({ list: os.handler(() => [workspace]) });
  await new ServerLockfile(root.path).acquire(server.url.origin, "");
  await new ServerLockfile(other.path).acquire(server.url.origin, "");
  const shell = { XUM_WORKSPACE_ID: "W", XUM_WORKSPACE_ROOT: alias, XUM_SERVER_URL: "invalid" };
  expect((await read(cli(root.path, ["ls"], shell))).code).toBe(1);
  expect((await read(cli(other.path, ["ls", "-q"], shell))).stdout).toBe("W\n");
  const moved = { ...shell, XUM_WORKSPACE_ROOT: join(root.path, "moved") };
  expect((await read(cli(other.path, ["ls", "-q"], moved))).stdout).toBe("W\n");
  expect((await read(cli(other.path, ["ls"], { ...shell, XUM_WORKSPACE_SANDBOX: "1" }))).code).toBe(
    1
  );
});

test("stale locks, missing parents and unsupported endpoints do not fall back to standalone", async () => {
  using root = new DisposableTempDir();
  using old = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ mode: "server" }),
  });
  const args = ["run", "--output-schema", "invalid"];
  const inherited = await read(cli(root.path, args, { XUM_WORKSPACE_ID: "P" }));
  expect(inherited.stderr).not.toContain("--output-schema");
  await writeFile(join(root.path, "server.lock"), "invalid");
  const stale = await read(cli(root.path, args));
  expect(stale.stderr).not.toContain("--output-schema");
  const unsupported = await read(cli(root.path, args, { XUM_SERVER_URL: old.url.origin }));
  expect(unsupported.stderr).not.toContain("--output-schema");
  const standalone = await read(
    cli(root.path, [...args, "--standalone"], {
      XUM_WORKSPACE_ID: "P",
      XUM_WORKSPACE_ROOT: root.path,
    })
  );
  expect(standalone.stderr).toContain("--output-schema");
  expect([inherited.code, stale.code, unsupported.code, standalone.code]).toEqual([1, 1, 1, 1]);
});

test("logs -f reconnects by cursor without repeating a line and stops after bounded attempts", async () => {
  using root = new DisposableTempDir();
  const cursors: Array<number | undefined> = [];
  const query = z.object({
    workspaceId: z.literal("W"),
    follow: z.literal(true),
    after: z.number().optional(),
  });
  const lines = Promise.resolve([
    { sequence: 1, role: "user", text: "one" },
    { sequence: 2, role: "assistant", text: "two" },
  ]);
  using server = serve({
    logs: os.input(query).handler(async function* ({ input }) {
      cursors.push(input.after);
      yield* (await lines).slice(0, cursors.length);
    }),
  });
  await new ServerLockfile(root.path).acquire(server.url.origin, "");
  const result = await read(cli(root.path, ["logs", "-f", "W", "--json"]));
  expect(result.code).toBe(1);
  expect(cursors).toEqual([undefined, 1, 2]);
  expect(
    result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown)
  ).toEqual(await lines);
});

// Exercise the command in this process against the same HTTP fixtures as the binary.
async function invoke(env: NodeJS.ProcessEnv, ...args: string[]) {
  const { argv, env: previous } = process;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = spyOn(console, "log").mockImplementation((line: string) => {
    stdout.push(line);
  });
  const err = spyOn(console, "error").mockImplementation((line: string) => {
    stderr.push(line);
  });
  try {
    process.argv = [process.execPath, "xum", ...args];
    process.env = env;
    return { code: await main(), stdout, stderr };
  } finally {
    process.argv = argv;
    process.env = previous;
    out.mockRestore();
    err.mockRestore();
  }
}

test("only a waiting caller lends its trace across reconnects, never a passive viewer", async () => {
  using root = new DisposableTempDir();
  const sends: Array<z.infer<typeof submission>> = [];
  const follow = lookup.extend({ traceId: z.string().optional() });
  const reads: Array<z.infer<typeof follow>> = [];
  const answer = Promise.resolve("done");
  using server = serve({
    send: os.input(submission).handler(({ input }) => {
      sends.push(input);
      return { requestId: input.requestId, workspaceId: "W", state: "queued" };
    }),
    runRequest: os.handler(() => ({ requestId: sends[0].requestId })),
    follow: os.input(follow).handler(async function* ({ input }) {
      reads.push(input);
      yield { requestId: input.requestId, workspaceId: "W", state: "running" };
      if (reads.length > 1)
        yield {
          requestId: input.requestId,
          workspaceId: "W",
          state: "completed",
          answer: await answer,
        };
    }),
  });
  const file = join(root.path, "binding");
  await writeFile(
    file,
    JSON.stringify({
      root: root.path,
      workspaceId: "P",
      generation: "1",
      baseUrl: server.url.origin,
      token: "fixture",
      instanceId: "fixture",
      installationId: "fixture",
    }),
    { mode: 0o600 }
  );
  const env = {
    XUM_WORKSPACE_ROOT: root.path,
    XUM_WORKSPACE_ID: "P",
    XUM_SERVER_AUTH_TOKEN_FILE: file,
    XUM_TOOL_CALL_ID: "trace",
  };
  await assert.rejects(connectWorkspaceCli({ ...env, XUM_WORKSPACE_ID: "other" }));
  const result = await invoke(env, "send", "W", "two", "words", "--wait");
  expect(result.code).toBe(0);
  expect(result.stdout).toEqual(["done"]);
  expect(sends).toHaveLength(1);
  const { requestId } = sends[0];
  expect(result.stderr.join(" ")).toContain(requestId);
  expect(sends[0]).toMatchObject({ workspaceId: "W", message: "two words", traceId: "trace" });
  expect(reads).toEqual([
    { requestId, traceId: "trace" },
    { requestId, traceId: "trace" },
  ]);
  const replay = await invoke(env, "logs", "-f", "--request", requestId, "--json");
  expect(JSON.parse(replay.stdout[0])).toMatchObject({ requestId, answer: "done" });
  expect(reads[2]).toEqual({ requestId });
  const waited = await invoke(env, "wait", "W", "-q");
  expect(waited).toMatchObject({ code: 0, stdout: ["done"] });
  expect(reads[3]).toEqual({ requestId, traceId: "trace" });
  const detached = await invoke(env, "send", "W", "other", "-q");
  expect(detached.stdout).toEqual(["W"]);
  expect(sends[1].traceId).toBeUndefined();
  expect(reads).toHaveLength(4);
  await assert.rejects(invoke(env, "wait"));
  await assert.rejects(invoke(env, "wait", "W", "--request", requestId));
});

test("receipt failures return 1 with structured output and unrelated results are rejected", async () => {
  const requestId = crypto.randomUUID();
  const failure = { requestId, workspaceId: "W", state: "failed", error: "quota" };
  using server = serve({ status: os.handler(() => failure), send: os.handler(() => failure) });
  const env = { XUM_SERVER_URL: server.url.origin };
  const result = await invoke(env, "logs", "--request", requestId, "--json", "-q");
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout[0])).toEqual(failure);
  expect(result.stderr).toEqual(["failed: quota"]);
  await assert.rejects(invoke(env, "logs", "--request", crypto.randomUUID()));
  await assert.rejects(invoke(env, "send", "W", "message"));
});

const logLines = Promise.resolve([
  { sequence: 0, role: "user", text: "hello" },
  { sequence: 1, role: "assistant", fromWorkspaceId: "P", text: "answer" },
]);

test("logs retry a transient outage but stop on a permanent rejection and keep the cursor", async () => {
  const cursors: Array<number | undefined> = [];
  using server = serve({
    logs: os.input(z.object({ after: z.number().optional() })).handler(async function* ({ input }) {
      cursors.push(input.after);
      yield* (await logLines).slice(0, cursors.length);
      if (cursors.length === 1) throw new ORPCError("SERVICE_UNAVAILABLE");
      throw new ORPCError("FORBIDDEN");
    }),
  });
  const env = { XUM_SERVER_URL: server.url.origin };
  await assert.rejects(invoke(env, "logs", "W", "-f"), { code: "FORBIDDEN" });
  expect(cursors).toEqual([undefined, 0]);
});

test("workspace output distinguishes active rows, senders, and confirmed actions", async () => {
  using root = new DisposableTempDir();
  const env = { XUM_ROOT: root.path };
  const effects: string[] = [];
  const target = z.object({ workspaceId: z.string() });
  using server = serve({
    list: os
      .input(z.object({ activeOnly: z.boolean() }))
      .handler(({ input }) =>
        input.activeOnly
          ? [workspace]
          : [workspace, { ...workspace, workspaceId: "I", title: "Idle", status: "idle" }]
      ),
    logs: os.input(target).handler(async function* () {
      yield* await logLines;
    }),
    stop: os.input(target).handler(({ input }) => {
      effects.push(`stop ${input.workspaceId}`);
      return { ok: true };
    }),
    remove: os.input(target.extend({ confirmed: z.literal(true) })).handler(({ input }) => {
      effects.push(`remove ${input.workspaceId}`);
      return { ok: true };
    }),
  });
  await new ServerLockfile(root.path).acquire(server.url.origin, "");
  for (const args of [["rm", "W"], ["logs"], ["logs", "W", "--request", crypto.randomUUID()]]) {
    await assert.rejects(invoke(env, ...args));
  }
  expect((await invoke(env, "ps", "-q")).stdout).toEqual(["W"]);
  expect((await invoke(env, "ls")).stdout).toEqual([
    "W\trunning\twork\t/project",
    "I\tidle\tIdle\t/project",
  ]);
  expect((await invoke(env, "logs", "W")).stdout).toEqual(["user: hello", "P: answer"]);
  expect((await invoke(env, "logs", "W", "-q")).stdout).toEqual(["hello", "answer"]);
  expect(
    (await invoke(env, "logs", "W", "--json")).stdout.map((line) => JSON.parse(line) as unknown)
  ).toEqual(await logLines);
  expect((await invoke(env, "stop", "W")).stdout).toEqual(["W"]);
  expect((await invoke(env, "rm", "W", "--yes", "--json")).stdout).toEqual(['{"ok":true}']);
  expect(effects).toEqual(["stop W", "remove W"]);
});

test("an interrupt aborts only the connected observer and leaves no handler behind", async () => {
  const before = process.listeners("SIGINT");
  const code = await connected((signal) => {
    // Do not signal unrelated listeners in the test runner.
    const interrupt = process.listeners("SIGINT").find((listener) => !before.includes(listener));
    interrupt?.("SIGINT");
    signal.throwIfAborted();
    return Promise.resolve(0);
  });
  expect(code).toBe(130);
  expect(process.listeners("SIGINT")).toEqual(before);
});

test("discovery allows only an unclaimed root to run privately", async () => {
  using root = new DisposableTempDir();
  const env = { XUM_ROOT: root.path };
  expect(await connectWorkspaceCli(env)).toBeNull();
  await assert.rejects(invoke(env, "ls"));
  await assert.rejects(connectWorkspaceCli({ ...env, XUM_WORKSPACE_ID: "P" }));
  await assert.rejects(connectWorkspaceCli({ ...env, XUM_TOOL_CALL_ID: "trace" }));
  await assert.rejects(connectWorkspaceCli({ ...env, XUM_WORKSPACE_SANDBOX: "1" }));
  const bindings = join(root.path, WORKSPACE_BINDINGS_DIR);
  await mkdir(bindings);
  await writeFile(join(bindings, WORKSPACE_OWNER_LOCK), "claimed");
  await assert.rejects(connectWorkspaceCli(env));
  using stale = new DisposableTempDir();
  await writeFile(new ServerLockfile(stale.path).getLockPath(), "invalid");
  await assert.rejects(connectWorkspaceCli({ XUM_ROOT: stale.path }));
});

test("a root change drops inherited discovery; a symlink to the same root cannot bypass it", async () => {
  using root = new DisposableTempDir();
  using other = new DisposableTempDir();
  const alias = join(other.path, "alias");
  await symlink(root.path, alias, "junction");
  const env = {
    XUM_ROOT: root.path,
    XUM_WORKSPACE_ROOT: alias,
    XUM_WORKSPACE_ID: "P",
    XUM_SERVER_URL: "invalid",
  };
  await assert.rejects(connectWorkspaceCli(env));
  const malformed = join(root.path, "malformed");
  await writeFile(malformed, "invalid", { mode: 0o600 });
  await assert.rejects(connectWorkspaceCli({ ...env, XUM_SERVER_AUTH_TOKEN_FILE: malformed }));
  expect(await connectWorkspaceCli({ ...env, XUM_ROOT: other.path })).toBeNull();
  expect(
    await connectWorkspaceCli({ ...env, XUM_WORKSPACE_ROOT: join(other.path, "moved") })
  ).toBeNull();
});

test("invalid server addresses and endpoints without a workspace instance fail closed", async () => {
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ mode: "server" }),
  });
  for (const url of ["invalid", "file:///tmp", `${server.url.origin}/?query`, server.url.origin]) {
    await assert.rejects(connectWorkspaceCli({ XUM_SERVER_URL: url }));
  }
});
