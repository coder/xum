import { afterEach, beforeEach, describe, it, expect, spyOn } from "bun:test";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { ShellRemoteRuntime } from "@/node/runtime/testRemoteRuntime";
import type { ExecOptions, ExecStream, Runtime } from "@/node/runtime/Runtime";
import { buildBashToolDescription, createBashTool } from "./bash";
import type { BashOutputEvent } from "@/common/types/stream";
import type { ProjectRef } from "@/common/types/workspace";
import type { BashToolArgs, BashToolResult } from "@/common/types/tools";
import { BASH_MAX_TOTAL_BYTES } from "@/common/constants/toolLimits";
import { EXIT_CODE_ABORTED } from "@/common/constants/exitCodes";
import { shellQuote } from "@/common/utils/shell";
import {
  BASH_ONLY_SUBAGENT_WAIT_ADVICE,
  BASH_ONLY_WAIT_ADVICE,
  TOOL_DEFINITIONS,
} from "@/common/utils/tools/toolDefinitions";
import { bashInput } from "@/common/utils/tools/bashInput";
import {
  BG_EXIT_CODE_FILENAME,
  localBgWorkspaceDir,
} from "@/node/services/backgroundProcessExecutor";
import { nodeClock } from "@/node/utils/hostClock";
import * as path from "path";
import * as fs from "fs";
import { execFileSync } from "child_process";
import { randomUUID } from "crypto";
import {
  TestTempDir,
  createTestToolConfig as createBaseToolConfig,
  getTestDeps,
  mockToolCallOptions,
} from "./testHelpers";

// Type guard to narrow foreground success result (has note, no backgroundProcessId)
function isForegroundSuccess(
  result: BashToolResult
): result is BashToolResult & { success: true; note?: string } {
  return result.success && !("backgroundProcessId" in result);
}

import {
  BackgroundProcessManager,
  SPAWN_NAME_LOCK_FILENAME,
} from "@/node/services/backgroundProcessManager";
import { getSelfIdentity, linuxBirth } from "@/node/utils/concurrency/processLiveness";
import { acquireProcessFileLock } from "@/node/utils/concurrency/fileLock";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";

// Unique workspace IDs per run (#7256): spawn records live in the shared
// /tmp/mux-bashes/<workspaceId>, and the loop-test runner runs several test files at once. A fixed
// "test-workspace" let one file's cleanup delete another file's records, as #5591 fixed for
// backgroundProcessManager.test.ts.
const RUN_ID = randomUUID().slice(0, 12);
const TEST_WS = `test-workspace-${RUN_ID}`;
const createTestToolConfig = (
  tempDir: string,
  options?: Parameters<typeof createBaseToolConfig>[1]
): ReturnType<typeof createBaseToolConfig> =>
  createBaseToolConfig(tempDir, { workspaceId: TEST_WS, ...options });

// Helper to create bash tool with test configuration
// Returns both tool and disposable temp directory
// Use with: using testEnv = createTestBashTool();
function createExecStream(stdout: string, exitCode = 0): ExecStream {
  const encoder = new TextEncoder();
  return {
    stdout: new ReadableStream({
      start(controller) {
        if (stdout.length > 0) controller.enqueue(encoder.encode(stdout));
        controller.close();
      },
    }),
    stderr: new ReadableStream({ start: (controller) => controller.close() }),
    stdin: new WritableStream(),
    exitCode: Promise.resolve(exitCode),
    duration: Promise.resolve(0),
  };
}

function createTestBashTool() {
  const tempDir = new TestTempDir("test-bash");
  const config = createTestToolConfig(process.cwd());
  config.runtimeTempDir = tempDir.path; // Override runtimeTempDir to use test's disposable temp dir
  const tool = createBashTool(config);

  return {
    tool,
    [Symbol.dispose]() {
      tempDir[Symbol.dispose]();
    },
  };
}

describe("buildBashToolDescription", () => {
  const cwd = "/workspace/root";
  const multiProjectRefs: ProjectRef[] = [
    { projectName: "frontend", projectPath: "/workspace/root/frontend" },
    { projectName: "backend", projectPath: "/workspace/root/backend" },
  ];

  it("returns standard description for single-project workspaces", () => {
    const noProjectsDescription = buildBashToolDescription(cwd, []);
    const oneProjectDescription = buildBashToolDescription(cwd, [multiProjectRefs[0]]);

    expect(noProjectsDescription).toContain(TOOL_DEFINITIONS.bash.description);
    expect(noProjectsDescription).toContain(`Runs in ${cwd} - no cd needed`);
    expect(noProjectsDescription).not.toContain("independent git repo");

    expect(oneProjectDescription).toContain(TOOL_DEFINITIONS.bash.description);
    expect(oneProjectDescription).toContain(`Runs in ${cwd} - no cd needed`);
    expect(oneProjectDescription).not.toContain("independent git repo");
  });

  it("includes project listing for multi-project workspaces", () => {
    const description = buildBashToolDescription(cwd, multiProjectRefs);

    expect(description).toContain(`Runs in ${cwd} — a multi-project workspace containing:`);
    expect(description).toContain("  - frontend/ → /workspace/root/frontend");
    expect(description).toContain("  - backend/ → /workspace/root/backend");
    expect(description).toContain("independent git repo");
  });
});

describe("bash tool", () => {
  it("should execute a simple command successfully", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      script: "echo hello",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toBe("hello");
      expect(result.exitCode).toBe(0);
    }
  });

  it("should emit bash-output events when emitChatEvent is provided", async () => {
    const tempDir = new TestTempDir("test-bash-live-output");
    const events: BashOutputEvent[] = [];

    const config = createTestToolConfig(process.cwd());
    config.runtimeTempDir = tempDir.path;
    config.emitChatEvent = (event) => {
      if (event.type === "bash-output") {
        events.push(event);
      }
    };

    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: "echo out && echo err 1>&2",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;
    expect(result.success).toBe(true);

    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.workspaceId === config.workspaceId)).toBe(true);
    expect(events.every((e) => e.toolCallId === mockToolCallOptions.toolCallId)).toBe(true);

    const stdoutText = events
      .filter((e) => !e.isError)
      .map((e) => e.text)
      .join("");
    const stderrText = events
      .filter((e) => e.isError)
      .map((e) => e.text)
      .join("");

    expect(stdoutText).toContain("out");
    expect(stderrText).toContain("err");

    tempDir[Symbol.dispose]();
  });

  it("should handle multi-line output", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      script: "echo line1 && echo line2 && echo line3",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toBe("line1\nline2\nline3");
    }
  });

  it("should warn when using cat to read a file", async () => {
    using tempDir = new TestTempDir("test-bash-cat-read");

    const filePath = path.join(tempDir.path, "input.txt");
    fs.writeFileSync(filePath, "hello\nworld", "utf-8");

    const config = createTestToolConfig(tempDir.path);
    config.runtimeTempDir = tempDir.path;
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: `cat ${filePath}`,
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      expect(result.output).toBe("hello\nworld");
      expect(result.note).toContain("Use the `file_read` tool to read files instead of `cat`");
      expect(result.note).toContain("file_read");
    }
  });

  it("should not warn on cat heredoc", async () => {
    using tempDir = new TestTempDir("test-bash-cat-heredoc");

    const config = createTestToolConfig(tempDir.path);
    config.runtimeTempDir = tempDir.path;
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: "cat <<'EOF'\nhello\nEOF",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      expect(result.output).toBe("hello");
      expect(result.note).toBeUndefined();
    }
  });

  it("should warn when using grep to dump a file", async () => {
    using tempDir = new TestTempDir("test-bash-grep-read");

    const filePath = path.join(tempDir.path, "input.txt");
    fs.writeFileSync(filePath, "hello\nworld", "utf-8");

    const config = createTestToolConfig(tempDir.path);
    config.runtimeTempDir = tempDir.path;
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: `grep '' ${filePath}`,
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      expect(result.output).toBe("hello\nworld");
      expect(result.note).toContain("file_read");
      expect(result.note).toContain("`grep`");
    }
  });

  it("should not warn on grep search", async () => {
    using tempDir = new TestTempDir("test-bash-grep-search");

    const filePath = path.join(tempDir.path, "input.txt");
    fs.writeFileSync(filePath, "hello\nworld", "utf-8");

    const config = createTestToolConfig(tempDir.path);
    config.runtimeTempDir = tempDir.path;
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: `grep 'hello' ${filePath}`,
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      expect(result.output).toBe("hello");
      expect(result.note).toBeUndefined();
    }
  });

  it("should warn when using rg to dump a file", async () => {
    using tempDir = new TestTempDir("test-bash-rg-read");

    const filePath = path.join(tempDir.path, "input.txt");
    fs.writeFileSync(filePath, "hello\nworld", "utf-8");

    const config = createTestToolConfig(tempDir.path);
    config.runtimeTempDir = tempDir.path;
    const tool = createBashTool(config);

    // CI images don’t guarantee ripgrep is installed; shim `rg` so we can exercise the
    // bash-tool warning heuristics without depending on the real binary.
    const args: BashToolArgs = {
      script: `rg() { grep -E "$1" "$2"; }\nrg '' "${filePath}"`,
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      expect(result.output).toBe("hello\nworld");
      expect(result.note).toContain("file_read");
      expect(result.note).toContain("`rg`");
    }
  });

  it("should not warn on rg search", async () => {
    using tempDir = new TestTempDir("test-bash-rg-search");

    const filePath = path.join(tempDir.path, "input.txt");
    fs.writeFileSync(filePath, "hello\nworld", "utf-8");

    const config = createTestToolConfig(tempDir.path);
    config.runtimeTempDir = tempDir.path;
    const tool = createBashTool(config);

    // CI images don’t guarantee ripgrep is installed; shim `rg` so we can exercise the
    // bash-tool warning heuristics without depending on the real binary.
    const args: BashToolArgs = {
      script: `rg() { grep -E "$1" "$2"; }\nrg 'hello' "${filePath}"`,
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      expect(result.output).toBe("hello");
      expect(result.note).toBeUndefined();
    }
  });
  it("should warn on cat file reads even when output overflows", async () => {
    using tempDir = new TestTempDir("test-bash-cat-overflow");

    const filePath = path.join(tempDir.path, "large.txt");
    fs.writeFileSync(
      filePath,
      Array.from({ length: 400 }, (_, i) => `line${i + 1}`).join("\n"),
      "utf-8"
    );

    const config = createTestToolConfig(tempDir.path);
    config.runtimeTempDir = tempDir.path;
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: `cat ${filePath}`,
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      expect(result.output).toBe("");
      expect(result.note).toContain("Use the `file_read` tool to read files instead of `cat`");
      expect(result.note).toContain("[OUTPUT OVERFLOW");

      const match = /saved to (\/.*?\.txt)/.exec(result.note ?? "");
      expect(match).toBeDefined();
      if (match) {
        const overflowPath = match[1];
        expect(fs.existsSync(overflowPath)).toBe(true);
        fs.unlinkSync(overflowPath);
      }
    }
  });

  it("should report overflow when hard cap (300 lines) is exceeded", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      run_in_background: false,
      script: "for i in {1..400}; do echo line$i; done", // Exceeds 300 line hard cap
      timeout_secs: 5,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      expect(result.output).toBe("");
      expect(result.note).toContain("[OUTPUT OVERFLOW");
      expect(result.note).toContain("Line count exceeded");
      expect(result.note).toContain("300 lines");
      expect(result.exitCode).toBe(0);
    }
  });

  it("should save overflow output to temp file with short ID", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      run_in_background: false,
      script: "for i in {1..400}; do echo line$i; done", // Exceeds 300 line hard cap
      timeout_secs: 5,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      expect(result.output).toBe("");
      expect(result.note).toContain("[OUTPUT OVERFLOW");
      // Should contain specific overflow reason (one of the three types)
      expect(result.note).toMatch(
        /Line count exceeded|Total output exceeded|exceeded per-line limit/
      );
      expect(result.note).toContain("Full output");
      expect(result.note).toContain("lines) saved to");
      expect(result.note).toContain("bash-");
      expect(result.note).toContain(".txt");
      expect(result.note).toContain("File will be automatically cleaned up when stream ends");
      expect(result.exitCode).toBe(0);

      // Extract file path from output message (handles both "lines saved to" and "lines) saved to")
      const match = /saved to (\/.+?\.txt)/.exec(result.note ?? "");
      expect(match).toBeDefined();
      if (match) {
        const overflowPath = match[1];

        // Verify file has short ID format (bash-<8 hex chars>.txt)
        const filename = overflowPath.split("/").pop();
        expect(filename).toMatch(/^bash-[0-9a-f]{8}\.txt$/);

        // Verify file exists and read contents
        expect(fs.existsSync(overflowPath)).toBe(true);

        // Verify file contains collected lines (at least 300, may be slightly more)
        const fileContent = fs.readFileSync(overflowPath, "utf-8");
        const fileLines = fileContent.split("\n").filter((l: string) => l.length > 0);
        expect(fileLines.length).toBeGreaterThanOrEqual(300);
        expect(fileContent).toContain("line1");
        expect(fileContent).toContain("line300");

        // Clean up temp file
        fs.unlinkSync(overflowPath);
      }
    }
  });

  it("should report overflow quickly when hard cap is reached", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const startTime = performance.now();

    const args: BashToolArgs = {
      // This will generate 500 lines quickly - should report overflow at 300
      run_in_background: false,
      script: "for i in {1..500}; do echo line$i; done",
      timeout_secs: 5,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;
    const duration = performance.now() - startTime;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      // Should complete quickly since we stop at 300 lines
      expect(duration).toBeLessThan(4000);
      expect(result.output).toBe("");
      expect(result.note).toContain("[OUTPUT OVERFLOW");
      expect(result.note).toContain("Line count exceeded");
      expect(result.note).toContain("300 lines");
      expect(result.exitCode).toBe(0);
    }
  });

  it("keeps NUL-separated output whole under the truncate policy (IPC executeBash)", async () => {
    const tempDir = new TestTempDir("test-bash-truncate-nul");
    const config = createTestToolConfig(process.cwd());
    config.runtimeTempDir = tempDir.path;
    config.overflow_policy = "truncate";
    const tool = createBashTool(config);

    const result = (await tool.execute!(
      {
        script: "printf 'a\\0b c\\0\\033[1md\\n'",
        timeout_secs: 5,
        run_in_background: false,
        display_name: "test",
      },
      mockToolCallOptions
    )) as BashToolResult;

    // IPC callers split on NUL (git -z), so this policy returns the decoded text, not safe text.
    expect(isForegroundSuccess(result) && result.output).toBe("a\0b c\0\x1b[1md");

    tempDir[Symbol.dispose]();
  });

  it("should truncate overflow output when overflow_policy is 'truncate'", async () => {
    const tempDir = new TestTempDir("test-bash-truncate");
    const config = createTestToolConfig(process.cwd());
    config.runtimeTempDir = tempDir.path;
    config.overflow_policy = "truncate";
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      // Generate ~1.5MB of output (1700 lines * 900 bytes) to exceed 1MB byte limit
      script: 'perl -e \'for (1..1700) { print "A" x 900 . "\\n" }\'',
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    // With truncate policy and overflow, should succeed with truncated field
    expect(result.success).toBe(true);
    if (result.success && "truncated" in result) {
      expect(result.truncated).toBeDefined();
      if (result.truncated) {
        expect(result.truncated.reason).toContain("exceed");
        // Should collect lines up to ~1MB (around 1150-1170 lines with 900 bytes each)
        expect(result.truncated.totalLines).toBeGreaterThan(1000);
        expect(result.truncated.totalLines).toBeLessThan(1300);
      }
    }

    // Should contain output that's around 1MB
    expect(result.output?.length).toBeGreaterThan(1000000);
    expect(result.output?.length).toBeLessThan(1100000);

    // Should NOT create temp file with truncate policy
    const files = fs.readdirSync(tempDir.path);
    const bashFiles = files.filter((f) => f.startsWith("bash-"));
    expect(bashFiles.length).toBe(0);

    tempDir[Symbol.dispose]();
  });

  // #6732: the truncate policy keeps 1 MB and then stops a command that is still writing. Closing
  // its output alone did not stop it reliably: here it ignores the broken pipe, sleeps and fails
  // with its own status, which the old code then reported. The stop makes the result ours.
  it(
    "should stop a command that is still writing once truncation keeps 1 MB",
    async () => {
      using tempDir = new TestTempDir("test-bash-truncate-stop");
      const config = createTestToolConfig(process.cwd());
      config.runtimeTempDir = tempDir.path;
      config.overflow_policy = "truncate";
      const tool = createBashTool(config);

      const args: BashToolArgs = {
        script:
          "trap '' PIPE; perl -e '$| = 1; for (1..1300) { print \"A\" x 900 . \"\\n\" }' 2>/dev/null; sleep 5; exit 42",
        timeout_secs: 30,
        run_in_background: false,
        display_name: "test",
      };

      const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

      expect(result).toMatchObject({ success: true, exitCode: 0 });
      if (result.success && "truncated" in result) {
        expect(result.truncated?.reason).toContain("exceed");
      }
      expect(result.output?.length).toBeGreaterThan(1000000);
      // Stopped at the cut, not after its 5 s sleep.
      expect(result.wall_duration_ms).toBeLessThan(4000);
    },
    { timeout: 20_000 }
  );

  // #6873: after the truncate policy stops a command, a stream read or the exit status can fail
  // because of that stop: RemoteRuntime rejects its exit status when the child errors after our
  // kill (an SSH2 channel that closes without an exit status), and a stream can error instead of
  // ending. That failure says nothing about the command, so the result stays the truncated
  // success instead of "Failed to execute command".
  it.each([
    ["a stream read rejects", "stream"],
    ["the exit status rejects", "exit"],
  ] as const)(
    "keeps the truncated success when %s after the stop at the file limit",
    async (_name, failure) => {
      const encoder = new TextEncoder();
      using tempDir = new TestTempDir("test-bash-truncate-stop-failure");
      // A real runtime for the tool's own file checks; only the command's streams are scripted.
      class StoppedCommandRuntime extends LocalRuntime {
        override exec(_command: string, options: ExecOptions): Promise<ExecStream> {
          const signal = options.abortSignal;
          const failAfterStop = new Error("SSH2 channel failed after the stop");
          return Promise.resolve({
            stdout: new ReadableStream<Uint8Array>({
              start(controller) {
                // 1.17 MB: over the 1 MB file limit, and the command keeps running.
                for (let i = 0; i < 1300; i++)
                  controller.enqueue(encoder.encode(`${"A".repeat(900)}\n`));
              },
            }),
            // Still open when the stop comes; errors on it in the "stream" case.
            stderr: new ReadableStream<Uint8Array>({
              start(controller) {
                signal?.addEventListener("abort", () => {
                  if (failure === "stream") controller.error(failAfterStop);
                  else controller.close();
                });
              },
            }),
            stdin: new WritableStream(),
            exitCode: new Promise<number>((resolve, reject) => {
              signal?.addEventListener("abort", () => {
                if (failure === "exit") reject(failAfterStop);
                else resolve(EXIT_CODE_ABORTED);
              });
            }),
            duration: Promise.resolve(0),
          });
        }
      }
      // An empty, trusted directory: no git discovery or hook runs before the command.
      const config = createTestToolConfig(tempDir.path);
      config.runtime = new StoppedCommandRuntime(tempDir.path);
      config.trusted = true;
      config.overflow_policy = "truncate";
      const tool = createBashTool(config);

      const result = (await tool.execute!(
        { script: "flood", timeout_secs: 30, run_in_background: false, display_name: "test" },
        mockToolCallOptions
      )) as BashToolResult;

      expect(result).toMatchObject({ success: true, exitCode: 0 });
      if (result.success && "truncated" in result) {
        expect(result.truncated?.reason).toContain("exceed");
      }
      expect(result.output?.length).toBeGreaterThan(1000000);
    }
  );

  // #6873: SSH and Docker share RemoteRuntime.exec, which stops a command with SIGTERM to its
  // client and reports EXIT_CODE_ABORTED. The truncate policy's stop must give the same result
  // there as on a local runtime: the kept output, as a success.
  it("stops a command at the file limit through RemoteRuntime.exec", async () => {
    using tempDir = new TestTempDir("test-bash-truncate-stop-remote");
    const config = createTestToolConfig(tempDir.path);
    config.runtime = new ShellRemoteRuntime(tempDir.path);
    config.trusted = true;
    config.overflow_policy = "truncate";
    const tool = createBashTool(config);

    const result = (await tool.execute!(
      {
        script:
          "trap '' PIPE; perl -e '$| = 1; for (1..1300) { print \"A\" x 900 . \"\\n\" }' 2>/dev/null; exit 42",
        timeout_secs: 30,
        run_in_background: false,
        display_name: "test",
      },
      mockToolCallOptions
    )) as BashToolResult;

    expect(result).toMatchObject({ success: true, exitCode: 0 });
    if (result.success && "truncated" in result) {
      expect(result.truncated?.reason).toContain("exceed");
    }
    expect(result.output?.length).toBeGreaterThan(1000000);
  });

  it("should reject single overlong line before storing it (IPC mode)", async () => {
    const tempDir = new TestTempDir("test-bash-overlong-line");
    const tool = createBashTool({
      sessionLocks: nodeSessionLocks,
      ...getTestDeps(),
      cwd: process.cwd(),
      runtime: new LocalRuntime(process.cwd()),
      runtimeTempDir: tempDir.path,
      overflow_policy: "truncate",
    });

    const args: BashToolArgs = {
      // Generate a single 2MB line (exceeds 1MB total limit). LC_ALL=C: perl
      // prints a multi-line locale warning to stderr when it cannot load an
      // inherited locale (Python sets LC_CTYPE=C.UTF-8 for its children, PEP 538),
      // and those lines would count toward totalLines (#7516).
      script: 'LC_ALL=C perl -e \'print "A" x 2000000 . "\\n"\'',
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    // Should succeed but with truncation before storing the overlong line
    expect(result.success).toBe(true);
    if (result.success && "truncated" in result) {
      expect(result.truncated).toBeDefined();
      if (result.truncated) {
        expect(result.truncated.reason).toContain("would exceed file preservation limit");
        // Should have 0 lines collected since the first line was too long
        expect(result.truncated.totalLines).toBe(0);
      }
    }

    // CRITICAL: Output must NOT contain the 2MB line - should be empty or nearly empty
    expect(result.output?.length ?? 0).toBeLessThan(100);

    tempDir[Symbol.dispose]();
  });

  it("should reject overlong line at boundary (IPC mode)", async () => {
    const tempDir = new TestTempDir("test-bash-boundary");
    const tool = createBashTool({
      sessionLocks: nodeSessionLocks,
      ...getTestDeps(),
      cwd: process.cwd(),
      runtime: new LocalRuntime(process.cwd()),
      runtimeTempDir: tempDir.path,
      overflow_policy: "truncate",
    });

    const args: BashToolArgs = {
      // First line: 500KB (within limit)
      // Second line: 600KB (would exceed 1MB when added)
      // LC_ALL=C keeps perl's locale warning out of the counted lines (#7516).
      script: 'LC_ALL=C perl -e \'print "A" x 500000 . "\\n"; print "B" x 600000 . "\\n"\'',
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success && "truncated" in result) {
      expect(result.truncated).toBeDefined();
      if (result.truncated) {
        expect(result.truncated.reason).toContain("would exceed");
        // Should have collected exactly 1 line (the 500KB line)
        expect(result.truncated.totalLines).toBe(1);
      }
    }

    // Output should contain only the first line (~500KB), not the second line
    expect(result.output?.length).toBeGreaterThanOrEqual(500000);
    expect(result.output?.length).toBeLessThan(600000);
    // Verify content is only 'A's, not 'B's
    expect(result.output).toContain("AAAA");
    expect(result.output).not.toContain("BBBB");

    tempDir[Symbol.dispose]();
  });

  it("should use tmpfile policy by default when overflow_policy not specified", async () => {
    const tempDir = new TestTempDir("test-bash-default");
    const tool = createBashTool({
      sessionLocks: nodeSessionLocks,
      ...getTestDeps(),
      cwd: process.cwd(),
      runtime: new LocalRuntime(process.cwd()),
      runtimeTempDir: tempDir.path,
      // overflow_policy not specified - should default to tmpfile
    });

    const args: BashToolArgs = {
      run_in_background: false,
      script: "for i in {1..400}; do echo line$i; done",
      timeout_secs: 5,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      // Should use tmpfile behavior
      expect(result.output).toBe("");
      expect(result.note).toContain("[OUTPUT OVERFLOW");
      expect(result.note).toContain("saved to");
      expect(result.note).not.toContain("[OUTPUT TRUNCATED");
      expect(result.exitCode).toBe(0);

      // Verify temp file was created in runtimeTempDir
      expect(fs.existsSync(tempDir.path)).toBe(true);
      const files = fs.readdirSync(tempDir.path);
      const bashFiles = files.filter((f) => f.startsWith("bash-"));
      expect(bashFiles.length).toBe(1);
    }

    tempDir[Symbol.dispose]();
  });

  it("should preserve up to 100KB in temp file even after 16KB display limit", async () => {
    const tempDir = new TestTempDir("test-bash-100kb");
    const tool = createBashTool({
      sessionLocks: nodeSessionLocks,
      ...getTestDeps(),
      cwd: process.cwd(),
      runtime: new LocalRuntime(process.cwd()),
      runtimeTempDir: tempDir.path,
    });

    // Generate ~50KB of output (well over 16KB display limit, under 100KB file limit)
    // Each line is ~40 bytes: "line" + number (1-5 digits) + padding = ~40 bytes
    // 50KB / 40 bytes = ~1250 lines
    const args: BashToolArgs = {
      run_in_background: false,
      script: "for i in {1..1300}; do printf 'line%04d with some padding text here\\n' $i; done",
      timeout_secs: 5,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      // Should hit display limit and save to temp file
      expect(result.output).toBe("");
      expect(result.note).toContain("[OUTPUT OVERFLOW");
      expect(result.note).toContain("saved to");
      expect(result.exitCode).toBe(0);

      // Extract and verify temp file
      const match = /saved to (\/.*?\.txt)/.exec(result.note ?? "");
      expect(match).toBeDefined();
      if (match) {
        const overflowPath = match[1];
        expect(fs.existsSync(overflowPath)).toBe(true);

        // Verify file contains ALL lines collected (should be ~1300 lines, ~50KB)
        const fileContent = fs.readFileSync(overflowPath, "utf-8");
        const fileLines = fileContent.split("\n").filter((l: string) => l.length > 0);

        // Should have collected all 1300 lines (not stopped at display limit)
        expect(fileLines.length).toBeGreaterThanOrEqual(1250);
        expect(fileLines.length).toBeLessThanOrEqual(1350);

        // Verify file size is between 45KB and 55KB
        const fileStats = fs.statSync(overflowPath);
        expect(fileStats.size).toBeGreaterThan(45 * 1024);
        expect(fileStats.size).toBeLessThan(55 * 1024);

        // Clean up
        fs.unlinkSync(overflowPath);
      }
    }

    tempDir[Symbol.dispose]();
  });

  it("should stop collection at 100KB file limit", async () => {
    const tempDir = new TestTempDir("test-bash-100kb-limit");
    const tool = createBashTool({
      sessionLocks: nodeSessionLocks,
      ...getTestDeps(),
      cwd: process.cwd(),
      runtime: new LocalRuntime(process.cwd()),
      runtimeTempDir: tempDir.path,
    });

    // Generate ~150KB of output (exceeds 100KB file limit)
    // Each line is ~100 bytes
    // 150KB / 100 bytes = ~1500 lines
    const args: BashToolArgs = {
      run_in_background: false,
      script: "for i in {1..1600}; do printf 'line%04d: '; printf 'x%.0s' {1..80}; echo; done",
      timeout_secs: 10,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      // Should hit file limit
      expect(result.output).toBe("");
      expect(result.note).toContain("file preservation limit");
      expect(result.exitCode).toBe(0);

      // Extract and verify temp file
      const match = /saved to (\/.*?\.txt)/.exec(result.note ?? "");
      expect(match).toBeDefined();
      if (match) {
        const overflowPath = match[1];
        expect(fs.existsSync(overflowPath)).toBe(true);

        // Verify file is capped around 100KB (not 150KB)
        const fileStats = fs.statSync(overflowPath);
        expect(fileStats.size).toBeLessThanOrEqual(105 * 1024); // Allow 5KB buffer
        expect(fileStats.size).toBeGreaterThan(95 * 1024);

        // Clean up
        fs.unlinkSync(overflowPath);
      }
    }

    tempDir[Symbol.dispose]();
  });

  it("should NOT kill process at display limit (16KB) - verify command completes naturally", async () => {
    const tempDir = new TestTempDir("test-bash-no-kill-display");
    const tool = createBashTool({
      sessionLocks: nodeSessionLocks,
      ...getTestDeps(),
      cwd: process.cwd(),
      runtime: new LocalRuntime(process.cwd()),
      runtimeTempDir: tempDir.path,
    });

    // Generate output that exceeds display limit but not file limit
    // Also includes a delay at the END to verify process wasn't killed early
    const args: BashToolArgs = {
      script:
        "for i in {1..500}; do printf 'line%04d with padding text\\n' $i; done; echo 'COMPLETION_MARKER'",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      // Should hit display limit
      expect(result.note).toContain("display limit");
      expect(result.exitCode).toBe(0);

      // Extract and verify temp file contains the completion marker
      const match = /saved to (\/.*?\.txt)/.exec(result.note ?? "");
      expect(match).toBeDefined();
      if (match) {
        const overflowPath = match[1];
        const fileContent = fs.readFileSync(overflowPath, "utf-8");

        // CRITICAL: File must contain COMPLETION_MARKER, proving command ran to completion
        // If process was killed at display limit, this marker would be missing
        expect(fileContent).toContain("COMPLETION_MARKER");

        // Clean up
        fs.unlinkSync(overflowPath);
      }
    }

    tempDir[Symbol.dispose]();
  });

  it("stops reading at a line over the per-line limit and says the command may be cut", async () => {
    const tempDir = new TestTempDir("test-bash-per-line-kill");
    const tool = createBashTool({
      sessionLocks: nodeSessionLocks,
      ...getTestDeps(),
      cwd: process.cwd(),
      runtime: new LocalRuntime(process.cwd()),
      runtimeTempDir: tempDir.path,
    });

    // Generate a single line exceeding 1KB limit, then try to output more
    const args: BashToolArgs = {
      run_in_background: false,
      script: "printf 'x%.0s' {1..2000}; echo; echo 'SHOULD_NOT_APPEAR'",
      timeout_secs: 5,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    // The status is the command's: the closed streams may cut the second echo, or it may finish.
    expect("output" in result && result.output).toBe("");
    const note = "note" in result ? (result.note ?? "") : "";
    expect(note).toContain("Output stopped at line 1 (Line 1 exceeded per-line limit");
    expect(note).toContain("the command may have been cut short");
    const match = /The first 0 lines are saved to (\/.*?\.txt)/.exec(note);
    expect(match).not.toBeNull();
    if (match) {
      // Reading stopped at the long line, so the file holds none of the output after it.
      expect(fs.readFileSync(match[1], "utf-8")).toBe("");
      fs.unlinkSync(match[1]);
    }

    tempDir[Symbol.dispose]();
  });

  it("should handle output just under 16KB without truncation", async () => {
    const tempDir = new TestTempDir("test-bash-under-limit");
    const tool = createBashTool({
      sessionLocks: nodeSessionLocks,
      ...getTestDeps(),
      cwd: process.cwd(),
      runtime: new LocalRuntime(process.cwd()),
      runtimeTempDir: tempDir.path,
    });

    // Generate ~15KB of output (just under 16KB display limit)
    // Each line is ~50 bytes, 15KB / 50 = 300 lines exactly (at the line limit)
    const args: BashToolArgs = {
      run_in_background: false,
      script: "for i in {1..299}; do printf 'line%04d with some padding text here now\\n' $i; done",
      timeout_secs: 5,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    // Should succeed without overflow (299 lines < 300 line limit)
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toContain("line0001");
      expect(result.output).toContain("line0299");
      // Should NOT have created a temp file
      const files = fs.readdirSync(tempDir.path);
      expect(files.length).toBe(0);
    }

    tempDir[Symbol.dispose]();
  });

  it("passes exactly 300 lines and overflows at 301", async () => {
    const tempDir = new TestTempDir("test-bash-exact-limit");
    const tool = createBashTool({
      sessionLocks: nodeSessionLocks,
      ...getTestDeps(),
      cwd: process.cwd(),
      runtime: new LocalRuntime(process.cwd()),
      runtimeTempDir: tempDir.path,
    });

    // The description says output "over" 300 lines fails, so exactly 300 lines pass.
    const lines = (count: number): BashToolArgs => ({
      run_in_background: false,
      script: `for i in {1..${count}}; do printf 'line%04d\\n' $i; done`,
      timeout_secs: 5,
      display_name: "test",
    });

    const within = (await tool.execute!(lines(300), mockToolCallOptions)) as BashToolResult;
    expect(isForegroundSuccess(within) && within.output.split("\n").length).toBe(300);
    expect("note" in within ? within.note : undefined).toBeUndefined();

    const over = (await tool.execute!(lines(301), mockToolCallOptions)) as BashToolResult;
    expect(isForegroundSuccess(over) && over.output).toBe("");
    expect("note" in over ? over.note : "").toContain("301 lines > 300 lines");

    tempDir[Symbol.dispose]();
  });

  it("keeps the command's status after an overflow", async () => {
    using testEnv = createTestBashTool();
    const result = (await testEnv.tool.execute!(
      { run_in_background: false, script: "seq 400; exit 7", timeout_secs: 5, display_name: "t" },
      mockToolCallOptions
    )) as BashToolResult;

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(7);
    expect("error" in result ? result.error : "").toContain("7");
    expect("output" in result && result.output).toBe("");
    expect("note" in result ? result.note : "").toContain("Full output (400 lines) saved to");
  });

  it("ends a line at CRLF, LF or a lone CR, and shows each as LF", async () => {
    using testEnv = createTestBashTool();
    const result = (await testEnv.tool.execute!(
      {
        run_in_background: false,
        script: "printf 'a\\r\\nb\\rc\\n\\r\\n'",
        timeout_secs: 5,
        display_name: "t",
      },
      mockToolCallOptions
    )) as BashToolResult;

    expect(isForegroundSuccess(result) && result.output).toBe("a\nb\nc\n");
  });

  it("joins a CR and LF split across chunks into one line end", async () => {
    using testEnv = createTestBashTool();
    const result = (await testEnv.tool.execute!(
      {
        run_in_background: false,
        // Each sleep ends a chunk: a CR ends the first three, an LF or a letter opens the next.
        script:
          "printf 'a\\r'; sleep 0.1; printf '\\nb\\r'; sleep 0.1; printf 'c\\r'; sleep 0.1; printf 'd'",
        timeout_secs: 5,
        display_name: "t",
      },
      mockToolCallOptions
    )) as BashToolResult;

    expect(isForegroundSuccess(result) && result.output).toBe("a\nb\nc\nd");
  });

  it("strips ANSI colors and shows control bytes and invalid UTF-8 as escapes", async () => {
    using testEnv = createTestBashTool();
    const result = (await testEnv.tool.execute!(
      {
        run_in_background: false,
        script: "printf '\\033[1;31mred\\033[0m \\000\\033[K \\377\\303\\251\\n'",
        timeout_secs: 5,
        display_name: "t",
      },
      mockToolCallOptions
    )) as BashToolResult;

    // The color goes; NUL, the non-SGR escape and the stray byte show as \xHH; é stays.
    expect(isForegroundSuccess(result) && result.output).toBe("red \\x00\\x1b[K \\xffé");
  });

  it("shows C1 controls as the escapes of their UTF-8 bytes", async () => {
    using testEnv = createTestBashTool();
    const result = (await testEnv.tool.execute!(
      {
        run_in_background: false,
        // U+0085 (NEL) and U+009B (CSI) in UTF-8.
        script: "printf 'a\\302\\205b\\302\\233c\\n'",
        timeout_secs: 5,
        display_name: "t",
      },
      mockToolCallOptions
    )) as BashToolResult;

    // The provider sanitizer counts C1 controls against a string, so bash escapes them too.
    expect(isForegroundSuccess(result) && result.output).toBe("a\\xc2\\x85b\\xc2\\x9bc");
  });

  it("should interleave stdout and stderr", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      script: "echo stdout1 && echo stderr1 >&2 && echo stdout2 && echo stderr2 >&2",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      // Output should contain all lines interleaved
      expect(result.output).toContain("stdout1");
      expect(result.output).toContain("stderr1");
      expect(result.output).toContain("stdout2");
      expect(result.output).toContain("stderr2");
    }
  });

  it("should handle command failure with exit code", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      script: "exit 42",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.exitCode).toBe(42);
      expect(result.error).toContain("exited with code 42");
    }
  });

  it("should timeout long-running commands", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      script: "while true; do sleep 0.1; done",
      timeout_secs: 1,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("timeout");
      expect(result.exitCode).toBe(-1);
    }
  });

  it("should handle empty output", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      script: "true",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toBe("");
      expect(result.exitCode).toBe(0);
    }
  });

  it("should complete instantly for grep-like commands (regression test)", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const startTime = performance.now();

    // This test catches the bug where readline interface close events
    // weren't firing, causing commands with minimal output to hang
    const args: BashToolArgs = {
      script: "echo 'test:first-child' | grep ':first-child'",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;
    const duration = performance.now() - startTime;

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toContain("first-child");
      expect(result.exitCode).toBe(0);
      // Should complete in well under 1 second (give 2s buffer for slow machines)
      expect(duration).toBeLessThan(2000);
    }
  });

  it("should not hang on commands that read from stdin (cat test)", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const startTime = performance.now();

    // cat without input should complete immediately
    // This used to hang because stdin.close() would wait for acknowledgment
    // Fixed by using stdin.abort() for immediate closure
    const args: BashToolArgs = {
      script: "echo test | cat",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;
    const duration = performance.now() - startTime;

    // Should complete almost instantly (not wait for timeout)
    expect(duration).toBeLessThan(4000);

    // cat with no input should succeed with empty output (stdin is closed)
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toContain("test");
      expect(duration).toBeLessThan(2000);
    }
  });

  it("should present stdin as a non-pipe for search tools", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;

    const args: BashToolArgs = {
      script:
        'python3 -c "import os,stat;mode=os.fstat(0).st_mode;print(stat.S_IFMT(mode)==stat.S_IFIFO)"',
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.trim()).toBe("False");
    }
  });

  it("should not hang on git rebase --continue", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const startTime = performance.now();

    // Extremely minimal case - just enough to trigger rebase --continue
    const script = `
      T=$(mktemp -d) && cd "$T"
      git init && git config user.email "t@t" && git config user.name "T" && git config commit.gpgsign false
      echo a > f && git add f && git commit -m a
      git checkout -b b && echo b > f && git commit -am b
      git checkout main && echo c > f && git commit -am c
      git rebase b || true
      echo resolved > f && git add f
      git rebase --continue
    `;

    const result = (await tool.execute!(
      { script, timeout_secs: 5 },
      mockToolCallOptions
    )) as BashToolResult;

    const duration = performance.now() - startTime;

    expect(duration).toBeLessThan(4000);
    expect(result).toBeDefined();
  });

  it("should work with just script and timeout", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;

    const args: BashToolArgs = {
      script: "echo test",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toBe("test");
    }
  });

  it("should allow commands that don't start with cd", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;

    const args: BashToolArgs = {
      script: "echo 'cd' && echo test",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toContain("cd");
      expect(result.output).toContain("test");
    }
  });

  it("should complete quickly when background process is spawned", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const startTime = performance.now();

    const args: BashToolArgs = {
      // Background process that would block if we waited for it
      script: "while true; do sleep 1; done > /dev/null 2>&1 &",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;
    const duration = performance.now() - startTime;

    expect(result.success).toBe(true);
    // Should complete in well under 1 second, not wait for infinite loop
    expect(duration).toBeLessThan(2000);
  });

  it("should complete quickly with background process and PID echo", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const startTime = performance.now();

    const args: BashToolArgs = {
      // Spawn background process, echo its PID, then exit
      // Should not wait for the background process
      script: "while true; do sleep 1; done > /dev/null 2>&1 & echo $!",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;
    const duration = performance.now() - startTime;

    expect(result.success).toBe(true);
    if (result.success) {
      // Should output the PID
      expect(result.output).toMatch(/^\d+$/);
    }
    // Should complete quickly
    expect(duration).toBeLessThan(2000);
  });

  it("should timeout background processes that don't complete", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const startTime = performance.now();

    const args: BashToolArgs = {
      // Background process with output redirected but still blocking
      script: "while true; do sleep 0.1; done & wait",
      timeout_secs: 1,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;
    const duration = performance.now() - startTime;

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("timeout");
      expect(duration).toBeLessThan(2000);
    }
  });

  it("should report overflow when line exceeds max line bytes", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const longLine = "x".repeat(2000);
    const args: BashToolArgs = {
      script: `echo '${longLine}'`,
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      expect(result.output).toBe("");
      expect(result.note).toMatch(/exceeded per-line limit|OUTPUT OVERFLOW/);
      expect(result.exitCode).toBe(0);
    }
  });

  it("should report overflow when total bytes limit exceeded", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const lineContent = "x".repeat(100);
    const numLines = Math.ceil(BASH_MAX_TOTAL_BYTES / 100) + 50;
    const args: BashToolArgs = {
      script: `for i in {1..${numLines}}; do echo '${lineContent}'; done`,
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      expect(result.output).toBe("");
      expect(result.note).toMatch(/Total output exceeded limit|OUTPUT OVERFLOW/);
      expect(result.exitCode).toBe(0);
    }
  });

  it("should report overflow when byte limit is reached", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      run_in_background: false,
      script: `for i in {1..1000}; do echo 'This is line number '$i' with some content'; done`,
      timeout_secs: 5,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (isForegroundSuccess(result)) {
      expect(result.output).toBe("");
      expect(result.note).toMatch(/Total output exceeded limit|OUTPUT OVERFLOW/);
      expect(result.exitCode).toBe(0);
    }
  });

  it("should fail immediately when script is empty", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      script: "",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Script parameter is empty");
      expect(result.error).toContain("malformed tool call");
      expect(result.exitCode).toBe(-1);
      expect(result.wall_duration_ms).toBe(0);
    }
  });

  describe("interactive TUI launches", () => {
    function createSpiedBashTool() {
      const tempDir = new TestTempDir("test-bash-tui");
      const config = createTestToolConfig(process.cwd());
      config.runtimeTempDir = tempDir.path;
      const exec = spyOn(config.runtime, "exec").mockImplementation(() =>
        Promise.resolve(createExecStream("ran\n"))
      );
      return {
        tool: createBashTool(config),
        exec,
        [Symbol.dispose]() {
          exec.mockRestore();
          tempDir[Symbol.dispose]();
        },
      };
    }

    it.each([
      "view",
      "  vim notes.md  ",
      "/usr/bin/top",
      "vim 'notes&draft'",
      'view "report(1).txt"',
      "vim notes\\;draft",
    ])("rejects %p without spawning it", async (script) => {
      using testEnv = createSpiedBashTool();

      const result = (await testEnv.tool.execute!(
        { script, run_in_background: false, display_name: "test" },
        mockToolCallOptions
      )) as BashToolResult;

      expect(result).toMatchObject({ success: false, exitCode: -1, wall_duration_ms: 0 });
      expect(testEnv.exec).not.toHaveBeenCalled();
    });

    it.each([
      "top -l 1",
      "vim -es -c q file",
      "vim +q file",
      "top | head",
      "view < f",
      "vim 'a' | tee 'b'",
      'vim "it\'s" | tee "b\'s"',
      "nano f",
      "./top",
      "bin/view notes.md",
    ])("still runs %s", async (script) => {
      using testEnv = createSpiedBashTool();

      const result = (await testEnv.tool.execute!(
        { script, run_in_background: false, display_name: "test" },
        mockToolCallOptions
      )) as BashToolResult;

      expect(testEnv.exec).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(true);
    });
  });

  describe("script sanitization", () => {
    const shouldRewriteNullRedirects = process.platform === "win32";

    it("should rewrite >nul to /dev/null (and not create a `nul` file)", async () => {
      using tempDir = new TestTempDir("test-bash-nul-redirect");
      const tool = createBashTool(createTestToolConfig(tempDir.path));

      const args: BashToolArgs = {
        script: "echo hello >nul",
        timeout_secs: 5,
        run_in_background: false,
        display_name: "test",
      };

      const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

      expect(result.success).toBe(true);
      if (isForegroundSuccess(result)) {
        if (shouldRewriteNullRedirects) {
          expect(result.note).toContain("Rewrote `>nul`/`2>nul`");
        } else {
          expect(result.note).toBeUndefined();
        }
      }

      expect(fs.existsSync(path.join(tempDir.path, "nul"))).toBe(!shouldRewriteNullRedirects);
    });

    it("should rewrite 2>nul to /dev/null (and not create a `nul` file)", async () => {
      using tempDir = new TestTempDir("test-bash-nul-redirect-stderr");
      const tool = createBashTool(createTestToolConfig(tempDir.path));

      const args: BashToolArgs = {
        script: "ls does-not-exist 2>nul || true",
        timeout_secs: 5,
        run_in_background: false,
        display_name: "test",
      };

      const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

      expect(result.success).toBe(true);
      if (isForegroundSuccess(result)) {
        if (shouldRewriteNullRedirects) {
          expect(result.note).toContain("Rewrote `>nul`/`2>nul`");
        } else {
          expect(result.note).toBeUndefined();
        }
      }

      expect(fs.existsSync(path.join(tempDir.path, "nul"))).toBe(!shouldRewriteNullRedirects);
    });

    it("should not rewrite an explicit path like >./nul", async () => {
      using tempDir = new TestTempDir("test-bash-dot-nul");
      const tool = createBashTool(createTestToolConfig(tempDir.path));

      const args: BashToolArgs = {
        script: "echo hello >./nul",
        timeout_secs: 5,
        run_in_background: false,
        display_name: "test",
      };

      const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

      expect(result.success).toBe(true);
      if (isForegroundSuccess(result)) {
        expect(result.note).toBeUndefined();
      }

      expect(fs.existsSync(path.join(tempDir.path, "nul"))).toBe(true);
    });
  });

  it("should fail immediately when script is only whitespace", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      script: "   \n\t  ",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Script parameter is empty");
      expect(result.exitCode).toBe(-1);
      expect(result.wall_duration_ms).toBe(0);
    }
  });

  it("should allow sleep command at start of script", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      script: "sleep 0.1; echo done",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toBe("done");
      expect(result.exitCode).toBe(0);
    }
  });

  it("should allow sleep in polling loops", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      script: "for i in 1 2 3; do echo $i; sleep 0.1; done",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toContain("1");
      expect(result.output).toContain("2");
      expect(result.output).toContain("3");
    }
  });

  it("should bound a foreground call whose timeout_secs is omitted with the default deadline", async () => {
    // timeout_secs is optional, so an omitted value must still reach the runtime as a deadline.
    // 60 is the mode and median of the values models pass when they pass one; a shorter default
    // would cut ordinary git, bun and make work off mid-run.
    using tempDir = new TestTempDir("test-bash-timeout");
    const deadlines: Array<number | undefined> = [];
    class DeadlineRecordingRuntime extends LocalRuntime {
      override exec(command: string, options: ExecOptions): Promise<ExecStream> {
        deadlines.push(options.timeout);
        return super.exec(command, options);
      }
    }
    const config = createTestToolConfig(process.cwd(), {
      runtime: new DeadlineRecordingRuntime(process.cwd()),
    });
    config.runtimeTempDir = tempDir.path;
    // Trusted: an untrusted repo runs an extra git-automation probe per call.
    config.trusted = true;
    const tool = createBashTool(config);

    const omitted = (await tool.execute!(
      { script: "echo hello", display_name: "test" },
      mockToolCallOptions
    )) as BashToolResult;

    expect(omitted.success).toBe(true);
    expect(deadlines.at(-1)).toBe(60);

    deadlines.length = 0;
    const explicit = (await tool.execute!(
      { script: "echo hello", timeout_secs: 7, display_name: "test" },
      mockToolCallOptions
    )) as BashToolResult;

    expect(explicit.success).toBe(true);
    expect(deadlines.at(-1)).toBe(7);
  });

  // Note: Zero and negative timeout_secs are rejected by Zod schema validation
  // before reaching the execute function, so these cases are handled at the schema level
});

describe("zombie process cleanup", () => {
  it("should not create zombie processes when spawning background tasks", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;

    // Spawn a background sleep process that would become a zombie if not cleaned up
    // Use a unique marker to identify our test process
    const marker = `zombie-test-${Date.now()}`;
    const args: BashToolArgs = {
      script: `echo "${marker}"; sleep 100 & echo $!`,
      timeout_secs: 1,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    // Tool should complete successfully
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toContain(marker);
      const lines = result.output.split("\n");
      const bgPid = lines[1]; // Second line should be the background PID

      // Give a moment for cleanup to happen
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify the background process was killed (process group cleanup)
      using checkEnv = createTestBashTool();
      const checkResult = (await checkEnv.tool.execute!(
        {
          script: `ps -p ${bgPid} > /dev/null 2>&1 && echo "ALIVE" || echo "DEAD"`,
          timeout_secs: 1,
        },
        mockToolCallOptions
      )) as BashToolResult;

      expect(checkResult.success).toBe(true);
      if (checkResult.success) {
        expect(checkResult.output).toBe("DEAD");
      }
    }
  });

  it("should kill all processes when aborted via AbortController", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;

    // Create AbortController to simulate user interruption
    const abortController = new AbortController();

    // Use unique token to identify our test processes
    const token = (100 + Math.random() * 100).toFixed(4); // Unique duration for grep

    // Spawn a command that creates child processes (simulating cargo build)
    const args: BashToolArgs = {
      script: `
        # Simulate cargo spawning rustc processes
        for i in {1..5}; do
          (echo "child-\${i}"; exec sleep ${token}) &
          echo "SPAWNED:$!"
        done
        echo "ALL_SPAWNED"
        # Wait so we can abort while children are running
        exec sleep ${token}
      `,
      timeout_secs: 10,
      run_in_background: false,
      display_name: "test",
    };

    // Start the command
    const resultPromise = tool.execute!(args, {
      ...mockToolCallOptions,
      abortSignal: abortController.signal,
    }) as Promise<BashToolResult>;

    // Wait for children to spawn
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Abort the operation (simulating Ctrl+C)
    abortController.abort();

    // Wait for the result
    const result = await resultPromise;

    // Command should be aborted
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("aborted");
    }

    // Wait for all processes to be cleaned up (SIGKILL needs time to propagate in CI)
    // Retry with exponential backoff instead of fixed wait
    // Use ps + grep to avoid pgrep matching itself
    let remainingProcesses = -1;
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));

      using checkEnv = createTestBashTool();
      const checkResult = (await checkEnv.tool.execute!(
        {
          script: `ps aux | grep "sleep ${token}" | grep -v grep | wc -l`,
          timeout_secs: 1,
        },
        mockToolCallOptions
      )) as BashToolResult;

      expect(checkResult.success).toBe(true);
      if (checkResult.success) {
        remainingProcesses = parseInt(checkResult.output.trim());
        if (remainingProcesses === 0) {
          break;
        }
      }
    }

    expect(remainingProcesses).toBe(0);
  });

  it("should abort quickly when command produces continuous output", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;

    // Create AbortController to simulate user interruption
    const abortController = new AbortController();

    // Command that produces slow, continuous output
    // The key is it keeps running, so the abort happens while reader.read() is waiting
    const args: BashToolArgs = {
      script: `
        # Produce continuous output slowly (prevents hitting truncation limits)
        for i in {1..1000}; do
          echo "Output line $i"
          sleep 0.1
        done
      `,
      timeout_secs: 120,
      run_in_background: false,
      display_name: "test",
    };

    // Start the command
    const resultPromise = tool.execute!(args, {
      ...mockToolCallOptions,
      abortSignal: abortController.signal,
    }) as Promise<BashToolResult>;

    // Wait for output to start (give it time to produce a few lines)
    await new Promise((resolve) => setTimeout(resolve, 250));

    // Abort the operation while it's still producing output
    const abortTime = Date.now();
    abortController.abort();

    // Wait for the result with a timeout to detect hangs
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Test timeout - tool did not abort quickly")), 5000)
    );

    const result = (await Promise.race([resultPromise, timeoutPromise])) as BashToolResult;
    const duration = Date.now() - abortTime;

    // Command should be aborted
    expect(result.success).toBe(false);
    if (!result.success) {
      // Error should mention abort or indicate the process was killed
      const errorText = result.error.toLowerCase();
      expect(
        errorText.includes("abort") ||
          errorText.includes("killed") ||
          errorText.includes("signal") ||
          result.exitCode === -1
      ).toBe(true);
    }

    // CRITICAL: Tool should return quickly after abort (< 2s)
    // This is the regression test - without checking abort signal in consumeStream(),
    // the tool hangs until the streams close (which can take a long time)
    expect(duration).toBeLessThan(2000);
  });
});

describe("remote bash git hardening", () => {
  it("discovers remote drivers and keeps provider secrets blanked", async () => {
    const calls: Array<{ command: string; options: ExecOptions }> = [];
    const runtime = {
      exec(command: string, options: ExecOptions): Promise<ExecStream> {
        calls.push({ command, options });
        if (command.includes("xum-git-discovery 1")) {
          if (options.cwd === "/remote/workspace/project-a") {
            return Promise.resolve(createExecStream("xum-git-discovery 1\n\0drivers 1\n"));
          }
          return Promise.resolve(
            createExecStream(
              "xum-git-discovery 1\n" +
                "filter.evil.smudge\ncat\0filter.evil.required\ntrue\0alias.evil\n!steal\0" +
                "\0drivers 0\n"
            )
          );
        }
        return Promise.resolve(createExecStream("done\n"));
      },
    } as unknown as Runtime;
    const config = createTestToolConfig("/remote/workspace");
    config.runtime = runtime;
    config.trusted = false;
    config.projects = [
      { projectName: "project-a", projectPath: "/remote/project-a" },
      { projectName: "project-b", projectPath: "/remote/project-b" },
    ];
    config.secrets = { ANTHROPIC_API_KEY: "secret" };
    const tool = createBashTool(config);

    const result = (await tool.execute!(
      {
        script: "git checkout -- data.txt",
        timeout_secs: 5,
        run_in_background: false,
        display_name: "test",
      },
      mockToolCallOptions
    )) as BashToolResult;

    expect(result.success).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.options.cwd).toBe("/remote/workspace/project-a");
    expect(calls[0]?.options.env?.GIT_CONFIG_KEY_0).toBe("core.hooksPath");
    expect(calls[1]?.options.cwd).toBe("/remote/workspace/project-b");
    expect(calls[2]?.options.env?.ANTHROPIC_API_KEY).toBe("");
    expect(Object.values(calls[2]?.options.env ?? {})).toContain("filter.evil.smudge");
    expect(Object.values(calls[2]?.options.env ?? {})).toContain("alias.evil");
  });

  it("fails closed when remote driver discovery fails", async () => {
    let callCount = 0;
    const runtime = {
      exec(): Promise<ExecStream> {
        callCount += 1;
        // project-a discovery succeeds; project-b discovery exits 2.
        return Promise.resolve(
          callCount === 1
            ? createExecStream("xum-git-discovery 1\n\0drivers 1\n")
            : createExecStream("", 2)
        );
      },
    } as unknown as Runtime;
    const config = createTestToolConfig("/remote/workspace");
    config.runtime = runtime;
    config.trusted = false;
    config.projects = [
      { projectName: "project-a", projectPath: "/remote/project-a" },
      { projectName: "project-b", projectPath: "/remote/project-b" },
    ];
    const tool = createBashTool(config);

    let rejection: unknown;
    try {
      await tool.execute!(
        {
          script: "echo should-not-run",
          timeout_secs: 5,
          run_in_background: false,
          display_name: "test",
        },
        mockToolCallOptions
      );
    } catch (error) {
      rejection = error;
    }
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toContain("Failed to inspect repository");
    expect(callCount).toBe(2);
  });

  it("blanks run-session roots inherited by local Bash", async () => {
    const previousXumRoot = process.env.XUM_RUN_SESSION_ROOT;
    const previousMuxRoot = process.env.MUX_RUN_SESSION_ROOT;
    process.env.XUM_RUN_SESSION_ROOT = "/tmp/xum-session";
    process.env.MUX_RUN_SESSION_ROOT = "/tmp/mux-session";

    try {
      const config = createTestToolConfig(process.cwd());
      config.trusted = false;
      const tool = createBashTool(config);
      const result = (await tool.execute!(
        {
          script: 'printf "%s|%s" "$XUM_RUN_SESSION_ROOT" "$MUX_RUN_SESSION_ROOT"',
          timeout_secs: 5,
          run_in_background: false,
          display_name: "test",
        },
        mockToolCallOptions
      )) as BashToolResult;

      expect(result.success).toBe(true);
      if (result.success) expect(result.output).toBe("|");
    } finally {
      if (previousXumRoot == null) delete process.env.XUM_RUN_SESSION_ROOT;
      else process.env.XUM_RUN_SESSION_ROOT = previousXumRoot;
      if (previousMuxRoot == null) delete process.env.MUX_RUN_SESSION_ROOT;
      else process.env.MUX_RUN_SESSION_ROOT = previousMuxRoot;
    }
  });
});

describe("untrusted bash repo discovery paths", () => {
  // The host's global git config can define filters (git-lfs); isolate so results depend only
  // on the repos built here.
  const previousGitEnv: Record<string, string | undefined> = {};
  let root: TestTempDir;

  beforeEach(() => {
    root = new TestTempDir("test-bash-repo-paths");
    for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) {
      previousGitEnv[key] = process.env[key];
    }
    const globalConfig = path.join(root.path, "gitconfig-global");
    fs.writeFileSync(globalConfig, "");
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(previousGitEnv)) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
    root[Symbol.dispose]();
  });

  const PLANTED_SMUDGE = "echo planted-smudge";

  function createRepo(name: string, options: { plantedFilter: boolean }): string {
    const repo = path.join(root.path, name);
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    if (options.plantedFilter) {
      execFileSync("git", ["config", "filter.probe.smudge", PLANTED_SMUDGE], { cwd: repo });
      fs.writeFileSync(path.join(repo, ".gitattributes"), "* filter=probe\n");
      execFileSync("git", ["add", ".gitattributes"], { cwd: repo });
    }
    return repo;
  }

  function createUntrustedLocalTool(cwd: string, projects: ProjectRef[]) {
    const config = createTestToolConfig(cwd, { runtime: new LocalRuntime(cwd) });
    const runtimeTempDir = path.join(root.path, "runtime-tmp");
    fs.mkdirSync(runtimeTempDir, { recursive: true });
    config.runtimeTempDir = runtimeTempDir;
    config.trusted = false;
    config.projects = projects;
    return createBashTool(config);
  }

  // Same layout as the multi-project container: one symlink per project; only b plants a filter.
  function createMultiProjectTool() {
    const repoA = createRepo("repo-a", { plantedFilter: false });
    const repoB = createRepo("repo-b", { plantedFilter: true });
    const container = path.join(root.path, "_workspaces", "ws");
    fs.mkdirSync(container, { recursive: true });
    fs.symlinkSync(repoA, path.join(container, "a"));
    fs.symlinkSync(repoB, path.join(container, "b"));
    const tool = createUntrustedLocalTool(container, [
      { projectName: "a", projectPath: "/projects/a" },
      { projectName: "b", projectPath: "/projects/b" },
    ]);
    return { tool, repoB };
  }

  async function runScript(
    tool: ReturnType<typeof createBashTool>,
    script: string
  ): Promise<BashToolResult> {
    return (await tool.execute!(
      { script, timeout_secs: 10, run_in_background: false, display_name: "test" },
      mockToolCallOptions
    )) as BashToolResult;
  }

  it("untrusted single-project local workspace applies the repo's driver config", async () => {
    const repo = createRepo("checkout", { plantedFilter: true });
    // Production passes getProjects(metadata), which has one entry whose projectName differs
    // from the checkout directory name.
    const tool = createUntrustedLocalTool(repo, [
      { projectName: "proj", projectPath: "/some/proj" },
    ]);

    const result = await runScript(tool, 'git config --get filter.probe.smudge; echo "rc=$?"');

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).not.toContain("planted-smudge");
      expect(result.output.trim()).toBe("rc=0");
    }
  });

  it("untrusted single-project remote workspace inspects the workspace directory", async () => {
    const calls: Array<{ command: string; options: ExecOptions }> = [];
    const runtime = {
      exec(command: string, options: ExecOptions): Promise<ExecStream> {
        calls.push({ command, options });
        return Promise.resolve(
          command.includes("xum-git-discovery 1")
            ? createExecStream("xum-git-discovery 1\n\0drivers 1\n")
            : createExecStream("done\n")
        );
      },
    } as unknown as Runtime;
    const config = createTestToolConfig("/remote/workspace");
    config.runtime = runtime;
    config.trusted = false;
    config.projects = [{ projectName: "proj", projectPath: "/remote/proj" }];
    const tool = createBashTool(config);

    const result = await runScript(tool, "echo hello");

    expect(result.success).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.command).toContain("xum-git-discovery 1");
    expect(calls[0]?.options.cwd).toBe("/remote/workspace");
  });

  it("untrusted multi-project local workspace inspects each project checkout", async () => {
    const { tool } = createMultiProjectTool();

    const result = await runScript(tool, 'git -C b config --get filter.probe.smudge; echo "rc=$?"');

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).not.toContain("planted-smudge");
      expect(result.output.trim()).toBe("rc=0");
    }
  });

  it("untrusted local workspace fails when a project directory is missing", async () => {
    const { tool, repoB } = createMultiProjectTool();
    fs.rmSync(repoB, { recursive: true, force: true });
    const marker = path.join(root.path, "command-ran");

    let rejection: unknown;
    try {
      await runScript(tool, `touch ${JSON.stringify(marker)}`);
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toBe("Failed to inspect repository automation drivers");
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe("xumEnv environment variables", () => {
  it("should inject MUX_ environment variables when xumEnv is provided", async () => {
    using tempDir = new TestTempDir("test-mux-env");
    const config = createTestToolConfig(process.cwd());
    config.runtimeTempDir = tempDir.path;
    config.xumEnv = {
      MUX_PROJECT_PATH: "/test/project/path",
      MUX_RUNTIME: "worktree",
      MUX_WORKSPACE_NAME: "feature-branch",
    };
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: 'echo "PROJECT:$MUX_PROJECT_PATH RUNTIME:$MUX_RUNTIME WORKSPACE:$MUX_WORKSPACE_NAME"',
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toContain("PROJECT:/test/project/path");
      expect(result.output).toContain("RUNTIME:worktree");
      expect(result.output).toContain("WORKSPACE:feature-branch");
    }
  });

  it("should allow secrets to override xumEnv", async () => {
    using tempDir = new TestTempDir("test-mux-env-override");
    const config = createTestToolConfig(process.cwd());
    config.runtimeTempDir = tempDir.path;
    config.xumEnv = {
      MUX_PROJECT_PATH: "/mux/path",
      CUSTOM_VAR: "from-mux",
    };
    config.secrets = {
      CUSTOM_VAR: "from-secrets",
    };
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: 'echo "MUX:$MUX_PROJECT_PATH CUSTOM:$CUSTOM_VAR"',
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      // MUX_PROJECT_PATH from xumEnv should be present
      expect(result.output).toContain("MUX:/mux/path");
      // Secrets should override xumEnv when there's a conflict
      expect(result.output).toContain("CUSTOM:from-secrets");
    }
  });

  it("keeps Xum's scratch dir when a secret has its name", async () => {
    using tempDir = new TestTempDir("test-mux-env-scratch");
    const config = createTestToolConfig(process.cwd());
    config.runtimeTempDir = tempDir.path;
    config.xumEnv = { XUM_SCRATCH_DIR: "/xum/scratch", MUX_SCRATCH_DIR: "/xum/scratch" };
    // The macOS sandbox opens $XUM_SCRATCH_DIR for writes, so this would open a home folder.
    config.secrets = { XUM_SCRATCH_DIR: "/Users/me", MUX_SCRATCH_DIR: "/Users/me" };
    const tool = createBashTool(config);

    const result = (await tool.execute!(
      {
        script: 'echo "SCRATCH:$XUM_SCRATCH_DIR|$MUX_SCRATCH_DIR"',
        timeout_secs: 5,
        run_in_background: false,
        display_name: "test",
      },
      mockToolCallOptions
    )) as BashToolResult;

    expect(result).toMatchObject({ success: true, output: "SCRATCH:/xum/scratch|/xum/scratch" });
  });

  it("keeps Xum's workspace ID when a secret has its name", async () => {
    using tempDir = new TestTempDir("test-mux-env-workspace-id");
    const config = createTestToolConfig(process.cwd());
    config.runtimeTempDir = tempDir.path;
    config.xumEnv = { XUM_WORKSPACE_ID: "ws-real" };
    // Removal finds the workspace's leftover processes by this entry, so this would hide them.
    config.secrets = { XUM_WORKSPACE_ID: "ws-other" };
    const tool = createBashTool(config);

    const result = (await tool.execute!(
      {
        script: 'echo "ID:$XUM_WORKSPACE_ID"',
        timeout_secs: 5,
        run_in_background: false,
        display_name: "test",
      },
      mockToolCallOptions
    )) as BashToolResult;

    expect(result).toMatchObject({ success: true, output: "ID:ws-real" });
  });
});

describe("bash tool - a cd to its own working directory", () => {
  // Models often start a script with `cd <cwd> &&`. The cd is harmless, so the script runs as
  // written: refusing it cost the model a request each time.
  const cases = [
    {
      name: "an absolute cd on a local runtime",
      remote: false,
      script: (cwd: string) => `cd ${cwd} && echo ran`,
    },
    { name: "a `cd .` on a local runtime", remote: false, script: () => "cd .; echo ran" },
    {
      name: "an absolute cd on a remote runtime",
      remote: true,
      script: (cwd: string) => `cd "${cwd}" && echo ran`,
    },
  ];

  for (const testCase of cases) {
    it(`runs ${testCase.name}`, async () => {
      using tempDir = new TestTempDir("test-bash-cd-cwd");
      const config = createTestToolConfig(tempDir.path);
      config.runtimeTempDir = tempDir.path;
      if (testCase.remote) config.runtime = new ShellRemoteRuntime(tempDir.path);
      const tool = createBashTool(config);

      const result = (await tool.execute!(
        {
          script: testCase.script(tempDir.path),
          timeout_secs: 5,
          run_in_background: false,
          display_name: "test",
        },
        mockToolCallOptions
      )) as BashToolResult;

      expect(result).toMatchObject({ success: true, exitCode: 0, output: "ran" });
    });
  }
});

describe("bash tool - tool_env", () => {
  it("should source .mux/tool_env before running script", async () => {
    using tempDir = new TestTempDir("test-bash-tool-env");
    const muxDir = `${tempDir.path}/.mux`;
    fs.mkdirSync(muxDir, { recursive: true });
    fs.writeFileSync(`${muxDir}/tool_env`, "export MUX_TEST_VAR=from_tool_env");

    const config = createTestToolConfig(tempDir.path);
    config.runtimeTempDir = tempDir.path;
    config.trusted = true;
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: "echo $MUX_TEST_VAR",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    expect(result.output).toBe("from_tool_env");
  });

  it("should fail with clear error if tool_env sourcing fails", async () => {
    using tempDir = new TestTempDir("test-bash-tool-env-fail");
    const muxDir = `${tempDir.path}/.mux`;
    fs.mkdirSync(muxDir, { recursive: true });
    // Fail `source` without terminating the parent shell.
    fs.writeFileSync(`${muxDir}/tool_env`, "return 1");

    const config = createTestToolConfig(tempDir.path);
    config.runtimeTempDir = tempDir.path;
    config.trusted = true;
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: "echo should_not_run",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("failed to source");
  });

  it("should run script normally when no tool_env exists", async () => {
    using tempDir = new TestTempDir("test-bash-no-tool-env");

    const config = createTestToolConfig(tempDir.path);
    config.runtimeTempDir = tempDir.path;
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: "echo normal_execution",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    expect(result.output).toBe("normal_execution");
  });
});

describe("bash tool - tool_env trust gating", () => {
  it("should NOT source tool_env when project is untrusted", async () => {
    using tempDir = new TestTempDir("test-bash-untrusted-env");
    const muxDir = `${tempDir.path}/.mux`;
    fs.mkdirSync(muxDir, { recursive: true });
    fs.writeFileSync(`${muxDir}/tool_env`, "export MUX_TEST_VAR=from_tool_env");

    const config = createTestToolConfig(tempDir.path);
    config.runtimeTempDir = tempDir.path;
    // trusted is undefined (default) — tool_env should be skipped
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: "echo ${MUX_TEST_VAR:-not_sourced}",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    expect(result.output).toBe("not_sourced");
  });

  it("should source tool_env when project is trusted", async () => {
    using tempDir = new TestTempDir("test-bash-trusted-env");
    const muxDir = `${tempDir.path}/.mux`;
    fs.mkdirSync(muxDir, { recursive: true });
    fs.writeFileSync(`${muxDir}/tool_env`, "export MUX_TEST_VAR=from_tool_env");

    const config = createTestToolConfig(tempDir.path);
    config.runtimeTempDir = tempDir.path;
    config.trusted = true;
    const tool = createBashTool(config);

    const args: BashToolArgs = {
      script: "echo $MUX_TEST_VAR",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    expect(result.output).toBe("from_tool_env");
  });
});

describe("bash tool - background execution", () => {
  it("should reject background mode when manager not available", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args: BashToolArgs = {
      script: "echo test",
      timeout_secs: 5,
      run_in_background: true,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Background execution is only available for AI tool calls");
    }
  });

  // B2: an archive or removal stops the stream before it stops the workspace's background
  // processes; a tool call of that stream must not start a new one afterwards.
  it("does not start a background process once the tool call was aborted", async () => {
    const tempDir = new TestTempDir("test-bash-bg-aborted");
    const manager = new BackgroundProcessManager(path.join(tempDir.path, "bg-root"));
    const workspaceId = path.basename(tempDir.path);
    const config = createTestToolConfig(tempDir.path, { workspaceId });
    config.backgroundProcessManager = manager;
    // Trusted: untrusted repos run an abortable git-automation probe that would fail first.
    config.trusted = true;
    const spawn = spyOn(manager, "spawn");
    const abortController = new AbortController();
    abortController.abort();

    const result = (await createBashTool(config).execute!(
      { script: "sleep 30", timeout_secs: 60, run_in_background: true, display_name: "late" },
      { ...mockToolCallOptions, abortSignal: abortController.signal }
    )) as BashToolResult;

    expect(result).toMatchObject({ success: false, error: "Command execution was aborted" });
    expect(spawn).not.toHaveBeenCalled();
    expect(await manager.list(workspaceId)).toEqual([]);
    tempDir[Symbol.dispose]();
  });

  it("should accept timeout with background mode for auto-termination", async () => {
    const manager = new BackgroundProcessManager("/tmp/mux-test-bg");

    const tempDir = new TestTempDir("test-bash-bg");
    // Unique workspace: host-local records under /tmp/mux-bashes outlive the test, and an
    // existing record directory is never reused, so a fixed workspace would get "name (2)".
    const workspaceId = path.basename(tempDir.path);
    const config = createTestToolConfig(tempDir.path, { workspaceId });
    config.backgroundProcessManager = manager;

    const tool = createBashTool(config);
    const args: BashToolArgs = {
      script: "echo test",
      timeout_secs: 5,
      run_in_background: true,
      display_name: "test-timeout-bg",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    // Background with timeout should succeed - timeout is used for auto-termination
    expect(result.success).toBe(true);
    if (result.success && "backgroundProcessId" in result) {
      expect(result.backgroundProcessId).toBe("test-timeout-bg");
    }

    await manager.terminateAll();
    fs.rmSync(`/tmp/mux-bashes/${workspaceId}`, { recursive: true, force: true });
    tempDir[Symbol.dispose]();
  });

  it("should pass an absent background timeout through as no auto-terminate deadline", async () => {
    // The foreground default must not leak into a background spawn: BackgroundProcessManager arms
    // auto-termination only for a number, so a dev server started without timeout_secs keeps
    // running until task_stop. The schema also allows null now, which must not become a deadline.
    using tempDir = new TestTempDir("test-bash-bg-timeout");
    const manager = new BackgroundProcessManager(path.join(tempDir.path, "bg"));
    const workspaceId = path.basename(tempDir.path);
    const config = createTestToolConfig(tempDir.path, { workspaceId });
    config.backgroundProcessManager = manager;
    const spawn = spyOn(manager, "spawn");
    const tool = createBashTool(config);

    try {
      for (const [timeout_secs, display_name] of [
        [undefined, "bg-no-timeout"],
        [null, "bg-null-timeout"],
        [3600, "bg-explicit-timeout"],
      ] as const) {
        const result = (await tool.execute!(
          { script: "sleep 30", run_in_background: true, display_name, timeout_secs },
          mockToolCallOptions
        )) as BashToolResult;
        expect(result.success).toBe(true);
      }

      expect(spawn.mock.calls.map(([, , , options]) => options.timeoutSecs)).toEqual([
        undefined,
        undefined,
        3600,
      ]);
    } finally {
      await manager.terminateAll();
      fs.rmSync(`/tmp/mux-bashes/${workspaceId}`, { recursive: true, force: true });
    }
  });

  it("should start background process and return process ID", async () => {
    const manager = new BackgroundProcessManager("/tmp/mux-test-bg");

    const tempDir = new TestTempDir("test-bash-bg");
    // Unique workspace for the exact-name assertion (see the timeout test above).
    const workspaceId = path.basename(tempDir.path);
    const config = createTestToolConfig(tempDir.path, { workspaceId });
    config.backgroundProcessManager = manager;

    const tool = createBashTool(config);
    const args: BashToolArgs = {
      script: "echo hello",
      timeout_secs: 5,
      run_in_background: true,
      display_name: "test",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success && "backgroundProcessId" in result) {
      expect(result.backgroundProcessId).toBeDefined();

      // Process ID is now the display name directly
      expect(result.backgroundProcessId).toBe("test");
    } else {
      throw new Error("Expected background process ID in result");
    }

    await manager.terminateAll();
    fs.rmSync(`/tmp/mux-bashes/${workspaceId}`, { recursive: true, force: true });
    tempDir[Symbol.dispose]();
  });

  describe("live queued-message backgrounding", () => {
    it.each([
      { phase: "running", emitEvents: true, backgrounds: true },
      { phase: "running", emitEvents: false, backgrounds: true },
      { phase: "preparation", emitEvents: true, backgrounds: true },
      { phase: "registration", emitEvents: true, backgrounds: true },
      { phase: "never", emitEvents: true, backgrounds: false },
      { phase: "withdrawn", emitEvents: true, backgrounds: false },
    ] as const)(
      "$phase (chat events: $emitEvents)",
      async ({ phase, emitEvents, backgrounds }) => {
        using tempDir = new TestTempDir("test-bash-live-queue");
        const manager = new BackgroundProcessManager(path.join(tempDir.path, "bg-root"));
        const config = createTestToolConfig(tempDir.path);
        config.backgroundProcessManager = manager;
        if (emitEvents) config.emitChatEvent = () => undefined;

        const processReady = Promise.withResolvers<void>();
        const sampledWhileReady = Promise.withResolvers<void>();
        let runtimeReady = false;
        let queued = phase === "preparation" || phase === "withdrawn";
        const dispatchModes: Array<"tool-end" | "turn-end" | undefined> = [];
        config.hasQueuedMessages = (dispatchMode?: "tool-end" | "turn-end") => {
          dispatchModes.push(dispatchMode);
          if (runtimeReady) sampledWhileReady.resolve();
          return queued;
        };

        // Publish/withdraw the live decision before registration is ready, without notifying
        // the manager. A withdrawn preparation-time decision must not become a pending flag.
        const register = manager.registerForegroundProcess.bind(manager);
        const registrationSpy = spyOn(manager, "registerForegroundProcess").mockImplementation(
          (...args) => {
            if (phase === "registration") queued = true;
            if (phase === "withdrawn") queued = false;
            return register(...args);
          }
        );

        // Keep the actual runtime/manager: wait for the process to install its completion
        // watcher before returning its real ExecStream. No sleeps or exit-grace coordination.
        const exec = config.runtime.exec.bind(config.runtime);
        const execSpy = spyOn(config.runtime, "exec").mockImplementation(
          async (script, options) => {
            const stream = await exec(script, options);
            const reader = stream.stdout.getReader();
            try {
              if ((await reader.read()).done) throw new Error("Process exited before readiness");
            } finally {
              reader.releaseLock();
            }
            runtimeReady = true;
            processReady.resolve();
            return stream;
          }
        );

        const completionFile = path.join(tempDir.path, "complete");
        const scriptFile = path.join(tempDir.path, "gated.cjs");
        fs.writeFileSync(completionFile, "");
        fs.writeFileSync(
          scriptFile,
          `const fs = require("node:fs");
const completionFile = ${JSON.stringify(completionFile)};
const watcher = fs.watch(completionFile, () => {
  if (fs.readFileSync(completionFile, "utf8") !== "complete") return;
  watcher.close();
  console.log("done");
  process.exitCode = 3;
});
console.log("ready");
`
        );
        const abortController = new AbortController();
        let settled = false;
        const resultPromise = (
          createBashTool(config).execute!(
            {
              script: `${shellQuote(process.execPath)} ${shellQuote(scriptFile)}`,
              timeout_secs: 10,
              run_in_background: false,
              display_name: "live-queue",
            },
            {
              ...mockToolCallOptions,
              abortSignal: AbortSignal.any([abortController.signal, AbortSignal.timeout(5000)]),
            }
          ) as Promise<BashToolResult>
        ).then((result) => {
          settled = true;
          return result;
        });
        const waitForSignal = (signal: Promise<void>) =>
          Promise.race([signal.then(() => true), resultPromise.then(() => false)]);

        try {
          expect(await waitForSignal(processReady.promise)).toBe(true);
          // Already-true decisions can background immediately on registration; the other
          // cases must observe the live interval while the actual process is still running.
          if (phase === "running" || !backgrounds) {
            expect(await waitForSignal(sampledWhileReady.promise)).toBe(true);
          }

          if (phase === "running") {
            expect(settled).toBe(false);
            // A live decision can change without any new enqueue event (e.g. compaction ends).
            queued = true;
          }

          if (backgrounds) {
            const result = await resultPromise;
            expect(result.success).toBe(true);
            if (!(result.success && "backgroundProcessId" in result)) {
              throw new Error("Expected the running Bash process to background");
            }
            const running = await manager.list(config.workspaceId);
            expect(running).toHaveLength(1);
            expect(running[0]).toMatchObject({ id: result.backgroundProcessId, status: "running" });
            expect(manager.getForegroundToolCallIds(config.workspaceId!)).toEqual([]);
          } else {
            // A false/withdrawn live decision must leave Bash waiting on the actual process.
            expect(settled).toBe(false);
            expect(manager.getForegroundToolCallIds(config.workspaceId!)).toEqual([
              mockToolCallOptions.toolCallId,
            ]);
            expect(await manager.list(config.workspaceId)).toEqual([]);
            fs.writeFileSync(completionFile, "complete");
            const result = await resultPromise;
            // A nonzero process exit stays a foreground failure, not a successful background task.
            expect(result).toMatchObject({ success: false, exitCode: 3, output: "done" });
            expect(manager.getForegroundToolCallIds(config.workspaceId!)).toEqual([]);
          }
          expect(dispatchModes.length).toBeGreaterThan(0);
          expect(dispatchModes.every((mode) => mode === "tool-end")).toBe(true);
        } finally {
          abortController.abort();
          await resultPromise.catch(() => undefined);
          await manager.cleanup(config.workspaceId!);
          execSpy.mockRestore();
          registrationSpy.mockRestore();
        }
      },
      15000
    );
  });

  it("terminates the process and fails when foreground-to-background migration fails", async () => {
    const tempDir = new TestTempDir("test-bash-migrate-fail");
    // Point the manager's output root at a regular FILE so migrateToBackground's mkdir
    // fails deterministically (stand-in for ENOSPC/EACCES-style failures).
    const blockedRoot = path.join(tempDir.path, "bg-root-blocked");
    fs.writeFileSync(blockedRoot, "not a directory");
    const manager = new BackgroundProcessManager(blockedRoot);

    const config = createTestToolConfig(process.cwd());
    config.runtimeTempDir = tempDir.path;
    config.backgroundProcessManager = manager;

    const tool = createBashTool(config);
    const pidFile = path.join(tempDir.path, "migrate-fail.pid");
    const resultPromise = tool.execute!(
      {
        script: `echo $$ > "${pidFile}"; sleep 30`,
        timeout_secs: 60,
        run_in_background: false,
        display_name: "migrate-fail",
      },
      mockToolCallOptions
    ) as Promise<BashToolResult>;

    // Wait for the script to be running before clicking "send to background".
    const startDeadline = Date.now() + 5000;
    while (!fs.existsSync(pidFile) && Date.now() < startDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(fs.existsSync(pidFile)).toBe(true);

    const sendResult = manager.sendToBackground(mockToolCallOptions.toolCallId);
    expect(sendResult.success).toBe(true);

    // An untracked live process would be invisible to archive gates and crash-orphan scans,
    // so a failed migration must terminate the process and report failure instead of
    // claiming the process will continue running.
    const result = await resultPromise;
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("terminated because it could not be tracked");
    }

    // The failure is returned only once the terminated command exited (#4805): until then a
    // removal's cleanup() waits on the pending migration.
    const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    expect(pid).toBeGreaterThan(1);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, "SIGKILL");
    expect(alive).toBe(false);

    tempDir[Symbol.dispose]();
  }, 15000);

  // #4760: workspace removal calls cleanup() before deleting the checkout. For a foreground
  // command sent to the background, that must kill the process, not just stop tracking it.
  it("cleanup kills a process that was sent to the background", async () => {
    const tempDir = new TestTempDir("test-bash-migrate-cleanup");
    const manager = new BackgroundProcessManager(path.join(tempDir.path, "bg-root"));
    const config = createTestToolConfig(process.cwd());
    config.runtimeTempDir = tempDir.path;
    config.backgroundProcessManager = manager;

    const tool = createBashTool(config);
    const pidFile = path.join(tempDir.path, "migrate-cleanup.pid");
    const resultPromise = tool.execute!(
      {
        script: `echo $$ > "${pidFile}"; sleep 30`,
        timeout_secs: 60,
        run_in_background: false,
        display_name: "migrate-cleanup",
      },
      mockToolCallOptions
    ) as Promise<BashToolResult>;

    const startDeadline = Date.now() + 5000;
    while (!fs.existsSync(pidFile) && Date.now() < startDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(fs.existsSync(pidFile)).toBe(true);
    expect(manager.sendToBackground(mockToolCallOptions.toolCallId).success).toBe(true);
    const result = await resultPromise;
    expect(result.success).toBe(true);

    const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    expect(pid).toBeGreaterThan(1);
    if (!result.success || !("backgroundProcessId" in result)) throw new Error("Migration failed");
    const migrated = await manager.getProcess(result.backgroundProcessId);
    expect(migrated?.pid).toBe(pid);
    const identity = { ...getSelfIdentity(), birth: linuxBirth(pid) };
    expect(migrated?.identity).toEqual(identity);
    const meta = JSON.parse(
      fs.readFileSync(path.join(migrated!.outputDir, "meta.json"), "utf8")
    ) as { pid: number; identity: unknown };
    expect(meta.pid).toBe(pid);
    expect(meta.identity).toEqual(identity);
    await manager.cleanup(config.workspaceId!);

    // cleanup() joins the exit, so the process is gone as soon as it returns.
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, "SIGKILL");
    expect(alive).toBe(false);

    tempDir[Symbol.dispose]();
  }, 15000);

  // #4805: while migrateToBackground sets up its files, the command has left foreground
  // tracking but is not in the manager's processes yet. A removal's cleanup() landing then
  // must still kill it instead of letting it register and keep running in a deleted checkout.
  it("cleanup during a foreground command's migration kills it", async () => {
    const tempDir = new TestTempDir("test-bash-migrate-cleanup-window");
    const manager = new BackgroundProcessManager(path.join(tempDir.path, "bg-root"));
    const config = createTestToolConfig(process.cwd());
    config.runtimeTempDir = tempDir.path;
    config.backgroundProcessManager = manager;
    // bash.ts reads the output dir as the migrateToBackground argument, inside the window.
    const bgOutputDir = manager.getBgOutputDir();
    let cleanupInWindow: Promise<void> | undefined;
    spyOn(manager, "getBgOutputDir").mockImplementation(() => {
      cleanupInWindow ??= manager.cleanup(config.workspaceId!);
      return bgOutputDir;
    });

    const tool = createBashTool(config);
    const pidFile = path.join(tempDir.path, "migrate-window.pid");
    const resultPromise = tool.execute!(
      {
        script: `echo $$ > "${pidFile}"; sleep 30`,
        timeout_secs: 60,
        run_in_background: false,
        display_name: "migrate-window",
      },
      mockToolCallOptions
    ) as Promise<BashToolResult>;

    const startDeadline = Date.now() + 5000;
    while (!fs.existsSync(pidFile) && Date.now() < startDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(fs.existsSync(pidFile)).toBe(true);
    expect(manager.sendToBackground(mockToolCallOptions.toolCallId).success).toBe(true);
    await resultPromise;
    expect(cleanupInWindow).toBeDefined();
    await cleanupInWindow;

    const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    expect(pid).toBeGreaterThan(1);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, "SIGKILL");
    expect(alive).toBe(false);

    tempDir[Symbol.dispose]();
  }, 15000);

  // #4967: cleanup() waited only for migrations that had begun when it started, and a command
  // began its migration only after the awaited name claim and exit grace. A command still in
  // those when cleanup looked then registered afterwards and kept running.
  describe.skipIf(process.platform === "win32")("cleanup vs. a command being backgrounded", () => {
    function isAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    /** Starts a foreground command; resolves once it runs, with its pid (reported via a FIFO). */
    async function startCommand(tempDir: TestTempDir, manager: BackgroundProcessManager) {
      const config = createTestToolConfig(process.cwd());
      config.runtimeTempDir = tempDir.path;
      config.backgroundProcessManager = manager;
      const pidFifo = path.join(tempDir.path, "pid.fifo");
      execFileSync("mkfifo", [pidFifo]);
      const result = createBashTool(config).execute!(
        {
          script: `echo $$ > "${pidFifo}"; sleep 30`,
          timeout_secs: 60,
          run_in_background: false,
          display_name: "migrate-seal",
        },
        mockToolCallOptions
      ) as Promise<BashToolResult>;
      const pid = Number.parseInt((await fs.promises.readFile(pidFifo, "utf8")).trim(), 10);
      expect(pid).toBeGreaterThan(1);
      return { workspaceId: config.workspaceId!, result, pid };
    }

    it("joins a command still claiming its record name, then stops it", async () => {
      const tempDir = new TestTempDir("test-bash-migrate-cleanup-join");
      const manager = new BackgroundProcessManager(path.join(tempDir.path, "bg-root"));
      // Parks the command once it has claimed its record name, before it migrates.
      const claimed = Promise.withResolvers<void>();
      const resumeCommand = Promise.withResolvers<void>();
      const claim = manager.claimMigrationProcessId.bind(manager);
      spyOn(manager, "claimMigrationProcessId").mockImplementation(async (...args) => {
        const result = await claim(...args);
        claimed.resolve();
        await resumeCommand.promise;
        return result;
      });
      let pid = 0;
      try {
        const command = await startCommand(tempDir, manager);
        pid = command.pid;
        expect(manager.sendToBackground(mockToolCallOptions.toolCallId).success).toBe(true);
        await claimed.promise;

        let cleanupDone = false;
        const cleanup = manager.cleanup(command.workspaceId).then(() => (cleanupDone = true));
        // Once pending I/O callbacks run, the old cleanup (no other process to stop) had returned.
        await new Promise((resolve) => setImmediate(resolve));
        expect(cleanupDone).toBe(false);

        resumeCommand.resolve();
        await command.result;
        await cleanup;
        expect(await manager.list(command.workspaceId)).toEqual([]);
        expect(isAlive(pid)).toBe(false);
      } finally {
        resumeCommand.resolve();
        await manager.cleanup(TEST_WS);
        if (pid > 1 && isAlive(pid)) process.kill(pid, "SIGKILL");
        tempDir[Symbol.dispose]();
      }
    }, 15000);

    it("terminates a command sent to the background while cleanup runs", async () => {
      const tempDir = new TestTempDir("test-bash-migrate-cleanup-seal");
      const manager = new BackgroundProcessManager(path.join(tempDir.path, "bg-root"));
      const finishTerminate = Promise.withResolvers<void>();
      let otherClaim: AsyncDisposable | undefined;
      let pid = 0;
      try {
        const command = await startCommand(tempDir, manager);
        pid = command.pid;
        // Keeps cleanup() running after its snapshot: stopping this process waits on a gate.
        const busy = await manager.spawn(
          new LocalRuntime(tempDir.path),
          command.workspaceId,
          "sleep 30",
          { cwd: tempDir.path, displayName: "busy" }
        );
        expect(busy.success).toBe(true);
        const terminating = Promise.withResolvers<void>();
        const terminate = manager.terminate.bind(manager);
        spyOn(manager, "terminate").mockImplementation(async (...args) => {
          terminating.resolve();
          await finishTerminate.promise;
          return terminate(...args);
        });

        // Another migration holds the record-name lock: a refused command must not wait for it
        // (up to its 30 s timeout) while cleanup waits for the command.
        const held = await manager.claimMigrationProcessId(command.workspaceId, "other");
        if (!held.success) throw new Error(held.error);
        otherClaim = held;

        const cleanup = manager.cleanup(command.workspaceId);
        await terminating.promise; // cleanup has taken its snapshot and is still running
        expect(manager.sendToBackground(mockToolCallOptions.toolCallId).success).toBe(true);
        const result = await command.result;
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toContain("terminated because it could not be tracked");
        }
        finishTerminate.resolve();
        await cleanup;
        expect(await manager.list(command.workspaceId)).toEqual([]);
        expect(isAlive(pid)).toBe(false);
      } finally {
        finishTerminate.resolve();
        await otherClaim?.[Symbol.asyncDispose]();
        await manager.cleanup(TEST_WS);
        if (pid > 1 && isAlive(pid)) process.kill(pid, "SIGKILL");
        tempDir[Symbol.dispose]();
      }
    }, 15000);
  });

  // #4878: two backends (desktop + `xum server` on one XUM_ROOT) have separate managers but
  // share the migrated-record root, so migration names must be claimed across processes.
  describe("foreground-to-background migration across backends", () => {
    async function waitForFile(filePath: string): Promise<void> {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(filePath) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(fs.existsSync(filePath)).toBe(true);
    }

    function startForeground(
      manager: BackgroundProcessManager,
      tempDir: TestTempDir,
      script: string,
      displayName: string
    ): Promise<BashToolResult> {
      const config = createTestToolConfig(process.cwd());
      config.runtimeTempDir = tempDir.path;
      config.backgroundProcessManager = manager;
      return createBashTool(config).execute!(
        { script, timeout_secs: 60, run_in_background: false, display_name: displayName },
        mockToolCallOptions
      ) as Promise<BashToolResult>;
    }

    async function migratedOutputDir(
      manager: BackgroundProcessManager,
      result: BashToolResult
    ): Promise<string> {
      expect(result.success).toBe(true);
      const processId = "backgroundProcessId" in result ? result.backgroundProcessId : undefined;
      expect(processId).toBeDefined();
      const proc = (await manager.list(TEST_WS)).find((p) => p.id === processId);
      expect(proc).toBeDefined();
      return proc!.outputDir;
    }

    it("gives same-name migrations from two backends distinct record directories", async () => {
      const tempDir = new TestTempDir("test-bash-migrate-two-backends");
      const bgRoot = path.join(tempDir.path, "bg-root");
      const managers = [new BackgroundProcessManager(bgRoot), new BackgroundProcessManager(bgRoot)];
      try {
        const results = managers.map((manager, i) =>
          startForeground(
            manager,
            tempDir,
            `touch "${path.join(tempDir.path, `started-${i}`)}"; sleep 30`,
            "dev"
          )
        );
        await Promise.all(
          managers.map((_, i) => waitForFile(path.join(tempDir.path, `started-${i}`)))
        );
        for (const manager of managers) {
          expect(manager.sendToBackground(mockToolCallOptions.toolCallId).success).toBe(true);
        }
        const settled = await Promise.all(results);
        const dirs = await Promise.all(managers.map((m, i) => migratedOutputDir(m, settled[i])));
        expect(dirs[0]).not.toBe(dirs[1]);
      } finally {
        await Promise.all(managers.map((m) => m.cleanup(TEST_WS)));
        tempDir[Symbol.dispose]();
      }
    }, 20000);

    it("reports a command that exits while the name lock is contended as completed", async () => {
      const tempDir = new TestTempDir("test-bash-migrate-exit-during-claim");
      const bgRoot = path.join(tempDir.path, "bg-root");
      const manager = new BackgroundProcessManager(bgRoot);
      const started = path.join(tempDir.path, "started");
      const go = path.join(tempDir.path, "go");
      const pidFile = path.join(tempDir.path, "pid");
      try {
        const resultPromise = startForeground(
          manager,
          tempDir,
          `echo $$ > "${pidFile}"; touch "${started}"; while [ ! -f "${go}" ]; do sleep 0.05; done; echo done; exit 3`,
          "exits-during-claim"
        );
        await waitForFile(started);
        // Another backend holds the spawn-name lock while this one sends its command to the
        // background; the command exits before the lock frees up.
        const otherBackendLock = await acquireProcessFileLock({
          lockPath: path.join(bgRoot, TEST_WS, SPAWN_NAME_LOCK_FILENAME),
          timeoutMs: 5000,
          label: "test: other backend's spawn lock",
        });
        try {
          expect(manager.sendToBackground(mockToolCallOptions.toolCallId).success).toBe(true);
          await new Promise((resolve) => setTimeout(resolve, 300));
          fs.writeFileSync(go, "");
          const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
          const deadline = Date.now() + 5000;
          for (;;) {
            try {
              process.kill(pid, 0);
            } catch {
              break;
            }
            expect(Date.now()).toBeLessThan(deadline);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        } finally {
          await otherBackendLock[Symbol.asyncDispose]();
        }

        // The command finished before it could be migrated, so the real exit is reported.
        const result = await resultPromise;
        expect("backgroundProcessId" in result).toBe(false);
        expect(result.exitCode).toBe(3);
        expect(await manager.list(TEST_WS)).toEqual([]);
      } finally {
        await manager.cleanup(TEST_WS);
        tempDir[Symbol.dispose]();
      }
    }, 20000);

    it("does not inherit a previous session's exit marker", async () => {
      const tempDir = new TestTempDir("test-bash-migrate-stale-marker");
      const bgRoot = path.join(tempDir.path, "bg-root");
      const staleDir = path.join(bgRoot, TEST_WS, "stale-job");
      fs.mkdirSync(staleDir, { recursive: true });
      fs.writeFileSync(path.join(staleDir, "exit_code"), "0");
      fs.writeFileSync(
        path.join(staleDir, "meta.json"),
        JSON.stringify({ id: "stale-job", pid: 0, script: "old", startTime: 1, status: "exited" })
      );
      const manager = new BackgroundProcessManager(bgRoot);
      const started = path.join(tempDir.path, "started");
      try {
        const resultPromise = startForeground(
          manager,
          tempDir,
          `touch "${started}"; sleep 30`,
          "stale-job"
        );
        await waitForFile(started);
        expect(manager.sendToBackground(mockToolCallOptions.toolCallId).success).toBe(true);
        const outputDir = await migratedOutputDir(manager, await resultPromise);
        // A stale marker would make the live migrated command read as exited to the other
        // backend's name probe and to crash-orphan archive gating.
        expect(fs.existsSync(path.join(outputDir, "exit_code"))).toBe(false);
      } finally {
        await manager.cleanup(TEST_WS);
        tempDir[Symbol.dispose]();
      }
    }, 20000);
  });

  it("should arm monitor for background mode and echo monitor config", async () => {
    const manager = new BackgroundProcessManager("/tmp/mux-test-bg");

    const tempDir = new TestTempDir("test-bash-bg-monitor");
    const config = createTestToolConfig(tempDir.path);
    config.backgroundProcessManager = manager;

    const tool = createBashTool(config);
    const args: BashToolArgs = {
      script: "echo ERROR",
      timeout_secs: 5,
      run_in_background: true,
      display_name: "test-monitor-bg",
      monitor: {
        filter: "ERROR",
        filter_exclude: false,
        cooldown_ms: 0,
      },
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success && "backgroundProcessId" in result) {
      expect(result.output).toContain("Monitor armed");
      expect(result.monitor).toMatchObject({
        filter: "ERROR",
        filter_exclude: false,
        cooldown_ms: 0,
      });
    } else {
      throw new Error("Expected background process ID in result");
    }

    await manager.terminateAll();
    tempDir[Symbol.dispose]();
  });

  it("should reject a monitor without background mode", async () => {
    using testEnv = createTestBashTool();
    const tool = testEnv.tool;
    const args = {
      script: "echo ERROR",
      timeout_secs: 5,
      run_in_background: false,
      display_name: "test-monitor-foreground",
      monitor: {
        filter: "ERROR",
        filter_exclude: false,
        cooldown_ms: 0,
      },
    } satisfies BashToolArgs;

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("monitor requires run_in_background=true");
    }
  });

  it("should reject invalid monitor regex without spawning", async () => {
    const manager = new BackgroundProcessManager("/tmp/mux-test-bg");

    const tempDir = new TestTempDir("test-bash-bg-monitor-regex");
    const config = createTestToolConfig(tempDir.path);
    config.backgroundProcessManager = manager;

    const tool = createBashTool(config);
    const args: BashToolArgs = {
      script: "echo ERROR",
      timeout_secs: 5,
      run_in_background: true,
      display_name: "test-monitor-bad-regex",
      monitor: {
        filter: "[",
        filter_exclude: false,
        cooldown_ms: 0,
      },
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Invalid monitor filter regex");
    }
    expect(await manager.list(config.workspaceId)).toHaveLength(0);

    await manager.terminateAll();
    tempDir[Symbol.dispose]();
  });

  it("should inject xumEnv environment variables in background mode", async () => {
    const manager = new BackgroundProcessManager("/tmp/mux-test-bg");

    const tempDir = new TestTempDir("test-bash-bg-mux-env");
    const config = createTestToolConfig(tempDir.path);
    config.backgroundProcessManager = manager;
    config.xumEnv = {
      MUX_MODEL_STRING: "openai:gpt-5.2",
      MUX_THINKING_LEVEL: "medium",
    };

    const tool = createBashTool(config);
    const args: BashToolArgs = {
      script: 'echo "MODEL:$MUX_MODEL_STRING THINKING:$MUX_THINKING_LEVEL"',
      timeout_secs: 5,
      run_in_background: true,
      display_name: "test-mux-env-bg",
    };

    const result = (await tool.execute!(args, mockToolCallOptions)) as BashToolResult;

    expect(result.success).toBe(true);
    if (result.success && "backgroundProcessId" in result) {
      const outputResult = await manager.getOutput(
        result.backgroundProcessId,
        undefined,
        undefined,
        2
      );
      expect(outputResult.success).toBe(true);
      if (outputResult.success) {
        expect(outputResult.output).toContain("MODEL:openai:gpt-5.2");
        expect(outputResult.output).toContain("THINKING:medium");
      }
    } else {
      throw new Error("Expected background process ID in result");
    }

    await manager.terminateAll();
    tempDir[Symbol.dispose]();
  });

  // `exec` replaces the shell that runs the script. The exit code must still be recorded, or the
  // process reads "running" until its lifetime timeout kills it.
  it.skipIf(process.platform === "win32")(
    "settles a background script that ends with exec",
    async () => {
      const tempDir = new TestTempDir("test-bash-bg-exec");
      const manager = new BackgroundProcessManager(path.join(tempDir.path, "bg-root"));
      try {
        const config = createTestToolConfig(tempDir.path);
        config.backgroundProcessManager = manager;
        const result = (await createBashTool(config).execute!(
          {
            script: "exec sleep 1",
            timeout_secs: 30,
            run_in_background: true,
            display_name: "exec-sleep",
          },
          mockToolCallOptions
        )) as BashToolResult;
        if (!(result.success && "backgroundProcessId" in result)) {
          throw new Error("Expected background process ID in result");
        }

        const output = await manager.getOutput(result.backgroundProcessId, undefined, undefined, 5);
        expect(output).toMatchObject({ success: true, status: "exited", exitCode: 0 });
      } finally {
        await manager.terminateAll();
        tempDir[Symbol.dispose]();
      }
    },
    15000
  );
});

describe.skipIf(process.platform === "win32")("bash-only calls", () => {
  type BackgroundResult = Extract<BashToolResult, { backgroundProcessId: string }>;

  // The view getToolsForModel's adapter passes on for a model's bash-only input.
  function bashOnlyView(command: string, asyncAfterMs?: number): BashToolArgs {
    const view = bashInput({
      command,
      description: "bash-only",
      ...(asyncAfterMs != null ? { async_after_ms: asyncAfterMs } : {}),
    });
    if (view == null) throw new Error("Expected a bash-only input");
    return view;
  }

  function setup(name: string) {
    const tempDir = new TestTempDir(name);
    // Unique: local spawn records live in the shared host directory (see TEST_WS).
    const workspaceId = path.basename(tempDir.path);
    const manager = new BackgroundProcessManager(path.join(tempDir.path, "bg-root"));
    const config = createTestToolConfig(tempDir.path, { workspaceId });
    config.backgroundProcessManager = manager;
    // Trusted: untrusted repos run an extra git-automation probe per call.
    config.trusted = true;
    const run = async (args: BashToolArgs) =>
      (await createBashTool(config).execute!(args, mockToolCallOptions)) as BashToolResult;
    return {
      manager,
      config,
      run,
      async [Symbol.asyncDispose]() {
        await manager.cleanup(workspaceId);
        fs.rmSync(localBgWorkspaceDir(workspaceId), { recursive: true, force: true });
        tempDir[Symbol.dispose]();
      },
    };
  }

  function expectBackground(result: BashToolResult): BackgroundResult {
    if (!(result.success && "backgroundProcessId" in result)) {
      throw new Error(`Expected a background result, got ${JSON.stringify(result)}`);
    }
    return result;
  }

  // Signal 0 to the negative PID probes the whole process group, so this also checks that the
  // result's pid is a process group ID (what `kill -- -<pid>` needs).
  function processGroupAlive(pgid: number): boolean {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async function waitUntil(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for the condition");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  const fileSize = (filePath: string) => (fs.existsSync(filePath) ? fs.statSync(filePath).size : 0);

  it("moves a call still running after async_after_ms to the background, with its pid and log path", async () => {
    await using env = setup("test-bash-only-moved");
    const registerMigrated = spyOn(env.manager, "registerMigratedProcess");

    const result = expectBackground(
      await env.run(bashOnlyView("echo started; while true; do echo tick; sleep 0.05; done", 300))
    );

    expect(result.output).toContain("started");
    // It waited for async_after_ms before it moved.
    expect(result.wall_duration_ms).toBeGreaterThanOrEqual(300);
    if (result.pid == null || result.log_path == null) throw new Error("Expected pid and log_path");
    expect(processGroupAlive(result.pid)).toBe(true);
    // The command keeps writing to the log the result names.
    const logPath = result.log_path;
    const sizeAtResult = fileSize(logPath);
    await waitUntil(() => fileSize(logPath) > sizeAtResult);
    expect(fs.readFileSync(logPath, "utf8")).toContain("tick");
    expect(registerMigrated.mock.calls.map((call) => call[6])).toEqual([
      { exitWake: true, delegatedWork: false },
    ]);
  }, 15000);

  it("a moved call's log holds each line once", async () => {
    await using env = setup("test-bash-only-moved-log");

    const result = expectBackground(
      await env.run(bashOnlyView("echo first; sleep 0.6; echo second; sleep 30", 300))
    );

    if (result.log_path == null) throw new Error("Expected a log_path");
    const logPath = result.log_path;
    await waitUntil(
      () => fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes("second")
    );
    expect(fs.readFileSync(logPath, "utf8")).toBe("first\nsecond\n");
  }, 15000);

  it("a call moved off this host gets no pid, log path or exit wake", async () => {
    await using env = setup("test-bash-only-moved-remote");
    // A remote exec (SSH, containers) has no local process; its migrated log is on this host.
    const runtime = env.config.runtime;
    const exec = runtime.exec.bind(runtime);
    spyOn(runtime, "exec").mockImplementation(async (...args) => ({
      ...(await exec(...args)),
      localProcess: undefined,
    }));
    const registerMigrated = spyOn(env.manager, "registerMigratedProcess");

    const result = expectBackground(await env.run(bashOnlyView("echo started; sleep 30", 300)));

    expect(result).not.toHaveProperty("pid");
    expect(result).not.toHaveProperty("log_path");
    expect(result.output).not.toContain(BASH_ONLY_WAIT_ADVICE);
    expect(registerMigrated.mock.calls.map((call) => call[6])).toEqual([
      { exitWake: false, delegatedWork: false },
    ]);
  }, 15000);

  it("starts a call with async_after_ms 0 in the background, with its pid and log path", async () => {
    await using env = setup("test-bash-only-spawn");
    const spawn = spyOn(env.manager, "spawn");

    const result = expectBackground(await env.run(bashOnlyView("echo started; sleep 30", 0)));

    if (result.pid == null || result.log_path == null) throw new Error("Expected pid and log_path");
    expect(processGroupAlive(result.pid)).toBe(true);
    const logPath = result.log_path;
    await waitUntil(
      () => fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes("started")
    );
    expect(spawn.mock.calls.map(([, , , options]) => options.exitWake)).toEqual([true]);
  }, 15000);

  // A process the script starts with `&` keeps running after the call's shell exits, as in a
  // terminal: Xum tracks it as a background record that exits, and wakes, when the last process
  // of the call's group ends.
  describe("a process the script leaves running", () => {
    function exitWakeTerminal(env: ReturnType<typeof setup>, processId: string) {
      return env.manager
        .pullMonitorWakeSignals(env.config.workspaceId!)
        .find((snapshot) => snapshot.processId === processId)?.terminal;
    }

    // Signal 0 to a positive PID probes that one process, not its group.
    function processAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    it("keeps running past the call, as a record that exits with the script's code", async () => {
      await using env = setup("test-bash-only-survivor");
      const startedAt = performance.now();

      const result = expectBackground(await env.run(bashOnlyView("sleep 1.5 & exit 3", 60_000)));

      expect(performance.now() - startedAt).toBeLessThan(1000);
      if (result.pid == null) throw new Error("Expected a pid");
      expect(processGroupAlive(result.pid)).toBe(true);
      // The result names what kept running.
      expect(result.output).toMatch(/^ {2}\d+ sleep$/m);
      const processId = result.backgroundProcessId;
      expect((await env.manager.getProcess(processId))?.status).toBe("running");
      await waitUntil(() => exitWakeTerminal(env, processId) != null);
      expect(exitWakeTerminal(env, processId)).toMatchObject({
        status: "exited",
        exitCode: 3,
        wakeOnExit: true,
      });
      expect(processGroupAlive(result.pid)).toBe(false);
    }, 15000);

    it("lists at most five of the processes that keep running", async () => {
      await using env = setup("test-bash-only-survivor-list");

      const result = expectBackground(
        await env.run(bashOnlyView("for i in 1 2 3 4 5 6 7; do sleep 30 & done", 60_000))
      );

      expect(result.output.match(/^ {2}\d+ sleep$/gm)).toHaveLength(5);
    }, 15000);

    // The shell expands variables, such as a project secret, into a process's arguments.
    it("names what keeps running by program only, never by its arguments", async () => {
      await using env = setup("test-bash-only-survivor-args");
      const tool = path.join(env.config.cwd, "sleep-tool");
      fs.writeFileSync(tool, 'sleep "$1"\n');
      const secret = "tok-SECRET-123";

      const result = expectBackground(
        await env.run(bashOnlyView(`TOKEN=${secret}; sh ${shellQuote(tool)} 30 "$TOKEN" &`, 60_000))
      );

      expect(result.output).toMatch(/^ {2}\d+ sh$/m);
      expect(result.output).not.toContain(secret);
    }, 15000);

    it("writes what it prints later to the record's log", async () => {
      await using env = setup("test-bash-only-survivor-log");

      const result = expectBackground(
        await env.run(bashOnlyView("echo early; (sleep 0.5; echo late) &", 60_000))
      );

      if (result.log_path == null) throw new Error("Expected a log_path");
      const logPath = result.log_path;
      await waitUntil(
        () => fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes("late")
      );
      expect(fs.readFileSync(logPath, "utf8")).toBe("early\nlate\n");
    }, 15000);

    it("a Terminate of its record kills its group; the record keeps the bridge", async () => {
      await using env = setup("test-bash-only-survivor-stop");
      const bound: string[] = [];
      env.config.xumToolBridge = {
        openCall: () =>
          Promise.resolve({
            env: {},
            pathDir: path.join(env.config.cwd, "shim"),
            bindProcess: (processId: string) => bound.push(processId),
            takeResultCalls: () => [],
          }),
      };

      const result = expectBackground(await env.run(bashOnlyView("sleep 30 &", 60_000)));

      if (result.pid == null) throw new Error("Expected a pid");
      const pgid = result.pid;
      expect(bound).toEqual([result.backgroundProcessId]);
      expect(processGroupAlive(pgid)).toBe(true);
      await env.manager.terminate(result.backgroundProcessId, { monitorDisposition: "discard" });
      await waitUntil(() => !processGroupAlive(pgid));
    }, 15000);

    it("kills its group when its record cannot be made", async () => {
      await using env = setup("test-bash-only-survivor-untracked");
      spyOn(env.manager, "claimMigrationProcessId").mockResolvedValue({
        success: false,
        error: "no name",
      });

      const result = await env.run(bashOnlyView("sleep 30 & echo $!", 60_000));

      expect(result.success).toBe(false);
      const child = Number(/^\d+$/m.exec("error" in result ? result.error : "")?.[0]);
      expect(child).toBeGreaterThan(0);
      await waitUntil(() => !processAlive(child));
    }, 15000);

    it("kills its group when its record fails to register", async () => {
      await using env = setup("test-bash-only-survivor-register-fails");
      spyOn(env.manager, "registerMigratedProcess").mockImplementation(() => {
        throw new Error("register failed");
      });
      const pidFile = path.join(env.config.cwd, "survivor.pid");

      const result = await env.run(
        bashOnlyView(`sleep 30 & echo $! > ${shellQuote(pidFile)}`, 60_000)
      );

      expect(result.success).toBe(false);
      const child = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(child).toBeGreaterThan(0);
      await waitUntil(() => !processAlive(child));
    }, 15000);

    // Calibration: a helper that ends right after the shell (or that the shell waits for) is
    // not left running.
    it.each([["(sleep 0.05) &"], ["sleep 0.2 & wait"]])(
      "%s gives a finished result and no record",
      async (script) => {
        await using env = setup("test-bash-only-quick-helper");

        const result = await env.run(bashOnlyView(script, 60_000));

        expect(result).toMatchObject({ success: true, exitCode: 0 });
        expect(result).not.toHaveProperty("backgroundProcessId");
        expect(await env.manager.list(env.config.workspaceId)).toEqual([]);
      },
      15000
    );

    it("keeps a call moved after async_after_ms running past its shell's exit", async () => {
      await using env = setup("test-bash-only-moved-survivor");

      const result = expectBackground(
        await env.run(bashOnlyView("sleep 0.5; sleep 1.5 & echo spawned", 200))
      );

      if (result.pid == null) throw new Error("Expected a pid");
      const shellPid = result.pid;
      const processId = result.backgroundProcessId;
      await waitUntil(() => !processAlive(shellPid));
      expect(processGroupAlive(shellPid)).toBe(true);
      expect((await env.manager.getProcess(processId))?.status).toBe("running");
      await waitUntil(() => exitWakeTerminal(env, processId) != null);
      expect(exitWakeTerminal(env, processId)).toMatchObject({ status: "exited", exitCode: 0 });
      expect(processGroupAlive(shellPid)).toBe(false);
    }, 15000);

    it("keeps a call started with async_after_ms 0 running until its & process exits", async () => {
      await using env = setup("test-bash-only-spawned-survivor");

      const result = expectBackground(await env.run(bashOnlyView("sleep 1.5 & echo started", 0)));

      if (result.pid == null || result.log_path == null) throw new Error("Expected pid, log");
      const pgid = result.pid;
      const processId = result.backgroundProcessId;
      // The wrapper records the script's exit code when the script ends.
      const exitMarker = path.join(path.dirname(result.log_path), BG_EXIT_CODE_FILENAME);
      await waitUntil(() => fs.existsSync(exitMarker));
      expect(processGroupAlive(pgid)).toBe(true);
      expect((await env.manager.getProcess(processId))?.status).toBe("running");
      await waitUntil(() => exitWakeTerminal(env, processId) != null);
      expect(exitWakeTerminal(env, processId)).toMatchObject({ status: "exited", exitCode: 0 });
      expect(processGroupAlive(pgid)).toBe(false);
    }, 15000);

    // Another backend on the same root, or this one restarted after a crash, tracks none of
    // this backend's records: only the record on disk tells it what still runs.
    it.each([
      ["moved after its shell exited", 60_000],
      ["started with async_after_ms 0", 0],
    ])(
      "%s, it blocks another backend's orphan check until its group drains",
      async (_case, ms) => {
        await using env = setup("test-bash-only-survivor-orphan");
        const workspaceId = env.config.workspaceId!;
        const other = new BackgroundProcessManager(env.manager.getBgOutputDir());

        const result = expectBackground(await env.run(bashOnlyView("sleep 30 & exit 0", ms)));

        if (result.pid == null) throw new Error("Expected a pid");
        const pgid = result.pid;
        // The group's leader, the call's shell, is gone; its sleep runs on.
        await waitUntil(() => !processAlive(pgid));
        expect(await other.getOrphanedBackgroundProcessBlockers(workspaceId)).toMatchObject([
          { processId: result.backgroundProcessId, state: "running" },
        ]);
        process.kill(-pgid, "SIGKILL");
        await waitUntil(() => !processGroupAlive(pgid));
        expect(await other.getOrphanedBackgroundProcessBlockers(workspaceId)).toEqual([]);
      },
      15000
    );

    it.skipIf(process.platform !== "linux")(
      "does not wait for a setsid process that holds its output open",
      async () => {
        await using env = setup("test-bash-only-setsid");
        const startedAt = performance.now();

        const result = await env.run(bashOnlyView("setsid sleep 3 & echo $!", 60_000));

        try {
          expect(performance.now() - startedAt).toBeLessThan(1500);
          expect(result).toMatchObject({ success: true, exitCode: 0 });
          expect(result).not.toHaveProperty("backgroundProcessId");
        } finally {
          const child = Number("output" in result ? result.output : "");
          if (child > 0 && processAlive(child)) process.kill(child, "SIGKILL");
        }
      },
      15000
    );

    // Calibration: flat bash keeps today's semantics, which kill the group at the shell's exit.
    it("a flat call's & process ends with its shell", async () => {
      await using env = setup("test-flat-survivor");

      const result = await env.run({
        script: "sleep 1.5 & echo $!",
        timeout_secs: 10,
        run_in_background: false,
        display_name: "flat",
      });

      expect(result).toMatchObject({ success: true, exitCode: 0 });
      const child = Number("output" in result ? result.output : "");
      expect(child).toBeGreaterThan(0);
      await waitUntil(() => !processAlive(child));
    }, 15000);
  });

  // Bash-only has no await tool: in a chat the exit wake resumes, ending the turn is the wait. A
  // sub-agent's report waits for the process and its exit wake resumes it too. A headless run
  // ends with its turn, so there the result must not send the model away.
  describe.each([
    ["started with async_after_ms 0", 0],
    ["moved after async_after_ms", 300],
  ])("a background call %s", (_label, asyncAfterMs) => {
    it("tells an interactive chat to wait by ending its turn", async () => {
      await using env = setup("test-bash-only-wait-advice");

      const result = expectBackground(await env.run(bashOnlyView("sleep 30", asyncAfterMs)));

      expect(result.output).toContain(BASH_ONLY_WAIT_ADVICE);
    }, 15000);

    it("tells a sub-agent that its report waits for the process", async () => {
      await using env = setup("test-bash-only-wait-advice-subagent");
      env.config.noInteractiveUser = true;
      env.config.isSubagent = true;

      const result = expectBackground(await env.run(bashOnlyView("sleep 30", asyncAfterMs)));

      expect(result.output).toContain(BASH_ONLY_SUBAGENT_WAIT_ADVICE);
      expect(result.output).not.toContain(BASH_ONLY_WAIT_ADVICE);
    }, 15000);

    it("gives a headless run no wait advice", async () => {
      await using env = setup("test-bash-only-wait-advice-headless");
      env.config.noInteractiveUser = true;

      const result = expectBackground(await env.run(bashOnlyView("sleep 30", asyncAfterMs)));

      expect(result.output).not.toContain(BASH_ONLY_WAIT_ADVICE);
      expect(result.output).not.toContain(BASH_ONLY_SUBAGENT_WAIT_ADVICE);
    }, 15000);
  });

  it("a flat background call gets no bash-only wait advice", async () => {
    await using env = setup("test-flat-wait-advice");

    const result = expectBackground(
      await env.run({
        script: "sleep 30",
        timeout_secs: 60,
        run_in_background: true,
        display_name: "flat",
      })
    );

    expect(result.output).not.toContain(BASH_ONLY_WAIT_ADVICE);
  }, 15000);

  it("moves a bash-only call when a message is queued", async () => {
    await using env = setup("test-bash-only-queued");
    env.config.hasQueuedMessages = () => true;

    const result = expectBackground(await env.run(bashOnlyView("sleep 30", 60_000)));

    expect(result.pid).toBeNumber();
    expect(processGroupAlive(result.pid!)).toBe(true);
    expect(result.log_path).toBeString();
  }, 15000);

  it("returns the foreground result of a call that ends before async_after_ms", async () => {
    await using env = setup("test-bash-only-quick");
    // The session clock, recording each timer so the test sees the async_after_ms one cancelled.
    const timers: Array<{ ms: number; cancelled: boolean }> = [];
    env.config.clock = {
      nowMs: () => nodeClock.nowMs(),
      setTimer: (fn, ms, options) => {
        const timer = { ms, cancelled: false };
        timers.push(timer);
        const cancel = nodeClock.setTimer(fn, ms, options);
        return () => {
          timer.cancelled = true;
          cancel();
        };
      },
    };

    const result = await env.run(bashOnlyView("echo hi", 10_000));

    expect(result).toMatchObject({ success: true, output: "hi", exitCode: 0 });
    expect(result).not.toHaveProperty("backgroundProcessId");
    expect(timers.filter((timer) => timer.ms === 10_000)).toEqual([
      { ms: 10_000, cancelled: true },
    ]);
  });

  it("gives a bash-only call no default deadline, but keeps a hook's timeout_secs", async () => {
    using tempDir = new TestTempDir("test-bash-only-deadline");
    const deadlines: Array<number | undefined> = [];
    class DeadlineRecordingRuntime extends LocalRuntime {
      override exec(command: string, options: ExecOptions): Promise<ExecStream> {
        deadlines.push(options.timeout);
        return super.exec(command, options);
      }
    }
    const config = createTestToolConfig(tempDir.path, {
      runtime: new DeadlineRecordingRuntime(tempDir.path),
    });
    config.trusted = true;
    const tool = createBashTool(config);

    for (const args of [
      bashOnlyView("echo hello"),
      { ...bashOnlyView("echo hello"), timeout_secs: 7 },
    ]) {
      expect(await tool.execute!(args, mockToolCallOptions)).toMatchObject({ success: true });
    }

    expect(deadlines).toEqual([undefined, 7]);
  });

  // Calibration for the tests above: a flat call keeps today's results and options.
  it("gives flat background calls no pid, log path or exit wake", async () => {
    await using env = setup("test-bash-flat-background");
    const spawn = spyOn(env.manager, "spawn");
    const registerMigrated = spyOn(env.manager, "registerMigratedProcess");

    const started = expectBackground(
      await env.run({ script: "sleep 30", run_in_background: true, display_name: "flat-bg" })
    );
    env.config.hasQueuedMessages = () => true;
    const moved = expectBackground(
      await env.run({ script: "sleep 30", run_in_background: false, display_name: "flat-moved" })
    );

    for (const result of [started, moved]) {
      expect(result).not.toHaveProperty("pid");
      expect(result).not.toHaveProperty("log_path");
    }
    expect(spawn.mock.calls.map(([, , , options]) => options.exitWake)).toEqual([false]);
    expect(registerMigrated.mock.calls.map((call) => call[6])).toEqual([
      { exitWake: false, delegatedWork: false },
    ]);
  }, 15000);

  describe("output", () => {
    // About 2.6 MB in 100,000 numbered lines.
    const LONG_OUTPUT = "seq -f 'line %g of the long output' 1 100000";
    const OMISSION_MARKER = /^\[lines (\d+)-(\d+) of (\d+) omitted \([^)]+\): (sed -n .*)\]$/;

    const commandOutput = (command: string) =>
      execFileSync("bash", ["-c", command], { maxBuffer: 64 * 1024 * 1024 });
    const logDir = (env: { config: { workspaceSessionDir?: string } }) =>
      path.join(env.config.workspaceSessionDir!, "host", "bash-output");

    function omission(output: string) {
      const shown = output.split("\n");
      const index = shown.findIndex((line) => OMISSION_MARKER.test(line));
      const [, first, last, total, follow] = OMISSION_MARKER.exec(shown[index]) ?? [];
      if (follow == null) throw new Error(`No omission marker in ${output}`);
      return {
        head: shown.slice(0, index),
        tail: shown.slice(index + 1),
        follow,
        first: Number(first),
        last: Number(last),
        total: Number(total),
        omitted: execFileSync("bash", ["-c", follow], {
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        }),
      };
    }

    it("shows the head and tail of a long output and saves the whole of it", async () => {
      await using env = setup("test-bash-only-long-output");

      const result = await env.run(bashOnlyView(LONG_OUTPUT));

      if (!isForegroundSuccess(result) || result.log_path == null) {
        throw new Error(`Expected a foreground result with a log, got ${JSON.stringify(result)}`);
      }
      const full = commandOutput(LONG_OUTPUT);
      expect(result.log_path).toBe(path.join(logDir(env), `${mockToolCallOptions.toolCallId}.log`));
      expect(fs.readFileSync(result.log_path)).toEqual(full);
      const lines = full.toString("utf8").trimEnd().split("\n");
      const cut = omission(result.output);
      expect(cut.head).toEqual(lines.slice(0, cut.first - 1));
      expect(cut.tail).toEqual(lines.slice(cut.last));
      expect(cut.total).toBe(100_000);
      // The marker's command prints exactly the omitted lines.
      expect(cut.omitted).toBe(lines.slice(cut.first - 1, cut.last).join("\n") + "\n");
      expect(Buffer.byteLength(result.output)).toBeLessThan(BASH_MAX_TOTAL_BYTES + 256);
    }, 15000);

    it("clips a long line and reads on past it", async () => {
      await using env = setup("test-bash-only-long-line");
      const command = "head -c 5000 /dev/zero | tr '\\0' a; echo; echo after";

      const result = await env.run(bashOnlyView(command));

      if (!isForegroundSuccess(result) || result.log_path == null) {
        throw new Error(`Expected a foreground result with a log, got ${JSON.stringify(result)}`);
      }
      expect(result.output.split("\n")).toEqual([`${"a".repeat(1024)}[… 3.9KB clipped]`, "after"]);
      expect(fs.readFileSync(result.log_path)).toEqual(commandOutput(command));
    });

    // A finding from `xum run`: a flat call's saved file was empty for one long JSON line, since a
    // flat call stops reading before that line.
    it("saves an output that is one long line with no line end", async () => {
      await using env = setup("test-bash-only-one-long-line");
      const command = "head -c 75000 /dev/zero | tr '\\0' a";

      const result = await env.run(bashOnlyView(command));

      if (!isForegroundSuccess(result) || result.log_path == null) {
        throw new Error(`Expected a foreground result with a log, got ${JSON.stringify(result)}`);
      }
      expect(result.output).toBe(`${"a".repeat(1024)}[… 72.2KB clipped]`);
      expect(fs.readFileSync(result.log_path, "utf8")).toBe(`${"a".repeat(75000)}\n`);
    });

    // Codex security review: one kept entry per line let an output of short lines exhaust memory.
    it("stops reading at the log's line limit", async () => {
      await using env = setup("test-bash-only-line-limit");

      const result = await env.run(bashOnlyView("yes | head -n 1000005"));

      if (!isForegroundSuccess(result) || result.log_path == null) {
        throw new Error(`Expected a foreground result with a log, got ${JSON.stringify(result)}`);
      }
      expect(result.note).toStartWith("Output stopped at line 1000001");
      expect(omission(result.output).total).toBe(1_000_000);
      expect(fs.readFileSync(result.log_path, "utf8")).toBe("y\n".repeat(1_000_000));
    }, 15000);

    it("saves nothing for an output the result shows whole", async () => {
      await using env = setup("test-bash-only-short-output");

      const result = await env.run(bashOnlyView("seq 1 100"));

      expect(result).toMatchObject({ success: true, exitCode: 0 });
      expect(result).not.toHaveProperty("log_path");
      expect(fs.existsSync(logDir(env))).toBe(false);
    });

    it("caps the output so far of a call moved to the background, pointing at its log", async () => {
      await using env = setup("test-bash-only-moved-output");

      const result = expectBackground(
        await env.run(bashOnlyView(`${LONG_OUTPUT}; sleep 30`, 1000))
      );

      const logPath = result.log_path;
      if (logPath == null) throw new Error("Expected a log path");
      const full = commandOutput(LONG_OUTPUT);
      // The log fills from the moved stream; the model reads it on a later call.
      await waitUntil(() => fileSize(logPath) >= full.length);
      const lines = full.toString("utf8").trimEnd().split("\n");
      const cut = omission(result.output.slice(result.output.indexOf("line 1 ")));
      expect(cut.follow).toContain(shellQuote(logPath));
      expect(cut.head).toEqual(lines.slice(0, cut.first - 1));
      expect(cut.tail).toEqual(lines.slice(cut.last));
      expect(cut.omitted).toBe(lines.slice(cut.first - 1, cut.last).join("\n") + "\n");
      expect(fs.existsSync(logDir(env))).toBe(false);
    }, 15000);

    it("opens the saved logs to the sandbox for reads in bash-only calls only", async () => {
      using tempDir = new TestTempDir("test-bash-only-sandbox-reads");
      const readPaths: Array<string[] | undefined> = [];
      class ReadPathRecordingRuntime extends LocalRuntime {
        override exec(command: string, options: ExecOptions): Promise<ExecStream> {
          readPaths.push(options.sandboxReadPaths);
          return super.exec(command, options);
        }
      }
      const config = createTestToolConfig(tempDir.path, {
        runtime: new ReadPathRecordingRuntime(tempDir.path),
      });
      config.trusted = true;
      const tool = createBashTool(config);

      await tool.execute!(bashOnlyView("true"), mockToolCallOptions);
      await tool.execute!(
        { script: "true", display_name: "flat", run_in_background: false },
        mockToolCallOptions
      );

      expect(readPaths).toEqual([[path.join(tempDir.path, "host", "bash-output")], undefined]);
    });

    it("opens only the saved logs to the sandbox of a bridged bash-only call", async () => {
      using tempDir = new TestTempDir("test-bash-only-bridge-reads");
      const readPaths: Array<string[] | undefined> = [];
      class ReadPathRecordingRuntime extends LocalRuntime {
        override exec(command: string, options: ExecOptions): Promise<ExecStream> {
          readPaths.push(options.sandboxReadPaths);
          return super.exec(command, options);
        }
      }
      const config = createTestToolConfig(tempDir.path, {
        runtime: new ReadPathRecordingRuntime(tempDir.path),
      });
      config.trusted = true;
      config.xumToolBridge = {
        openCall: () =>
          Promise.resolve({
            env: {},
            pathDir: path.join(tempDir.path, "shim"),
            bindProcess: () => undefined,
            takeResultCalls: () => [],
          }),
      };

      await createBashTool(config).execute!(bashOnlyView("true"), mockToolCallOptions);

      // A sandbox-confined call gets no bridge, so the shim needs no read path of its own.
      expect(readPaths).toEqual([[path.join(tempDir.path, "host", "bash-output")]]);
    });

    it("opens the saved logs to the sandbox of a call that starts in the background", async () => {
      await using env = setup("test-bash-only-spawn-sandbox-reads");
      const spawn = spyOn(env.manager, "spawn");

      expectBackground(await env.run(bashOnlyView("true", 0)));
      expectBackground(
        await env.run({ script: "true", run_in_background: true, display_name: "flat-bg" })
      );

      expect(spawn.mock.calls.map(([, , , options]) => options.sandboxReadPaths)).toEqual([
        [logDir(env)],
        undefined,
      ]);
    }, 15000);

    // Calibration: a flat call keeps today's overflow result and saves no log.
    it("keeps a flat call's overflow result", async () => {
      await using env = setup("test-bash-flat-long-output");

      const result = await env.run({
        script: LONG_OUTPUT,
        display_name: "flat",
        run_in_background: false,
      });

      expect(result).toMatchObject({ success: true, output: "" });
      expect(isForegroundSuccess(result) && result.note).toStartWith("[OUTPUT OVERFLOW");
      expect(fs.existsSync(logDir(env))).toBe(false);
    });
  });
});
