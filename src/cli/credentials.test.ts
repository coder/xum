import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { allowExport, setup } from "./credentials";

// Root installs without sudo, into the real folder.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("setup", () => {
  const savedPath = process.env.PATH;
  let dir: string;
  let paths: { shipped: string; installed: string };
  const errors = spyOn(console, "error");
  const logs = spyOn(console, "log");

  const script = (name: string, body: string) =>
    fs.writeFile(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  /** A helper that starts with this hello line, installed by a sudo that only copies it. */
  const shipHelper = async (hello: object) => {
    const line = { protocol: 1, socket: "s", token: "t", ...hello };
    await script("shipped", `echo '${JSON.stringify(line)}'; cat > /dev/null`);
    await script("sudo", `[ "$1 $3" = "-- install" ] && cp "$2" '${paths.installed}'`);
  };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "xum-setup-test-"));
    paths = { shipped: path.join(dir, "shipped"), installed: path.join(dir, "installed") };
    process.env.PATH = `${dir}${path.delimiter}${savedPath ?? ""}`;
    errors.mockClear().mockImplementation(() => undefined);
    logs.mockImplementation(() => undefined);
  });
  afterEach(async () => {
    process.env.PATH = savedPath;
    await fs.rm(dir, { recursive: true, force: true });
  });

  afterAll(() => {
    errors.mockRestore();
    logs.mockRestore();
  });

  test("installs the helper as an administrator and checks that it protects keys", async () => {
    await shipHelper({ isolated: true });
    expect(await setup(paths, "linux")).toBe(0);
    expect(await fs.readFile(paths.installed)).toEqual(await fs.readFile(paths.shipped));
  });

  test("fails with the reason when the installed helper does not protect keys here", async () => {
    await shipHelper({ isolated: false, reason: "no-new-privileges" });
    expect(await setup(paths, "linux")).toBe(1);
    expect(String(errors.mock.calls)).toContain("no-new-privileges");
  });

  test("fails when the administrator refuses or the build has no helper", async () => {
    expect(await setup(paths, "linux")).toBe(1);
    await shipHelper({ isolated: true });
    await script("sudo", "exit 3");
    expect(await setup(paths, "linux")).toBe(3);
  });

  test("installs the service on Windows after the prompt for an administrator", async () => {
    expect(await setup(paths, "win32")).toBe(1);
    await shipHelper({ isolated: true });
    await script("powershell.exe", `[ "$XUM_HELPER" = '${paths.shipped}' ]`);
    expect(await setup(paths, "win32")).toBe(0);
    await script("powershell.exe", "exit 1");
    expect(await setup(paths, "win32")).toBe(1);
    expect(String(errors.mock.lastCall)).toContain(paths.shipped);
  });

  test("allow-export runs the installed helper as an administrator, not the shipped one", async () => {
    await script("sudo", `[ "$*" = "-- /usr/local/libexec/xum-credential-broker allow-export" ]`);
    await script(
      "powershell.exe",
      `case "$XUM_HELPER$*" in *"Program Files"*xum-credential-broker.exe*allow-export*User.Value*) ;; *) exit 9 ;; esac`
    );
    expect(await allowExport("linux")).toBe(0);
    expect(await allowExport("win32")).toBe(0);
  });

  test("installs nothing on other systems", async () => {
    await shipHelper({ isolated: true });
    expect([await setup(paths, "darwin"), await setup(paths, "freebsd")]).toEqual([0, 1]);
    expect(await fs.readdir(dir)).not.toContain("installed");
  });
});
