import { describe, expect, it } from "bun:test";
import { spawn } from "child_process";
import { SSHRuntime } from "./SSHRuntime";
import type { SSHTransport } from "./transports";

/** An SSH transport whose host is a local bash with HOME set to `home`. */
function localBashTransport(home: string): SSHTransport {
  return {
    spawnRemoteProcess: (command) =>
      Promise.resolve({
        process: spawn("bash", ["-c", command], {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
          stdio: ["pipe", "pipe", "pipe"],
        }),
      }),
    isConnectionFailure: () => false,
    acquireConnection: () => Promise.resolve(),
    getConfig: () => ({ host: "test" }),
    createPtySession: () => Promise.reject(new Error("no PTY in this test")),
    openReverseForward: () => Promise.reject(new Error("no reverse forward in this test")),
  };
}

describe("SSHRuntime.resolvePath", () => {
  it.skipIf(process.platform === "win32")(
    "keeps a blank that ends the last name of a ~ path, so it names the same file",
    async () => {
      const home = "/home/u";
      const runtime = new SSHRuntime(
        { host: "test", srcBaseDir: "/src" },
        localBashTransport(home)
      );
      const asked = ["~", "~/x", "~/x ", "~/my docs/x  "];
      const resolved = await Promise.all(asked.map((filePath) => runtime.resolvePath(filePath)));
      expect(resolved).toEqual([home, `${home}/x`, `${home}/x `, `${home}/my docs/x  `]);
    }
  );
});
