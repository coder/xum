import { afterEach, beforeEach, describe, it, expect } from "bun:test";
import { execFileSync, execSync, spawn, spawnSync } from "child_process";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import {
  shellQuote,
  buildWrapperScript,
  buildSpawnCommand,
  buildKillGroupCommand,
  buildPublishExitCodeCommand,
  parseExitCode,
  parsePid,
} from "./backgroundCommands";
import { MISSING_CWD_COMMANDS, MULTI_LINE_COMMAND_CASES } from "./testRemoteRuntime";

describe("backgroundCommands", () => {
  describe("shellQuote", () => {
    it("quotes empty string", () => {
      expect(shellQuote("")).toBe("''");
    });

    it("quotes simple strings and paths", () => {
      expect(shellQuote("hello")).toBe("'hello'");
      expect(shellQuote("/path/with spaces/file")).toBe("'/path/with spaces/file'");
    });

    it("escapes single quotes", () => {
      expect(shellQuote("it's")).toBe("'it'\"'\"'s'");
      expect(shellQuote("it's a 'test'")).toBe("'it'\"'\"'s a '\"'\"'test'\"'\"''");
    });

    it("preserves special characters inside quotes", () => {
      expect(shellQuote("$HOME")).toBe("'$HOME'");
      expect(shellQuote("a && b")).toBe("'a && b'");
      expect(shellQuote("foo\nbar")).toBe("'foo\nbar'");
    });
  });

  describe("buildWrapperScript", () => {
    it("builds script with trap and cd joined by &&, then runs the script argument in a child bash", () => {
      const result = buildWrapperScript({
        exitCodePath: "/tmp/exit_code",
        exitSignalPath: "/tmp/exit_signal",
        cwd: "/home/user/project",
      });

      expect(result).toBe(
        `__MUX_EXIT_CODE_PATH='/tmp/exit_code' && __MUX_EXIT_SIGNAL_PATH='/tmp/exit_signal' && set -- "$1" "$0" "$BASH" && trap 'echo $? > "$__MUX_EXIT_CODE_PATH"' EXIT && trap ': > "$__MUX_EXIT_SIGNAL_PATH"; exit 143' TERM && trap ': > "$__MUX_EXIT_SIGNAL_PATH"; exit 130' INT && trap ': > "$__MUX_EXIT_SIGNAL_PATH"; exit 131' QUIT && exec 3>&- && { [ -z "\${__MUX_BASH_ENV+x}" ] || export BASH_ENV="$__MUX_BASH_ENV"; } && unset __MUX_BASH_ENV && cd '/home/user/project' || exit; trap '__MUX_TERM_STATUS=$?; : > "$__MUX_EXIT_SIGNAL_PATH"; exit $__MUX_TERM_STATUS' TERM INT QUIT; "$3" -c "$1" "$2"`
      );
    });

    it("includes env exports", () => {
      const result = buildWrapperScript({
        exitCodePath: "/tmp/exit_code",
        exitSignalPath: "/tmp/exit_signal",
        cwd: "/home/user",
        env: { FOO: "bar", BAZ: "qux" },
      });

      expect(result).toContain("export FOO='bar'");
      expect(result).toContain("export BAZ='qux'");
    });

    it("quotes paths with spaces", () => {
      const result = buildWrapperScript({
        exitCodePath: "/tmp/my dir/exit_code",
        exitSignalPath: "/tmp/my dir/exit_signal",
        cwd: "/home/user/my project",
      });

      expect(result).toContain("'/tmp/my dir/exit_code'");
      expect(result).toContain("'/tmp/my dir/exit_signal'");
      expect(result).toContain("'/home/user/my project'");
    });

    it("produces valid bash when exit code path contains spaces", async () => {
      // Regression test: spaces in process ID (display_name) caused invalid trap syntax
      // The trap command needs to properly nest quoted paths
      const testDir = `/tmp/PR Checks ${Date.now()}`;
      const exitCodePath = `${testDir}/exit_code`;

      const result = buildWrapperScript({
        exitCodePath,
        exitSignalPath: `${testDir}/exit_signal`,
        cwd: "/tmp",
      });

      // The wrapper script should be valid bash - execute it and verify exit code is captured
      await fs.mkdir(testDir, { recursive: true });
      // Ensure no stale file
      await fs.rm(exitCodePath, { force: true });

      try {
        execSync(`bash -c ${shellQuote(result)} bash 'exit 42'`, { stdio: "pipe" });
      } catch {
        // Expected - script exits with 42
      }

      // The exit code file MUST exist if the trap worked correctly
      const exitCode = await fs.readFile(exitCodePath, "utf-8");
      expect(exitCode.trim()).toBe("42");

      await fs.rm(testDir, { recursive: true });
    });

    it("escapes single quotes in env values", () => {
      const result = buildWrapperScript({
        exitCodePath: "/tmp/exit_code",
        exitSignalPath: "/tmp/exit_signal",
        cwd: "/home",
        env: { MSG: "it's a test" },
      });

      expect(result).toContain("export MSG='it'\"'\"'s a test'");
    });

    describe("multi-line scripts", () => {
      let root: string;

      beforeEach(async () => {
        root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bg-wrapper-lines-")));
        await fs.mkdir(path.join(root, "workspace"));
      });

      afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
      });

      // Runs the wrapper the way buildSpawnCommand does, from `root`, which stands in for the
      // spawn command's fallback cwd.
      const runWrapper = async (script: string, cwd: string) => {
        const exitCodePath = path.join(root, "exit_code");
        const wrapper = buildWrapperScript({
          exitCodePath,
          exitSignalPath: path.join(root, "exit_signal"),
          cwd,
          env: { XUM_TEST_VAR: "set" },
        });
        const child = spawnSync("bash", ["-c", wrapper, "bash", script], {
          cwd: root,
          encoding: "utf-8",
        });
        const recorded = await fs.readFile(exitCodePath, "utf-8");
        return { status: child.status, stdout: child.stdout, recorded: recorded.trim() };
      };

      it.skipIf(process.platform === "win32")(
        "a missing cwd fails the script instead of running later lines in the fallback cwd",
        async () => {
          for (const command of MISSING_CWD_COMMANDS) {
            const result = await runWrapper(command, path.join(root, "missing"));
            expect({
              command,
              failed: result.status !== 0,
              recordedFailure: result.recorded !== "0",
              stdout: result.stdout,
            }).toEqual({ command, failed: true, recordedFailure: true, stdout: "" });
          }
        }
      );

      for (const c of MULTI_LINE_COMMAND_CASES) {
        it.skipIf(process.platform === "win32")(
          `keeps output and exit code: ${c.name}`,
          async () => {
            const result = await runWrapper(c.command, path.join(root, "workspace"));
            expect(result).toEqual({
              status: c.exitCode,
              stdout: c.stdout,
              recorded: String(c.exitCode),
            });
          }
        );
      }
    });
  });

  describe("buildSpawnCommand", () => {
    it("uses set -m, nohup, unified output with 2>&1, and echoes PID", () => {
      const result = buildSpawnCommand({
        wrapperScript: "echo hello",
        script: "true",
        outputPath: "/tmp/output.log",
      });

      expect(result).toMatch(/^\(set -m; /);
      expect(result).toContain("; nohup 'bash' -c ");
      expect(result).toContain("> '/tmp/output.log' 2>&1");
      expect(result).toContain("< /dev/null");
      expect(result).toContain("& echo $!)");
    });

    it("uses custom bash path (including paths with spaces)", () => {
      const result = buildSpawnCommand({
        wrapperScript: "echo hello",
        script: "true",
        outputPath: "/tmp/output.log",
        bashPath: "/c/Program Files/Git/bin/bash.exe",
      });

      expect(result).toContain("'/c/Program Files/Git/bin/bash.exe' -c");
    });

    it("quotes the wrapper script and passes the quoted script after it as $1", () => {
      const result = buildSpawnCommand({
        wrapperScript: "echo 'hello world'",
        script: "echo 'hi'",
        outputPath: "/tmp/output.log",
      });

      expect(result).toContain(
        "-c 'echo '\"'\"'hello world'\"'\"'' 'bash' 'echo '\"'\"'hi'\"'\"'' 3>&1 >"
      );
    });
  });

  describe("buildKillGroupCommand", () => {
    it("sends SIGTERM then SIGKILL to process group using negative PID", () => {
      const result = buildKillGroupCommand(1234);

      expect(result).toContain("kill -15 -1234 2>/dev/null || true");
      expect(result).toContain("kill -0 -1234");
      expect(result).toContain("kill -9 -1234 2>/dev/null || true");
      expect(result).toContain("echo 137;"); // SIGKILL exit code
      expect(result).toContain("echo 143;"); // SIGTERM exit code (printed after process exits)
    });
  });

  describe("buildPublishExitCodeCommand", () => {
    it("quotes exit code path with spaces", () => {
      const result = buildPublishExitCodeCommand(143, "/tmp/my dir/exit_code");

      expect(result).toContain("echo 143 > '/tmp/my dir/exit_code'");
    });

    it("uses custom quotePath function for SSH tilde expansion", () => {
      const expandTilde = (p: string) => (p.startsWith("~/") ? `"$HOME/${p.slice(2)}"` : `"${p}"`);
      const result = buildPublishExitCodeCommand(143, "~/mux/exit_code", expandTilde);

      expect(result).toContain('"$HOME/mux/exit_code"');
    });
  });

  // Spawns the script the way BackgroundProcessExecutor does and reads the exit_code file the
  // monitor polls. A missing file reads as "running" until the lifetime timeout kills the process.
  describe.skipIf(process.platform === "win32")("exit_code of a spawned script", () => {
    let root: string;
    let pids: number[];

    beforeEach(async () => {
      root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bg-exit-code-")));
      pids = [];
    });

    afterEach(async () => {
      for (const pid of pids) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      await fs.rm(root, { recursive: true, force: true });
    });

    const buildScriptSpawn = (script: string, env?: Record<string, string>) => {
      const exitCodePath = path.join(root, "exit_code");
      const outputPath = path.join(root, "output.log");
      const spawnCommand = buildSpawnCommand({
        wrapperScript: buildWrapperScript({
          exitCodePath,
          exitSignalPath: path.join(root, "exit_signal"),
          cwd: root,
          env,
        }),
        script,
        outputPath,
      });
      return { spawnCommand, exitCodePath, outputPath };
    };

    const recordPid = (output: string) => {
      const pid = parsePid(output);
      if (pid == null) throw new Error("the spawn command printed no PID");
      pids.push(pid);
      return pid;
    };

    const spawnScript = (script: string, env?: Record<string, string>) => {
      const { spawnCommand, exitCodePath, outputPath } = buildScriptSpawn(script, env);
      const pid = recordPid(execFileSync("bash", ["-c", spawnCommand], { encoding: "utf-8" }));
      return { pid, exitCodePath, outputPath };
    };

    // Like the executor, reads the spawn command's output to its end, not only to its exit
    // (Bun's execFileSync returns at exit): the end is the wrapper's signal that its traps are set.
    const spawnScriptToEnd = async (script: string) => {
      const { spawnCommand, exitCodePath } = buildScriptSpawn(script);
      const child = spawn("bash", ["-c", spawnCommand], { stdio: ["ignore", "pipe", "inherit"] });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
      await new Promise<void>((resolve) => child.stdout.on("end", resolve));
      return { pid: recordPid(output), exitCodePath };
    };

    const waitForFile = async (filePath: string, contains: string): Promise<string | null> => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const content = await fs.readFile(filePath, "utf-8").catch(() => "");
        if (content.includes(contains)) return content;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return null;
    };

    // Returns null when no code is recorded in time.
    const recordedExitCode = async (exitCodePath: string) =>
      parseExitCode((await waitForFile(exitCodePath, "\n")) ?? "");

    const cases: ReadonlyArray<{ name: string; script: string; exitCode: number }> = [
      { name: "exec as the last command", script: "exec sh -c 'exit 7'", exitCode: 7 },
      {
        name: "exec with a trailing comment",
        script: "exec sh -c 'exit 7' # trailing comment",
        exitCode: 7,
      },
      {
        name: "exec with a trailing heredoc",
        script: "exec sh -s <<'EOF'\nexit 6\nEOF",
        exitCode: 6,
      },
      { name: "exit with a code", script: "echo before\nexit 5\necho after", exitCode: 5 },
      { name: "a script with its own EXIT trap", script: "trap 'true' EXIT\nexit 4", exitCode: 4 },
    ];

    for (const c of cases) {
      it(`records the exit code: ${c.name}`, async () => {
        const { exitCodePath } = spawnScript(c.script);
        expect(await recordedExitCode(exitCodePath)).toBe(c.exitCode);
      });
    }

    it("runs the script with the wrapper's bash whatever the env exports", async () => {
      // Env entries come from project secrets: none of them can pick the program that runs the
      // script, or print its value in a "command not found" error.
      const { exitCodePath, outputPath } = spawnScript("echo ran\nexit 3", {
        BASH: "secret-value",
        __MUX_BASH: "secret-value",
        PATH: "/nonexistent",
      });
      expect(await recordedExitCode(exitCodePath)).toBe(3);
      expect(await fs.readFile(outputPath, "utf-8")).toBe("ran\n");
    });

    // The exit_signal marker exists only when the wrapper itself got SIGTERM, and the code it
    // records stays what it was without the marker.
    const signalCases: ReadonlyArray<{
      name: string;
      script: string;
      exitCode: number;
      signaled: boolean;
    }> = [
      { name: "its own exit above 128", script: "exit 200", exitCode: 200, signaled: false },
      {
        name: "a SIGTERM to its group",
        script: "echo started\nsleep 30",
        exitCode: 143,
        signaled: true,
      },
      {
        name: "a SIGTERM the script's own trap turns into exit 0",
        script: "trap 'exit 0' TERM\nsleep 30 & echo started\nwait",
        exitCode: 0,
        signaled: true,
      },
    ];

    // Several rounds: the wrapper and the script each get the signal, and the order in which they
    // handle it is a fresh race each time.
    const SIGNAL_ROUNDS = 10;
    for (const c of signalCases) {
      it(`marks a signal only when the wrapper got one: ${c.name}`, async () => {
        const exitSignalPath = path.join(root, "exit_signal");
        for (let round = 0; round < SIGNAL_ROUNDS; round++) {
          for (const file of ["exit_code", "exit_signal", "output.log"]) {
            await fs.rm(path.join(root, file), { force: true });
          }
          const { pid, exitCodePath, outputPath } = spawnScript(c.script);
          if (c.signaled) {
            expect(await waitForFile(outputPath, "started")).not.toBeNull();
            process.kill(-pid, "SIGTERM");
          }
          expect({ round, exitCode: await recordedExitCode(exitCodePath) }).toEqual({
            round,
            exitCode: c.exitCode,
          });
          // Created before exit_code, so its absence now is final.
          const marker = await fs.lstat(exitSignalPath).then(
            () => true,
            () => false
          );
          expect(marker).toBe(c.signaled);
        }
      }, 30000);
    }

    // The spawn command returns once the wrapper's traps are set, so a kill as soon as it returns
    // must settle the record with the signal marked: the wrapper's trap exits 128 plus the signal,
    // or, when the kill missed the script's bash between its fork and its exec, records the
    // script's own exit once it ends. Each round is a fresh race.
    const earlyKills: ReadonlyArray<{ signal: NodeJS.Signals; exitCode: number }> = [
      { signal: "SIGTERM", exitCode: 143 },
      { signal: "SIGINT", exitCode: 130 },
    ];
    const EARLY_KILL_ROUNDS = 20;
    const groupGone = async (pid: number) => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        try {
          process.kill(-pid, 0);
        } catch {
          return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return false;
    };

    for (const c of earlyKills) {
      it(`settles with the signal marked after a ${c.signal} as soon as the spawn returns`, async () => {
        const exitSignalPath = path.join(root, "exit_signal");
        for (let round = 0; round < EARLY_KILL_ROUNDS; round++) {
          await fs.rm(path.join(root, "exit_code"), { force: true });
          await fs.rm(exitSignalPath, { force: true });
          const { pid, exitCodePath } = await spawnScriptToEnd("sleep 1");
          process.kill(-pid, c.signal);
          const exitCode = await recordedExitCode(exitCodePath);
          expect({ round, settled: exitCode === c.exitCode || exitCode === 0 }).toEqual({
            round,
            settled: true,
          });
          expect(await fs.lstat(exitSignalPath).then(() => true)).toBe(true);
          expect(await groupGone(pid)).toBe(true);
        }
      }, 60000);
    }

    it("records 143 when terminated during an exec", async () => {
      const { pid, exitCodePath, outputPath } = spawnScript("echo started\nexec sleep 30");
      expect(await waitForFile(outputPath, "started")).not.toBeNull();
      const killed = execFileSync("bash", ["-c", buildKillGroupCommand(pid)], { encoding: "utf8" });
      expect(killed.trim()).toBe("143");
      execFileSync("bash", ["-c", buildPublishExitCodeCommand(143, exitCodePath)]);
      expect(await recordedExitCode(exitCodePath)).toBe(143);
    }, 10000);

    // The grace ends when the group is gone: a stop of a process that exits on SIGTERM must not
    // wait out the 2 s a process that ignores it gets before the SIGKILL.
    it("returns 143 before the grace ends when the group exits on SIGTERM", async () => {
      const { pid, outputPath } = spawnScript("echo started\nexec sleep 30");
      expect(await waitForFile(outputPath, "started")).not.toBeNull();
      const started = Date.now();
      const killed = execFileSync("bash", ["-c", buildKillGroupCommand(pid)], { encoding: "utf8" });
      expect({ code: killed.trim(), early: Date.now() - started < 1500 }).toEqual({
        code: "143",
        early: true,
      });
    }, 10000);

    it("SIGKILLs a group that ignores SIGTERM after a 2 s grace and returns 137", async () => {
      const { pid, outputPath } = spawnScript(
        "trap '' TERM\necho started\nwhile :; do sleep 0.05; done"
      );
      expect(await waitForFile(outputPath, "started")).not.toBeNull();
      const started = Date.now();
      const killed = execFileSync("bash", ["-c", buildKillGroupCommand(pid)], { encoding: "utf8" });
      expect({ code: killed.trim(), graced: Date.now() - started >= 2000 }).toEqual({
        code: "137",
        graced: true,
      });
    }, 10000);
  });

  describe("parseExitCode", () => {
    it("parses valid exit codes with whitespace", () => {
      expect(parseExitCode("0")).toBe(0);
      expect(parseExitCode("  137\n")).toBe(137);
      expect(parseExitCode("\t42\t")).toBe(42);
    });

    it("returns null for empty or non-numeric input", () => {
      expect(parseExitCode("")).toBeNull();
      expect(parseExitCode("   ")).toBeNull();
      expect(parseExitCode("abc")).toBeNull();
    });
  });

  describe("parsePid", () => {
    it("parses valid PID with whitespace", () => {
      expect(parsePid("1234")).toBe(1234);
      expect(parsePid("  1234\n")).toBe(1234);
    });

    it("returns null for invalid input", () => {
      expect(parsePid("")).toBeNull();
      expect(parsePid("   ")).toBeNull();
      expect(parsePid("abc")).toBeNull();
      expect(parsePid("-1")).toBeNull();
      expect(parsePid("0")).toBeNull();
    });
  });
});
