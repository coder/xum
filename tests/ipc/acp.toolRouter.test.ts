import type { AgentSideConnection } from "@agentclientprotocol/sdk";
import { BASH_DEFAULT_TIMEOUT_SECS } from "../../src/common/constants/toolLimits";
import { ToolRouter } from "../../src/node/acp/toolRouter";
import { MAX_FILE_SIZE } from "../../src/node/services/tools/fileCommon";

function createRouter(overrides?: {
  readTextFile?: (input: { sessionId: string; path: string }) => Promise<{ content: string }>;
  writeTextFile?: (input: { sessionId: string; path: string; content: string }) => Promise<unknown>;
  createTerminal?: (input: Record<string, unknown>) => Promise<{
    id: string;
    currentOutput: () => Promise<{ output: string; truncated: boolean }>;
    waitForExit: () => Promise<{ exitCode?: number | null; signal?: string | null }>;
    kill?: () => Promise<unknown>;
    release: () => Promise<void>;
    [Symbol.asyncDispose]: () => Promise<void>;
  }>;
  extMethod?: (toolName: string, params: Record<string, unknown>) => Promise<unknown>;
}): {
  router: ToolRouter;
  writeCalls: { sessionId: string; path: string; content: string }[];
} {
  const writeCalls: { sessionId: string; path: string; content: string }[] = [];

  const connection = {
    readTextFile:
      overrides?.readTextFile ??
      (async () => {
        throw new Error("readTextFile not implemented for this test");
      }),
    writeTextFile:
      overrides?.writeTextFile ??
      (async (input: { sessionId: string; path: string; content: string }) => {
        writeCalls.push(input);
        return {};
      }),
    createTerminal:
      overrides?.createTerminal ??
      (async () => {
        return {
          id: "term-1",
          currentOutput: async () => ({ output: "", truncated: false }),
          waitForExit: async () => ({ exitCode: 0 }),
          kill: async () => undefined,
          release: async () => undefined,
          [Symbol.asyncDispose]: async () => undefined,
        };
      }),
    requestPermission: async () => ({
      outcome: { outcome: "selected", optionId: "allow_once" },
    }),
    extMethod:
      overrides?.extMethod ??
      (async () => {
        throw new Error("extMethod not implemented for this test");
      }),
  } as unknown as AgentSideConnection;

  const router = new ToolRouter(connection);
  router.setEditorCapabilities({
    editorSupportsFsRead: true,
    editorSupportsFsWrite: true,
    editorSupportsTerminal: true,
  });
  router.registerSession("session-1", "local");

  return { router, writeCalls };
}

/**
 * Await `run` with global setTimeout recorded, so a wait deadline can be observed without spending
 * it: armedDelays collects every delay armed during the call, and accelerateToMs makes each timer
 * fire then instead of at its own delay.
 */
async function withRecordedTimeouts<T>(
  run: () => Promise<T>,
  accelerateToMs?: number
): Promise<{ result: T; armedDelays: number[] }> {
  const armedDelays: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((
    callback: (...args: never[]) => void,
    delayMs?: number,
    ...args: unknown[]
  ) => {
    armedDelays.push(delayMs ?? 0);
    return realSetTimeout(callback, accelerateToMs ?? delayMs, ...(args as []));
  }) as unknown as typeof globalThis.setTimeout;

  try {
    return { result: await run(), armedDelays };
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}

describe("ACP ToolRouter", () => {
  it("does not delegate unknown filesystem tools via generic fs capabilities", () => {
    const { router } = createRouter();

    expect(router.shouldDelegateToEditor("session-1", "file_custom_unknown")).toBe(false);
    expect(router.shouldDelegateToEditor("session-1", "fs/custom_tool")).toBe(false);
  });

  it("stops delegating tools after session cleanup", () => {
    const { router } = createRouter();

    expect(router.shouldDelegateToEditor("session-1", "file_read")).toBe(true);
    router.removeSession("session-1");
    expect(router.shouldDelegateToEditor("session-1", "file_read")).toBe(false);
  });

  it("returns bash command output when delegating terminal calls", async () => {
    const { router } = createRouter({
      createTerminal: async () => ({
        id: "term-1",
        currentOutput: async () => ({ output: "hello\n", truncated: false }),
        waitForExit: async () => ({ exitCode: 0 }),
        kill: async () => undefined,
        release: async () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      }),
    });

    const result = await router.delegateToEditor("session-1", "bash", {
      script: "echo hello",
    });

    expect(result).toMatchObject({
      success: true,
      output: "hello\n",
      exitCode: 0,
    });
    expect(result).toEqual(
      expect.objectContaining<Record<string, unknown>>({
        wall_duration_ms: expect.any(Number),
      })
    );
  });

  it("passes the ACP terminal options of a bash call that spells script as command", async () => {
    const requests: unknown[] = [];
    const { router } = createRouter({
      createTerminal: async (request: unknown) => {
        requests.push(request);
        return {
          id: "term-1",
          currentOutput: async () => ({ output: "hello\n", truncated: false }),
          waitForExit: async () => ({ exitCode: 0 }),
          kill: async () => undefined,
          release: async () => undefined,
          [Symbol.asyncDispose]: async () => undefined,
        };
      },
    });

    const result = await router.delegateToEditor("session-1", "bash", {
      command: "echo hello",
      cwd: "/tmp",
      env: { A: "1" },
      outputByteLimit: 1024,
    });

    expect(result).toMatchObject({ success: true, output: "hello\n" });
    expect(requests).toEqual([expect.objectContaining({ cwd: "/tmp", outputByteLimit: 1024 })]);
  });

  it("reads terminal output after delegated command exit", async () => {
    let waitForExitResolved = false;
    const callOrder: string[] = [];

    const { router } = createRouter({
      createTerminal: async () => ({
        id: "term-1",
        currentOutput: async () => {
          callOrder.push("currentOutput");
          return {
            output: waitForExitResolved ? "final output\n" : "stale output\n",
            truncated: false,
          };
        },
        waitForExit: async () => {
          callOrder.push("waitForExit");
          waitForExitResolved = true;
          return { exitCode: 0 };
        },
        release: async () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      }),
    });

    const result = await router.delegateToEditor("session-1", "bash", {
      script: "echo hello",
    });

    expect(result).toMatchObject({
      success: true,
      output: "final output\n",
      exitCode: 0,
    });
    expect(callOrder).toEqual(["waitForExit", "currentOutput"]);
  });

  it("honors timeout_secs for delegated foreground bash calls", async () => {
    let killCalls = 0;

    const { router } = createRouter({
      createTerminal: async () => ({
        id: "timeout-term",
        currentOutput: async () => ({ output: "partial\n", truncated: false }),
        waitForExit: async () => await new Promise(() => undefined),
        kill: async () => {
          killCalls += 1;
          return undefined;
        },
        release: async () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      }),
    });

    const result = await router.delegateToEditor("session-1", "bash", {
      script: "tail -f /tmp/log",
      timeout_secs: 0.02,
    });

    expect(result).toMatchObject<Record<string, unknown>>({
      success: false,
      output: "partial\n",
      exitCode: -1,
      error: expect.stringContaining("Command exceeded timeout of 0.02 seconds"),
    });
    expect(killCalls).toBe(1);
  });

  it("waits on a delegated foreground bash call with the default deadline when timeout_secs is omitted", async () => {
    // Making timeout_secs optional in the schema made an omitted value reachable here, and an
    // unbounded waitForExit would hang the turn. The accelerated deadline lets the timeout path run
    // in milliseconds; the recorded delay is the deadline the production code armed.
    let killCalls = 0;

    const { router } = createRouter({
      createTerminal: async () => ({
        id: "default-timeout-term",
        currentOutput: async () => ({ output: "partial\n", truncated: false }),
        waitForExit: async () => await new Promise(() => undefined),
        kill: async () => {
          killCalls += 1;
          return undefined;
        },
        release: async () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      }),
    });

    const { result, armedDelays } = await withRecordedTimeouts(
      () => router.delegateToEditor("session-1", "bash", { script: "tail -f /tmp/log" }),
      5
    );

    expect(result).toMatchObject<Record<string, unknown>>({
      success: false,
      output: "partial\n",
      exitCode: -1,
      error: expect.stringContaining(
        `Command exceeded timeout of ${BASH_DEFAULT_TIMEOUT_SECS} seconds`
      ),
    });
    expect(armedDelays).toContain(BASH_DEFAULT_TIMEOUT_SECS * 1000);
    expect(killCalls).toBe(1);
  });

  it("waits without a deadline for a delegated non-bash terminal call", async () => {
    // The bash default belongs to bash alone: a terminal tool that has no timeout_secs at all must
    // still be waited on until it exits. Delays are recorded and left alone here, because the
    // assertion is that no deadline is armed.
    const { router } = createRouter({
      createTerminal: async () => ({
        id: "non-bash-term",
        currentOutput: async () => ({ output: "done\n", truncated: false }),
        waitForExit: async () => {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 5);
          });
          return { exitCode: 0 };
        },
        kill: async () => undefined,
        release: async () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      }),
    });

    const { result, armedDelays } = await withRecordedTimeouts(() =>
      router.delegateToEditor("session-1", "terminal.run", { command: "sleep" })
    );

    expect(result).toMatchObject<Record<string, unknown>>({
      success: true,
      output: "done\n",
      exitCode: 0,
    });
    expect(armedDelays).not.toContain(BASH_DEFAULT_TIMEOUT_SECS * 1000);
  });

  it("refuses monitor requests before launching an unmonitored editor terminal", async () => {
    const createTerminal = jest.fn();
    const { router } = createRouter({ createTerminal });
    const result = await router.delegateToEditor("session-1", "bash", {
      command: "echo READY",
      description: "ci",
      async_after_ms: 0,
      monitor: { filter: "READY", durable: {} },
    });
    expect(result).toMatchObject({ success: false });
    expect(createTerminal).not.toHaveBeenCalled();
  });

  it("keeps an explicit bash-only deadline across a move to the background", async () => {
    const { router } = createRouter({
      createTerminal: async () => ({
        id: "bounded",
        currentOutput: async () => ({ output: "", truncated: false }),
        waitForExit: () => new Promise(() => undefined),
        release: async () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      }),
    });
    const run = (ms: number) =>
      withRecordedTimeouts(
        () =>
          router.delegateToEditor("session-1", "bash", {
            command: "tail -f server.log",
            description: "Watch server",
            async_after_ms: ms,
            timeout_secs: 5,
          }),
        1
      );
    const foreground = await run(10000);
    expect(foreground.result).toMatchObject({ success: false, exitCode: -1 });
    expect(foreground.armedDelays).toEqual([5000]);
    const background = await run(2000);
    expect(background.result).toMatchObject({ success: true });
    expect(background.armedDelays).toEqual([2000, 3000]);
  });

  it("moves a delegated bash-only call to the background after async_after_ms, never killing it", async () => {
    let killCalls = 0;
    let releaseCalls = 0;
    let resolveExit: (exit: { exitCode?: number | null }) => void = () => undefined;
    const exit = new Promise<{ exitCode?: number | null }>((resolve) => {
      resolveExit = resolve;
    });
    const { router } = createRouter({
      createTerminal: async () => ({
        id: "bash-only-term",
        currentOutput: async () => ({ output: "", truncated: false }),
        waitForExit: async () => await exit,
        kill: async () => {
          killCalls += 1;
          return undefined;
        },
        release: async () => {
          releaseCalls += 1;
        },
        [Symbol.asyncDispose]: async () => {
          releaseCalls += 1;
        },
      }),
    });

    const { result, armedDelays } = await withRecordedTimeouts(() =>
      router.delegateToEditor("session-1", "bash", {
        command: "tail -f /tmp/log",
        description: "Follow the log",
        async_after_ms: 20,
      })
    );

    expect(result).toMatchObject({
      success: true,
      output: "Background process started with ID: bash-only-term",
    });
    expect(armedDelays).toContain(20);
    expect(armedDelays).not.toContain(BASH_DEFAULT_TIMEOUT_SECS * 1000);
    // Still running: neither killed nor released until it exits.
    expect(killCalls).toBe(0);
    expect(releaseCalls).toBe(0);
    resolveExit({ exitCode: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(releaseCalls).toBe(1);
  });

  it("starts a delegated bash-only call in the background at async_after_ms 0", async () => {
    let waitForExitCalls = 0;
    const { router } = createRouter({
      createTerminal: async () => ({
        id: "bash-only-bg",
        currentOutput: async () => ({ output: "", truncated: false }),
        waitForExit: async () => {
          waitForExitCalls += 1;
          return await new Promise(() => undefined);
        },
        kill: async () => undefined,
        release: async () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      }),
    });

    const { result, armedDelays } = await withRecordedTimeouts(() =>
      router.delegateToEditor("session-1", "bash", {
        command: "bun run dev",
        description: "Dev server",
        async_after_ms: 0,
      })
    );

    expect(result).toMatchObject({ output: "Background process started with ID: bash-only-bg" });
    expect(waitForExitCalls).toBe(1);
    // Started in the background with no lifetime bound.
    expect(armedDelays).toEqual([]);
  });

  it("returns the output of a delegated bash-only call that exits within async_after_ms", async () => {
    const { router } = createRouter({
      createTerminal: async () => ({
        id: "bash-only-fast",
        currentOutput: async () => ({ output: "/repo\n", truncated: false }),
        waitForExit: async () => ({ exitCode: 0 }),
        kill: async () => undefined,
        release: async () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      }),
    });

    for (const params of [{ command: "pwd", description: "Where am I" }, { command: "pwd" }]) {
      const result = await router.delegateToEditor("session-1", "bash", params);
      expect(result).toMatchObject({ success: true, output: "/repo\n", exitCode: 0 });
    }
  });

  it("honors timeout_secs for delegated file_read calls", async () => {
    const { router } = createRouter({
      readTextFile: async () => await new Promise(() => undefined),
    });

    await expect(
      router.delegateToEditor("session-1", "file_read", {
        path: "/repo/hanging.txt",
        timeout_secs: 0.02,
      })
    ).rejects.toThrow("timed out after 0.02 seconds");
  });

  it("honors run_in_background for delegated bash calls", async () => {
    let waitForExitCalls = 0;
    let currentOutputCalls = 0;
    let resolveBackgroundExit: (exit: {
      exitCode?: number | null;
      signal?: string | null;
    }) => void = () => undefined;

    const backgroundExit = new Promise<{ exitCode?: number | null; signal?: string | null }>(
      (resolve) => {
        resolveBackgroundExit = resolve;
      }
    );

    const { router } = createRouter({
      createTerminal: async () => ({
        id: "bg-123",
        currentOutput: async () => {
          currentOutputCalls += 1;
          return { output: "", truncated: false };
        },
        waitForExit: async () => {
          waitForExitCalls += 1;
          return await backgroundExit;
        },
        kill: async () => undefined,
        release: async () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      }),
    });

    const result = await router.delegateToEditor("session-1", "bash", {
      script: "bun run dev",
      timeout_secs: 60,
      run_in_background: true,
    });

    expect(result).toMatchObject({
      success: true,
      output: "Background process started with ID: bg-123",
      exitCode: 0,
      note: "ACP delegated background terminals cannot be managed via task_await/task_stop yet.",
    });
    expect("taskId" in (result as Record<string, unknown>)).toBe(false);
    expect("backgroundProcessId" in (result as Record<string, unknown>)).toBe(false);
    expect(waitForExitCalls).toBe(1);
    expect(currentOutputCalls).toBe(0);

    resolveBackgroundExit({ exitCode: 0 });
    await Promise.resolve();
  });

  it("delegates file_edit_replace_string through editor fs read/write", async () => {
    const { router, writeCalls } = createRouter({
      readTextFile: async () => ({ content: "hello world" }),
    });

    const result = await router.delegateToEditor("session-1", "file_edit_replace_string", {
      path: "/repo/file.txt",
      old_string: "world",
      new_string: "mux",
    });

    expect(result).toEqual({ success: true, edits_applied: 1 });
    expect(writeCalls).toEqual([
      {
        sessionId: "session-1",
        path: "/repo/file.txt",
        content: "hello mux",
      },
    ]);
  });

  it("refuses file_edit_replace_string on editor text over the file size cap, writing nothing", async () => {
    const replaceIn = async (content: string) => {
      const { router, writeCalls } = createRouter({ readTextFile: async () => ({ content }) });
      const result = await router.delegateToEditor("session-1", "file_edit_replace_string", {
        path: "/repo/file.txt",
        old_string: "x",
        new_string: "y",
      });
      return { result, writes: writeCalls.length };
    };

    // The cap counts UTF-8 bytes, as the runtime's size check counts the file's.
    expect(await replaceIn("x" + "\r".repeat(MAX_FILE_SIZE - 1))).toEqual({
      result: { success: true, edits_applied: 1 },
      writes: 1,
    });
    const over = await replaceIn("x" + "é".repeat(MAX_FILE_SIZE / 2));
    expect(over.result).toMatchObject({ success: false });
    expect(over.writes).toBe(0);
  });

  it("delegates file_edit_insert through editor fs read/write", async () => {
    const { router, writeCalls } = createRouter({
      readTextFile: async () => ({ content: "abc" }),
    });

    const result = await router.delegateToEditor("session-1", "file_edit_insert", {
      path: "/repo/file.txt",
      content: "X",
      insert_after: "a",
    });

    expect(result).toEqual({ success: true });
    expect(writeCalls).toEqual([
      {
        sessionId: "session-1",
        path: "/repo/file.txt",
        content: "aXbc",
      },
    ]);
  });

  it("creates a file when file_edit_insert read fails with explicit not-found", async () => {
    const { router, writeCalls } = createRouter({
      readTextFile: async () => {
        const error = new Error("ENOENT: no such file or directory");
        (error as Error & { code?: string }).code = "ENOENT";
        throw error;
      },
    });

    const result = await router.delegateToEditor("session-1", "file_edit_insert", {
      path: "/repo/new-file.txt",
      content: "hello",
    });

    expect(result).toEqual({ success: true });
    expect(writeCalls).toEqual([
      {
        sessionId: "session-1",
        path: "/repo/new-file.txt",
        content: "hello",
      },
    ]);
  });

  it("returns guard mismatch for missing files when file_edit_insert has anchors", async () => {
    const { router, writeCalls } = createRouter({
      readTextFile: async () => {
        const error = new Error("File not found");
        (error as Error & { code?: string }).code = "NOT_FOUND";
        throw error;
      },
    });

    const result = await router.delegateToEditor("session-1", "file_edit_insert", {
      path: "/repo/new-file.txt",
      content: "hello",
      insert_before: "anchor",
    });

    expect(result).toEqual({
      success: false,
      error: "Guard mismatch: unable to find insert anchor in a missing file.",
    });
    expect(writeCalls).toEqual([]);
  });

  it("does not create files when file_edit_insert read fails for non-not-found errors", async () => {
    const { router, writeCalls } = createRouter({
      readTextFile: async () => {
        throw new Error("editor fs unavailable");
      },
    });

    await expect(
      router.delegateToEditor("session-1", "file_edit_insert", {
        path: "/repo/existing-file.txt",
        content: "hello",
      })
    ).rejects.toThrow("editor fs unavailable");
    expect(writeCalls).toEqual([]);
  });
});
