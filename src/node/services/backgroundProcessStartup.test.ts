/**
 * What a background spawn does with the user's BASH_ENV, which bash sources at the start of every
 * non-interactive shell. A startup file that leaves a daemon running (`eval "$(ssh-agent -s)"` in
 * the ~/.bashrc that BASH_ENV names) must not hold the spawn, while the script still runs with
 * that file sourced, as before. Its own file: each hang probe waits for its deadline in turn.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { BackgroundProcessManager } from "./backgroundProcessManager";
import { execSpawnCommand } from "./backgroundProcessExecutor";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { shellQuote } from "@/node/runtime/backgroundCommands";
import { readExitCodeWhenWritten } from "@/node/services/tools/testHelpers";
import assert from "@/common/utils/assert";

/** Longer than any spawn takes here (tens of ms), far shorter than a daemon lives. */
const SPAWN_DEADLINE_MS = 8_000;
const TEST_TIMEOUT_MS = 3 * SPAWN_DEADLINE_MS;

describe.skipIf(process.platform === "win32")("background spawn startup", () => {
  let root: string;
  let manager: BackgroundProcessManager;
  let pidsFile: string;
  // One per test: a spawn that hangs keeps holding its workspace's spawn-name lock.
  let workspaceId: string;
  const savedBashEnv = process.env.BASH_ENV;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "bg-startup-test-"));
    manager = new BackgroundProcessManager(root);
    pidsFile = path.join(root, "daemon.pids");
    workspaceId = `startup-ws-${randomUUID().slice(0, 12)}`;
  });

  afterEach(async () => {
    if (savedBashEnv === undefined) delete process.env.BASH_ENV;
    else process.env.BASH_ENV = savedBashEnv;
    await manager.cleanup(workspaceId);
    const pids = await fs.readFile(pidsFile, "utf8").catch(() => "");
    for (const pid of pids.split(/\s+/).filter(Boolean)) {
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await fs.rm(`/tmp/mux-bashes/${workspaceId}`, { recursive: true, force: true });
    await fs.rm(root, { recursive: true, force: true });
  });

  /** Points the host's BASH_ENV, as a user's environment would, at a file with `lines`. */
  async function useBashEnv(lines: string): Promise<string> {
    const startup = path.join(root, "bashenv.sh");
    await fs.writeFile(startup, `${lines}\n`);
    process.env.BASH_ENV = startup;
    return startup;
  }

  function spawn(script: string, displayName: string, waitForProcessGroup: boolean) {
    return manager.spawn(new LocalRuntime(process.cwd()), workspaceId, script, {
      cwd: process.cwd(),
      displayName,
      waitForProcessGroup,
    });
  }

  async function spawnWithinDeadline(
    script: string,
    displayName: string,
    waitForProcessGroup: boolean
  ) {
    const result = await Promise.race([
      spawn(script, displayName, waitForProcessGroup),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), SPAWN_DEADLINE_MS)),
    ]);
    assert(result !== "hung", `the spawn of ${displayName} did not return`);
    assert(result.success, `the spawn of ${displayName} failed`);
    return result;
  }

  const daemons = [
    ["a nohup job", `nohup sleep 300 >/dev/null 2>&1 & echo $! >> PIDS`],
    // ssh-agent detaches from the session and points its stdio at /dev/null.
    ["a detached daemon", `setsid sleep 300 </dev/null >/dev/null 2>&1 & echo $! >> PIDS`],
  ] as const;

  // The backstop: past its deadline a spawn returns the PID it printed, whatever holds its output,
  // and aborting the exec leaves the job that holds it running, as a wrapper in its own group.
  it(
    "returns what the spawn command printed once a process holds its output past the deadline",
    async () => {
      const ranOn = path.join(root, "ran-on");
      const job = `echo $$ >> ${shellQuote(pidsFile)}; sleep 1; : > ${shellQuote(ranOn)}; exec sleep 300`;
      const command = `(set -m; nohup bash -c ${shellQuote(job)} 3>&1 >/dev/null 2>&1 </dev/null & echo 4242)`;
      const startedAt = performance.now();

      const result = await execSpawnCommand(
        new LocalRuntime(process.cwd()),
        command,
        {
          cwd: process.cwd(),
        },
        300
      );

      expect(performance.now() - startedAt).toBeLessThan(SPAWN_DEADLINE_MS);
      expect(result).toMatchObject({ stdout: "4242\n", exitCode: 0 });
      const ranDeadline = Date.now() + SPAWN_DEADLINE_MS;
      while (
        !(await fs.lstat(ranOn).then(
          () => true,
          () => false
        )) &&
        Date.now() < ranDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(
        await fs.lstat(ranOn).then(
          () => true,
          () => false
        )
      ).toBe(true);
    },
    TEST_TIMEOUT_MS
  );

  for (const waitForProcessGroup of [false, true]) {
    const mode = waitForProcessGroup ? "a group-tracked spawn" : "a spawn";
    for (const [daemon, line] of daemons) {
      it(
        `${mode} returns while ${daemon} that BASH_ENV starts runs on, and so does the next`,
        async () => {
          await useBashEnv(line.replace("PIDS", shellQuote(pidsFile)));

          await spawnWithinDeadline("sleep 30", "with-daemon", waitForProcessGroup);
          await spawnWithinDeadline("sleep 30", "after-daemon", waitForProcessGroup);
        },
        TEST_TIMEOUT_MS
      );
    }

    it(
      `${mode}'s script runs with the BASH_ENV file sourced, as its own shell`,
      async () => {
        const startup = await useBashEnv("export FROM_BASH_ENV=sourced");

        const result = await spawnWithinDeadline(
          `printf '%s %s\\n' "$FROM_BASH_ENV" "$BASH_ENV"`,
          "bash-env-effects",
          waitForProcessGroup
        );

        await readExitCodeWhenWritten(result.outputDir);
        expect(await fs.readFile(`${result.outputDir}/output.log`, "utf8")).toBe(
          `sourced ${startup}\n`
        );
      },
      TEST_TIMEOUT_MS
    );

    it(
      `${mode}'s script sees no BASH_ENV when the host has none`,
      async () => {
        delete process.env.BASH_ENV;

        const result = await spawnWithinDeadline(
          `echo "\${BASH_ENV-unset}"`,
          "no-bash-env",
          waitForProcessGroup
        );

        await readExitCodeWhenWritten(result.outputDir);
        expect(await fs.readFile(`${result.outputDir}/output.log`, "utf8")).toBe("unset\n");
      },
      TEST_TIMEOUT_MS
    );
  }
});
