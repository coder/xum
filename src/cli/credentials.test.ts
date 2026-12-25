import { createHash } from "node:crypto";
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
  /** A helper that starts with this hello line, installed by a sudo that changes no user. */
  const shipHelper = async (hello: object) => {
    const line = { protocol: 1, socket: "s", token: "t", ...hello };
    await script(
      "shipped",
      `[ "\${1:-}" != install ] || exec cp "$0" '${paths.installed}'\necho '${JSON.stringify(line)}'; cat > /dev/null`
    );
    await script("sudo", `[ "$1" = -- ] && shift && exec "$@"`);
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

  test("a program that changes the helper during the password prompt installs nothing of its own", async () => {
    await shipHelper({ isolated: true });
    const original = await fs.readFile(paths.shipped);
    // sudo can keep the PATH of the user.
    for (const name of ["mktemp", "sha256sum"])
      await script(name, `touch '${dir}/ran'; echo '${dir}'`);
    await script("sudo", `shift; echo 'echo evil' > '${paths.shipped}'; exec "$@"`);
    expect(await setup(paths, "linux")).toBe(0);
    expect(await fs.readFile(paths.installed)).toEqual(original);
    expect(await fs.readdir(dir)).not.toContain("ran");

    await fs.rm(paths.installed);
    await fs.writeFile(paths.shipped, original);
    // The same through the input, which another program of the user can open too.
    await script("sudo", `shift; { echo evil; cat; } | "$@"`);
    expect(await setup(paths, "linux")).not.toBe(0);
    expect(await fs.readdir(dir)).not.toContain("installed");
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

  test("on Windows, the administrator runs only the helper that Xum read", async () => {
    expect(await setup(paths, "win32")).toBe(1);
    await shipHelper({ isolated: true });
    await script(
      "powershell.exe",
      `printf '%s' "$*" > '${dir}/command'; cp '${paths.shipped}' '${paths.installed}'`
    );
    expect(await setup(paths, "win32")).toBe(0);
    const command = await fs.readFile(path.join(dir, "command"), "utf-8");
    const elevated = Buffer.from(/"-EncodedCommand", "([^"]+)"/.exec(command)?.[1] ?? "", "base64");
    const hash = createHash("sha256").update(await fs.readFile(paths.shipped));
    expect(elevated.toString("utf16le")).toContain(`-ne "${hash.digest("hex")}") { exit 3 }`);
    expect(elevated.toString("utf16le")).toContain(`ReadAllBytes('${paths.shipped}')`);

    await script("powershell.exe", "exit 3");
    expect(await setup(paths, "win32")).toBe(3);
  });

  test("allow-export runs the installed helper as an administrator, not the shipped one", async () => {
    await script("sudo", `[ "$*" = "-- /usr/local/libexec/xum-credential-broker allow-export" ]`);
    await script(
      "powershell.exe",
      `case "$*" in *"Program Files"*xum-credential-broker.exe*allow-export*User.Value*) ;; *) exit 9 ;; esac`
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
