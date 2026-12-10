import { describe, expect, test } from "bun:test";
import { BASH_ONLY_DEFAULT_ASYNC_AFTER_MS } from "@/common/constants/toolLimits";
import { bashInput } from "@/common/utils/tools/bashInput";

describe("bashInput", () => {
  test("a bash-only call maps to the internal view and keeps its async_after_ms", () => {
    expect(
      bashInput({ command: "make test", description: "Run tests", async_after_ms: 0 })
    ).toEqual({
      script: "make test",
      display_name: "Run tests",
      async_after_ms: 0,
      run_in_background: false,
    });
  });

  test("a bash-only call without async_after_ms gets the default, so it never takes the flat deadline", () => {
    // A one-word command is a whole command here; the flat alias check would reject it.
    for (const asyncAfterMs of [undefined, null]) {
      expect(
        bashInput({ command: "ls", description: "List", async_after_ms: asyncAfterMs })
      ).toEqual(
        expect.objectContaining({ script: "ls", async_after_ms: BASH_ONLY_DEFAULT_ASYNC_AFTER_MS })
      );
    }
  });

  test("a stored flat call reads as today, with no async_after_ms", () => {
    const view = bashInput({
      script: "bun run dev",
      display_name: "Dev Server",
      run_in_background: true,
      timeout_secs: 600,
    });
    expect(view).toEqual(
      expect.objectContaining({
        script: "bun run dev",
        display_name: "Dev Server",
        timeout_secs: 600,
      })
    );
    expect(view?.async_after_ms).toBeUndefined();
  });

  test("a flat call that spells script as command keeps its flat fields", () => {
    expect(
      bashInput({ command: "sleep 5 && echo done", display_name: "Wait", timeout_secs: 120 })
    ).toEqual(
      expect.objectContaining({
        script: "sleep 5 && echo done",
        display_name: "Wait",
        timeout_secs: 120,
      })
    );
  });

  test("Anthropic's native shape maps to a bash-only view; a bare restart runs a no-op", () => {
    expect(bashInput({ command: "pwd" })).toEqual(
      expect.objectContaining({ script: "pwd", async_after_ms: BASH_ONLY_DEFAULT_ASYNC_AFTER_MS })
    );
    expect(bashInput({ command: "pwd", restart: false })?.script).toBe("pwd");
    expect(bashInput({ restart: true })?.script).toBe(":");
  });

  test("an input of no bash shape is not a bash input", () => {
    for (const input of [
      null,
      "ls",
      [],
      {},
      { restart: false },
      { description: "x" },
      { script: 1 },
    ]) {
      expect(bashInput(input)).toBeNull();
    }
  });
});
