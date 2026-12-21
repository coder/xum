import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Bundle the probe with the server. Resolving a C source relative to a packaged CLI can
// otherwise compile code from an unrelated checkout. Node's stat has no APFS private size.
const SOURCE = String.raw`
#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
  struct statfs volume;
  struct stat root;
  if (argc != 2 || statfs(argv[1], &volume) || lstat(argv[1], &root)) return 1;
  if (strcmp(volume.f_fstypename, "apfs")) return puts("unsupported") < 0;
  struct attrlist attrs = { .bitmapcount = ATTR_BIT_MAP_COUNT,
    .commonattr = ATTR_CMN_RETURNED_ATTRS, .forkattr = ATTR_CMNEXT_PRIVATESIZE };
  struct __attribute__((packed)) {
    uint32_t length;
    attribute_set_t returned;
    uint64_t bytes;
  } result;
  char *file = NULL;
  size_t capacity = 0;
  ssize_t n;
  while ((n = getdelim(&file, &capacity, 0, stdin)) > 0) {
    struct stat st;
    if (file[n-1] != 0 || lstat(file, &st) || !S_ISREG(st.st_mode) || st.st_dev != root.st_dev ||
        getattrlist(file, &attrs, &result, sizeof(result), FSOPT_ATTR_CMN_EXTENDED | FSOPT_NOFOLLOW) ||
        result.length != sizeof(result) || !(result.returned.forkattr & ATTR_CMNEXT_PRIVATESIZE)) return 1;
    printf("%llu:%u:%llu\n", (unsigned long long)st.st_ino, st.st_nlink, (unsigned long long)result.bytes);
  }
  return ferror(stdin) || fflush(stdout);
}
`;

function run(file: string, args: string[], input: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin" },
        signal,
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error) reject(new Error(error.message, { cause: error }));
        else resolve(stdout);
      }
    );
    child.stdin?.on("error", reject).end(input);
  });
}

let binary: Promise<string | null> | undefined;

async function compileProbe(): Promise<string | null> {
  // Avoid triggering the macOS developer tools installation prompt on a user's machine.
  await run("/usr/bin/xcode-select", ["-p"], "");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xum-apfs-"));
  const output = path.join(dir, "probe");
  try {
    await run("/usr/bin/cc", ["-O2", "-x", "c", "-", "-o", output], SOURCE);
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
    return output;
  } catch {
    await fs.rm(dir, { recursive: true, force: true });
    return null;
  }
}

export async function apfsPrivateSizes(
  root: string,
  files: string[],
  signal?: AbortSignal
): Promise<string[] | "unsupported" | "unavailable"> {
  if (process.platform !== "darwin") return "unsupported";
  binary ??= compileProbe().catch(() => null);
  const probe = await binary;
  if (!probe || signal?.aborted) return "unavailable";
  return readSizes(probe, root, files, signal);
}

async function readSizes(
  probe: string,
  root: string,
  files: string[],
  signal?: AbortSignal
): Promise<string[] | "unsupported" | "unavailable"> {
  const input = files.concat("").join("\0");
  const result = await run(probe, [root], input, signal).catch(() => null);
  if (result === "unsupported\n") return "unsupported";
  return result === null ? "unavailable" : decodeProbeRows(result, files.length);
}

function decodeProbeRows(output: string, expected: number): string[] | "unavailable" {
  // Each completed record ends in a newline. Reject a truncated last record, even if its count fits.
  const rows = output.split("\n");
  if (rows.pop() !== "" || rows.length !== expected) return "unavailable";
  return rows;
}
