// A held job counts as working when its CPU time or the files it writes grow, whatever its
// output redirection, and a job that only sleeps shows neither (readJobActivity, showsWork).
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "child_process";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { parsePsCpuMs, psMembers, readJobActivity, showsWork } from "./processGroupActivity";

let dir: string;
const groups: number[] = [];
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "job-activity-"));
});
afterEach(async () => {
  for (const pgid of groups.splice(0)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
  await fs.rm(dir, { recursive: true, force: true });
});

/** Runs `script` in bash in a new process group with an empty log, as a bash-only job runs. */
async function startJob(script: string): Promise<{ pgid: number; logPath: string }> {
  const logPath = path.join(dir, "output.log");
  await fs.writeFile(logPath, "");
  const shell = spawn("bash", ["-c", script], { cwd: dir, detached: true, stdio: "ignore" });
  const pgid = shell.pid;
  if (pgid == null) throw new Error("bash did not start");
  groups.push(pgid);
  return { pgid, logPath };
}

/**
 * Waits until the job's CPU time stops growing, its shell done starting what it runs: on a busy
 * host that start can outlast a fixed wait and read as work.
 */
async function untilIdle(job: { pgid: number; logPath: string }) {
  let [was] = await readJobActivity([job]);
  for (let tries = 0; tries < 50; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const [now] = await readJobActivity([job]);
    if (now.cpuMsByPid.size > 0 && !showsWork(was, now, 0)) return;
    was = now;
  }
  throw new Error("the job never went idle");
}

/** Whether the job worked between two reads `windowMs` apart. */
async function worked(
  job: { pgid: number; logPath: string },
  windowMs: number,
  between?: () => Promise<void>
) {
  const [before] = await readJobActivity([job]);
  const startedMs = Date.now();
  await new Promise((resolve) => setTimeout(resolve, windowMs));
  await between?.();
  const [now] = await readJobActivity([job]);
  return showsWork(before, now, Date.now() - startedMs);
}

describe.skipIf(process.platform === "win32")("background job activity", () => {
  it("a job that sends all its output to a file and burns CPU works", async () => {
    const job = await startJob("while :; do :; done > busy.log 2>&1");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await worked(job, 500)).toBe(true);
  });

  it("a job whose output goes to a file and that only sleeps does not work", async () => {
    const job = await startJob("sleep 30 > sleep.log 2>&1");
    await untilIdle(job);
    expect(await worked(job, 500)).toBe(false);
  });

  // A loop that polls for a file twice a second does nothing else (under 1% CPU). A faster one
  // (sleep 0.2, about 2% alone) once read over 10% in a full suite run.
  it("a job that only polls with a short sleep does not work", async () => {
    const job = await startJob("while [ ! -f done.flag ]; do sleep 0.5; done > poll.log 2>&1");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await worked(job, 6_000)).toBe(false);
  }, 15_000);

  it("a job whose own log grows works", async () => {
    const job = await startJob("sleep 30");
    await untilIdle(job);
    expect(await worked(job, 300, () => fs.appendFile(job.logPath, "test 3 of 28 passed\n"))).toBe(
      true
    );
  });

  it.skipIf(process.platform !== "linux")(
    "on Linux, a file the job holds open for writing that grows counts, with no CPU time",
    async () => {
      const job = await startJob("sleep 30 > mutants.log 2>&1");
      await untilIdle(job);
      // Another writer grows the file the sleep holds open: the job's own CPU time stays flat.
      const grow = () => fs.appendFile(path.join(dir, "mutants.log"), "mutant 7 of 28: killed\n");
      expect(await worked(job, 300, grow)).toBe(true);
    }
  );

  it("a job whose group is gone shows only its log", async () => {
    const logPath = path.join(dir, "output.log");
    await fs.writeFile(logPath, "done\n");
    const [activity] = await readJobActivity([{ pgid: 2 ** 22 + 7, logPath }]);
    expect(activity.cpuMsByPid.size).toBe(0);
    expect([...activity.fileBytes]).toEqual([[logPath, 5]]);
  });

  // The source macOS reads; Linux has the same `ps` fields.
  it("ps lists a busy group's members with the CPU time they used", async () => {
    const job = await startJob("while :; do :; done");
    // Linux `ps` counts whole seconds, which a busy host can take a while to give the loop.
    let members = await psMembers(new Set([job.pgid]));
    for (let tries = 0; tries < 100 && (members[0]?.cpuMs ?? 0) === 0; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      members = await psMembers(new Set([job.pgid]));
    }
    expect(members.map((member) => member.pid)).toEqual([job.pgid]);
    expect(members[0].cpuMs).toBeGreaterThan(0);
  }, 15_000);
});

describe("CPU time between two reads", () => {
  const read = (cpuMsByPid: Array<[number, number]>, cpuIncludesReaped = true) => ({
    cpuMsByPid: new Map(cpuMsByPid),
    cpuIncludesReaped,
    fileBytes: new Map<string, number>(),
  });

  // A shell (100) reaped its busy child (101): the child's 1240 ms move into the shell's count.
  it("a child's time that moves to its parent when it exits is not new work", () => {
    expect(
      showsWork(
        read([
          [100, 0],
          [101, 1240],
        ]),
        read([[100, 1250]]),
        4_004
      )
    ).toBe(false);
  });

  it("a child that used CPU and exited since counts as work", () => {
    expect(
      showsWork(
        read([
          [100, 0],
          [101, 1240],
        ]),
        read([[100, 2240]]),
        4_004
      )
    ).toBe(true);
  });

  it("a process that started since counts its whole time", () => {
    expect(
      showsWork(
        read([[100, 0]]),
        read([
          [100, 0],
          [102, 500],
        ]),
        4_004
      )
    ).toBe(true);
  });

  // Without /proc a child's time leaves with it (ps), so nothing is taken off.
  it("where exited children's time is lost, the others' time still counts", () => {
    const before = read(
      [
        [100, 0],
        [101, 1240],
        [103, 0],
      ],
      false
    );
    expect(
      showsWork(
        before,
        read(
          [
            [100, 0],
            [103, 500],
          ],
          false
        ),
        4_004
      )
    ).toBe(true);
  });

  it("an earlier read that saw none of the group counts no CPU time", () => {
    expect(showsWork(read([]), read([[100, 60_000]]), 4_004)).toBe(false);
  });
});

describe("ps CPU time", () => {
  it.each([
    ["0:00.03", 30],
    ["12:34.50", 754_500],
    ["1:02:03", 3_723_000],
    ["2-01:00:00", 176_400_000],
  ])("%s is %d ms", (time, ms) => {
    expect(parsePsCpuMs(time)).toBe(ms);
  });

  it("an unreadable time is none", () => {
    expect(parsePsCpuMs("-")).toBeUndefined();
  });
});
