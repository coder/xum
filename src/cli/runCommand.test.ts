import { createORPCClient } from "@orpc/client";
import { expect, spyOn, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { CliRunCallSchema, type CliRunCall } from "@/common/orpc/schemas/workspaceCli";
import { gatherMessageFromStdin, main } from "./runCommand";
import * as workspaceClient from "./workspaceClient";

function run(...args: string[]) {
  return main(["bun", "xum", ...args]);
}

function serve(parentId?: string, traceId?: string) {
  const runs: CliRunCall[] = [];
  const client = createORPCClient<workspaceClient.WorkspaceConnection["client"]>({
    call(path, input) {
      expect(path).toEqual(["run"]);
      const request = CliRunCallSchema.parse(input);
      runs.push(request);
      return Promise.resolve({
        requestId: request.requestId,
        workspaceId: "child",
        state: "completed",
        answer: "done",
      });
    },
  });
  const connect = spyOn(workspaceClient, "connectWorkspaceCli").mockResolvedValue({
    client,
    parentId,
    traceId,
  });
  const stdout = spyOn(console, "log").mockImplementation(() => undefined);
  const stderr = spyOn(console, "error").mockImplementation(() => undefined);
  return {
    runs,
    stdout,
    [Symbol.dispose]() {
      connect.mockRestore();
      stdout.mockRestore();
      stderr.mockRestore();
    },
  };
}

test("stdin decodes split UTF-8 bytes once and preserves text and whitespace", async () => {
  const bytes = Buffer.from("é");
  const stdin = Readable.from([
    "  r",
    bytes.subarray(0, 1),
    new Uint8Array(bytes.subarray(1)),
    "sumé\n",
  ]);
  expect(await gatherMessageFromStdin(stdin)).toBe("  résumé\n");
});

test("an interactive terminal is not consumed as a piped message", async () => {
  const stdin = Object.assign(Readable.from(["keyboard"]), { isTTY: true });
  expect(await gatherMessageFromStdin(stdin)).toBe("");
  expect(stdin.read()).toBe("keyboard");
});

test("invalid MCP entries fail parsing and valid repeated entries require a private run", async () => {
  using server = serve();
  for (const value of ["missing-separator", " =command", "server= "]) {
    await rejects(run("--mcp", value, "check"), /Invalid --mcp/);
  }
  await rejects(run("--mcp", "a=cmd --flag=x", "--mcp", "b=cmd", "check"), /--standalone/);
  expect(server.runs).toHaveLength(0);
});

test("standalone rejects options that need workspace creation", async () => {
  for (const args of [
    ["--parent-id", "p"],
    ["--detach"],
    ["--agent", "exec"],
    ["--isolation", "none"],
    ["--title", "task"],
  ]) {
    await rejects(run("--standalone", ...args, "check"), /running server/);
  }
});

test("connected runs inherit the parent and leave workspace defaults unset", async () => {
  using server = serve("parent");
  expect(await run("  do", "this  ")).toBe(0);
  const [request] = server.runs;
  expect(request).toMatchObject({ parentId: "parent", agentId: "exec", message: "do this" });
  expect(request.dir).toBeUndefined();
  expect(request.runtime).toBeUndefined();
  expect(request.model).toBeUndefined();
  expect(request.thinking).toBeUndefined();
  expect(request.speed).toBeUndefined();
});

test("a run prints the workspace ID unless the caller waits for the answer", async () => {
  using server = serve();
  expect(await run("check")).toBe(0);
  expect(await run("--detach", "check")).toBe(0);
  expect(await run("--wait", "check")).toBe(0);
  expect(server.stdout.mock.calls).toEqual([["child"], ["child"], ["done"]]);
  expect(server.runs.map((request) => request.detach)).toEqual([true, true, false]);
  await rejects(run("--wait", "--detach", "check"), /--wait or --detach/);
  expect(server.runs).toHaveLength(3);
});

test("only an agent that does not wait asks for a wake", async () => {
  {
    using person = serve("parent");
    await run("check");
    expect(person.runs[0]).not.toHaveProperty("notify");
  }
  using agent = serve("parent", "trace");
  await run("check");
  await run("--wait", "check");
  expect(agent.runs[0].notify).toBe(true);
  // An older server rejects the key itself, so a run that needs no wake must not send it.
  expect(agent.runs[1]).not.toHaveProperty("notify");
});

test("a missing server is an error that names --standalone, never a private run", async () => {
  const connect = spyOn(workspaceClient, "connectWorkspaceCli").mockResolvedValue(null);
  try {
    await rejects(run("check"), /--standalone/);
  } finally {
    connect.mockRestore();
  }
});

test("explicit overrides reach the selected child", async () => {
  using server = serve("inherited");
  expect(
    await run(
      "--parent-id",
      "chosen",
      "--agent",
      "reader",
      "--runtime",
      "worktree",
      "--isolation",
      "fork",
      "--model",
      "test:model",
      "--thinking",
      "high",
      "--speed",
      "fast",
      "--dir",
      "src",
      "check"
    )
  ).toBe(0);
  expect(server.stdout).toHaveBeenCalledWith("child");
  expect(server.runs).toMatchObject([
    {
      parentId: "chosen",
      agentId: "reader",
      runtime: "worktree",
      isolation: "fork",
      model: "test:model",
      thinking: "high",
      speed: "fast",
      dir: resolve("src"),
      detach: true,
      message: "check",
    },
  ]);
});

test("connected runs reject incompatible flags before submitting a request", async () => {
  using server = serve();
  for (const args of [
    ["--mode", "exec", "--agent", "reader"],
    ["--mode", "bad"],
    ["--runtime", "ssh host"],
    ["--isolation", "bad"],
    ["--parent-id", " "],
    ["--budget", "5"],
  ]) {
    await rejects(run(...args, "check"), Error);
  }
  expect(server.runs).toHaveLength(0);
});

test("an unknown speed is rejected before submitting a request", async () => {
  using server = serve();
  // Commander reports a bad choice by exiting.
  const exit = spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit ${String(code)}`);
  });
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await rejects(run("--speed", "ultrafast", "check"), /exit 1/);
    expect(stderr.mock.calls.join("")).toContain("--speed");
  } finally {
    exit.mockRestore();
    stderr.mockRestore();
  }
  expect(server.runs).toHaveLength(0);
});
