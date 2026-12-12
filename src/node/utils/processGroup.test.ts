import { describe, expect, it, spyOn } from "bun:test";
import { spawn, type ChildProcessByStdio } from "child_process";
import * as fs from "fs/promises";
import * as fsPromises from "node:fs/promises";
import type { Readable } from "stream";
import {
  checkProcessGroup,
  listProcessGroupMembers,
  psGroupMembers,
  watchProcessGroupDrain,
} from "./processGroup";

type Shell = ChildProcessByStdio<null, Readable, null>;

/** Runs `script` in bash in a new process group, with the first line it prints. */
async function startGroup(script: string): Promise<{ shell: Shell; firstLine: string }> {
  const shell = spawn("bash", ["-c", script], {
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const firstLine = await new Promise<string>((resolve, reject) => {
    let out = "";
    shell.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const end = out.indexOf("\n");
      if (end >= 0) resolve(out.slice(0, end));
    });
    shell.once("error", reject);
  });
  return { shell, firstLine };
}

function stopGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Gone already.
  }
}

/** Linux /proc state of `pid` ("Z" for a zombie), or undefined once it is gone. */
async function procState(pid: number): Promise<string | undefined> {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
  } catch {
    return undefined;
  }
}

async function waitUntil(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe.skipIf(process.platform === "win32")("process groups", () => {
  it("a group with a running process is live and lists it, until it is killed", async () => {
    const { shell } = await startGroup("echo ready; sleep 5 & sleep 5 & wait");
    const pgid = shell.pid!;
    try {
      const check = checkProcessGroup(pgid);
      if (check == null) throw new Error("Expected a check on Unix");

      expect(await check.hasLiveProcess()).toBe(true);
      const members = await listProcessGroupMembers(pgid, 2);
      expect(members.total).toBe(3);
      expect(members.listed).toHaveLength(2);
      const all = await listProcessGroupMembers(pgid, 10);
      expect(all.listed.map((member) => member.command).sort()).toEqual([
        "bash -c echo ready; sleep 5 & sleep 5 & wait",
        "sleep 5",
        "sleep 5",
      ]);
      // The `ps` listing (platforms without /proc) finds the same processes.
      expect(await psGroupMembers(pgid)).toEqual([...all.listed]);

      const drain = watchProcessGroupDrain(check);
      expect(drain.isDrained()).toBe(false);
      stopGroup(pgid);
      await drain.drained;
      expect(drain.isDrained()).toBe(true);
      expect(await check.hasLiveProcess()).toBe(false);
      expect(await listProcessGroupMembers(pgid, 10)).toEqual({ listed: [], total: 0 });
    } finally {
      stopGroup(pgid);
    }
  });

  // The official Docker image runs Xum as PID 1 with no init, so an orphan that exits stays a
  // zombie, and a signal to a group of zombies still succeeds.
  it.skipIf(process.platform !== "linux")(
    "a group whose only process left is a zombie is drained",
    async () => {
      // The `&` child moves to a group of its own and exits; its parent, now `sleep`, never
      // reaps it.
      const { shell, firstLine } = await startGroup(`setsid sh -c 'echo $$' & exec sleep 5`);
      const pgid = Number(firstLine);
      try {
        await waitUntil(async () => (await procState(pgid)) === "Z");
        // Calibration: the signal probe alone counts the zombie as alive.
        expect(() => process.kill(-pgid, 0)).not.toThrow();
        const check = checkProcessGroup(pgid);
        if (check == null) throw new Error("Expected a check on Linux");

        expect(await check.hasLiveProcess()).toBe(false);
        await watchProcessGroupDrain(check).drained;
        expect(await listProcessGroupMembers(pgid, 10)).toEqual({ listed: [], total: 0 });
        expect(await psGroupMembers(pgid)).toEqual([]);
      } finally {
        shell.kill("SIGKILL");
      }
    }
  );

  it.skipIf(process.platform !== "linux")(
    "a scan that cannot open a process's stat file keeps the group live",
    async () => {
      const { shell, firstLine } = await startGroup("echo $$; exec sleep 30");
      const pgid = Number(firstLine);
      const readFile = fsPromises.readFile;
      // Out of file descriptors (EMFILE): the scan proves nothing about the group.
      const reads = spyOn(fsPromises, "readFile").mockImplementation(((
        file: Parameters<typeof readFile>[0],
        options: Parameters<typeof readFile>[1]
      ) =>
        typeof file === "string" && file.endsWith("/stat")
          ? Promise.reject(Object.assign(new Error("EMFILE"), { code: "EMFILE" }))
          : readFile(file, options)) as typeof readFile);
      try {
        expect(await checkProcessGroup(pgid)?.hasLiveProcess()).toBe(true);
        expect(reads).toHaveBeenCalled();
      } finally {
        reads.mockRestore();
        stopGroup(pgid);
        shell.kill("SIGKILL");
      }
    }
  );

  it.skipIf(process.platform !== "linux")(
    "a scan whose listing missed a live process does not drain the group",
    async () => {
      const { shell, firstLine } = await startGroup("echo $$; exec sleep 30");
      const pgid = Number(firstLine);
      const readdir = fsPromises.readdir;
      let listings = 0;
      // The first listing misses the group's process, as one taken just before a member forked
      // a child and exited would.
      const lists = spyOn(fsPromises, "readdir").mockImplementation((async (
        dir: Parameters<typeof readdir>[0]
      ) => {
        const entries = await readdir(dir);
        listings++;
        return listings === 1 ? entries.filter((entry) => entry !== String(pgid)) : entries;
      }) as unknown as typeof readdir);
      try {
        expect(await checkProcessGroup(pgid)?.hasLiveProcess()).toBe(true);
        expect(listings).toBe(2);
      } finally {
        lists.mockRestore();
        stopGroup(pgid);
        shell.kill("SIGKILL");
      }
    }
  );
});
