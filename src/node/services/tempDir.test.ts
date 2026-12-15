import { expect, test } from "bun:test";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { DisposableTempDir } from "@/node/services/tempDir";

// `xum run`, `xum workflow` and the IPC bash call make their roots here, so a TMPDIR that names a
// folder that does not exist yet must still work, as it did before mkdtemp.
test("DisposableTempDir makes the system temp folder when TMPDIR names a missing one", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "xum-tempdir-test-"));
  const saved = process.env.TMPDIR;
  const missing = path.join(base, "not", "made", "yet");
  process.env.TMPDIR = missing;
  try {
    expect(os.tmpdir()).toBe(missing);
    using dir = new DisposableTempDir("missing-tmpdir");
    expect(path.dirname(dir.path)).toBe(missing);
    expect((await fs.stat(dir.path)).isDirectory()).toBe(true);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    await fs.rm(base, { recursive: true, force: true });
  }
});
