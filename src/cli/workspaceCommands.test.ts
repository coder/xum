import { expect, test } from "bun:test";
import { symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { os, type Router } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { z } from "zod";
import { ServerLockfile } from "@/node/services/serverLockfile";
import { DisposableTempDir } from "@/node/services/tempDir";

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
  const proc = cli(root.path, ["run", "wait"]);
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
