import { describe, expect, test } from "bun:test";
import { resolveXumCliLaunch } from "./shim";

describe("resolveXumCliLaunch", () => {
  test("runs the router the process started from, as Node under Electron", () => {
    expect(
      resolveXumCliLaunch("/app/xum/dist/cli/index.js", "/usr/bin/node", { node: "22" } as never)
    ).toEqual({ execPath: "/usr/bin/node", entry: "/app/xum/dist/cli/index.js", electron: false });
    expect(
      resolveXumCliLaunch("/X.app/Resources/app.asar/dist/cli/index.js", "/X.app/MacOS/Xum", {
        electron: "33",
      } as never)?.electron
    ).toBe(true);
  });

  test("a process that did not start from the router (the Docker server bundle) has no CLI", () => {
    expect(resolveXumCliLaunch("/app/dist/runtime/server-bundle.js")).toBeNull();
    expect(resolveXumCliLaunch(undefined)).toBeNull();
  });
});
