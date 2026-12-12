import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { restoreDomGlobals, saveDomGlobals } from "../../../../tests/ui/domGlobals";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { GlobalWindow } from "happy-dom";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import { BackgroundBashProvider } from "@/browser/contexts/BackgroundBashContext";
import { BASH_DEFAULT_TIMEOUT_SECS } from "@/common/constants/toolLimits";
import type { BashToolResult } from "@/common/types/tools";
import { createDisplayOnlyFilePart } from "@/common/utils/attachments/displayOnlyFileParts";
import { BashToolCall, StoredBashToolCall } from "./BashToolCall";

let windowInstance: GlobalWindow | null = null;

beforeEach(() => {
  saveDomGlobals();
  windowInstance = new GlobalWindow();
  globalThis.window = windowInstance as unknown as Window & typeof globalThis;
  globalThis.document = windowInstance.document as unknown as Document;
});

afterEach(() => {
  cleanup();
  void windowInstance?.happyDOM.abort();
  windowInstance = null;
  restoreDomGlobals();
});

function renderExpanded(result: unknown) {
  const view = render(
    <TooltipProvider>
      <BackgroundBashProvider workspaceId="ws-test">
        <BashToolCall
          workspaceId="ws-test"
          toolCallId="call-1"
          args={{
            script: "rm -rf build",
            run_in_background: false,
            timeout_secs: 30,
            display_name: "Clean",
          }}
          // The runtime shape a blocking hook returns; the static type does not admit it (#6044).
          result={result as BashToolResult}
          status="failed"
        />
      </BackgroundBashProvider>
    </TooltipProvider>
  );
  fireEvent.click(view.getByText("rm -rf build"));
  return view;
}

function renderCollapsed(result: BashToolResult) {
  return render(
    <TooltipProvider>
      <BackgroundBashProvider workspaceId="ws-test">
        <BashToolCall
          workspaceId="ws-test"
          toolCallId="call-sandboxed"
          args={{
            script: "make install",
            run_in_background: false,
            timeout_secs: 30,
            display_name: "Install",
          }}
          result={result}
          status="failed"
        />
      </BackgroundBashProvider>
    </TooltipProvider>
  );
}

function renderStored(args: unknown, result: BashToolResult) {
  return render(
    <TooltipProvider>
      <BackgroundBashProvider workspaceId="ws-test">
        <StoredBashToolCall
          workspaceId="ws-test"
          toolCallId="call-stored"
          args={args}
          result={result}
          status="completed"
        />
      </BackgroundBashProvider>
    </TooltipProvider>
  );
}

function sandboxedResult(sandboxDenials?: string[]): BashToolResult {
  return {
    success: false,
    error: "Command exited with code 1",
    output: "",
    exitCode: 1,
    wall_duration_ms: 5,
    ...(sandboxDenials ? { sandboxDenials } : {}),
  };
}

describe("BashToolCall", () => {
  test("a sandbox denial shows the badge and a line naming what was blocked, even collapsed", () => {
    const lines = [
      ["write /Users/me/.zshrc", "/Users/me/.zshrc"],
      ["read /Users/me/.ssh/id_rsa", "/Users/me/.ssh/id_rsa"],
      ["network paste.example.net", "paste.example.net"],
      ["mach-lookup com.apple.foo", "mach-lookup com.apple.foo"],
    ].map(([denial, target]) => {
      const view = renderCollapsed(sandboxedResult([denial, "write /tmp/other"]));
      expect(view.getByText("Sandbox")).toBeDefined();
      const line = view.getByText(
        (_, element) =>
          element?.textContent?.includes(target) === true && element.childElementCount === 0
      );
      // The first denial is named; the others are counted, not listed.
      expect(line.textContent).toContain("1 more");
      expect(line.textContent).not.toContain("/tmp/other");
      cleanup();
      return line.textContent?.replace(target, "<target>");
    });
    // Each kind explains itself in its own words.
    expect(new Set(lines).size).toBe(lines.length);
  });

  test("a command the sandbox did not block shows no badge", () => {
    for (const denials of [undefined, []]) {
      expect(renderCollapsed(sandboxedResult(denials)).queryByText("Sandbox")).toBeNull();
      cleanup();
    }
  });

  test("shows why a hook blocked the call: { error } without success (#6044)", () => {
    const view = renderExpanded({ error: "Blocked by hook: rm is not allowed here" });
    expect(view.getByText("Error")).toBeDefined();
    expect(view.getByText("Blocked by hook: rm is not allowed here")).toBeDefined();
  });

  test("a failed command still shows its error; an empty error shows no box", () => {
    const failed = renderExpanded({
      success: false,
      error: "Command exited with code 1",
      output: "",
      exitCode: 1,
      wall_duration_ms: 5,
    });
    expect(failed.getByText("Command exited with code 1")).toBeDefined();
    cleanup();
    expect(renderExpanded({ error: "" }).queryByText("Error")).toBeNull();
  });

  test("a primitive result (0, false) renders without throwing", () => {
    for (const result of [0, false]) {
      const view = renderExpanded(result);
      expect(view.getByText("Script")).toBeDefined();
      expect(view.queryByText("Error")).toBeNull();
      cleanup();
    }
  });

  test("a stored bash-only call shows its command and description, and no kill deadline", () => {
    const done = { success: true, output: "ok", exitCode: 0, wall_duration_ms: 2_000 } as const;
    const view = renderStored(
      { command: "make test", description: "Run tests", async_after_ms: 5_000 },
      done
    );
    expect(view.getByText("make test")).toBeDefined();
    expect(view.getByText("Run tests")).toBeDefined();
    expect(view.container.textContent).not.toContain("timeout:");
    cleanup();
    // A flat call keeps the deadline it ran under.
    const flat = renderStored({ script: "make test", display_name: "Run tests" }, done);
    expect(flat.container.textContent).toContain(`timeout: ${BASH_DEFAULT_TIMEOUT_SECS}s`);
  });

  test("the SDK JSON container shape still shows the hook's reason", () => {
    const view = renderExpanded({ type: "json", value: { error: "Blocked by hook: wrapped" } });
    expect(view.getByText("Blocked by hook: wrapped")).toBeDefined();
  });
});

// Bash-only: a bash card that ran `xum tool` calls (from the side log). attach_file's file has no
// card of its own, so the bash card is the only place it can show.
describe("a bash-only bash card that made xum tool calls", () => {
  const markdown = "# Release Notes\n\n- Added a preview.\n";
  const script =
    "xum tool todo_write --input @plan.json\nxum tool attach_file --path notes.md\nxum tool notify";

  function renderBashOnly() {
    return render(
      <TooltipProvider>
        <BackgroundBashProvider workspaceId="ws-test">
          <StoredBashToolCall
            workspaceId="ws-test"
            toolCallId="call-bridged"
            args={{ command: script, description: "Plan, attach and notify" }}
            result={{ success: true, output: "done\n", exitCode: 0, wall_duration_ms: 3 }}
            status="completed"
            nestedCalls={[
              {
                toolCallId: "xumtool-todo",
                toolName: "todo_write",
                input: { todos: [] },
                state: "output-available",
                output: { success: true },
              },
              {
                toolCallId: "xumtool-attach",
                toolName: "attach_file",
                input: { path: "notes.md" },
                state: "output-available",
                output: {
                  type: "content",
                  value: [
                    { type: "text", text: "[File shown to user: notes.md]" },
                    createDisplayOnlyFilePart({
                      data: Buffer.from(markdown).toString("base64"),
                      mediaType: "text/markdown",
                      filename: "notes.md",
                      size: Buffer.byteLength(markdown),
                    }),
                  ],
                },
              },
              {
                toolCallId: "xumtool-notify",
                toolName: "notify",
                input: { title: "Done" },
                state: "input-available",
              },
            ]}
          />
        </BackgroundBashProvider>
      </TooltipProvider>
    );
  }

  /** What the card lists of its calls: rows that name a call, and status chips. */
  function callRows(view: ReturnType<typeof render>) {
    return {
      named: view.queryAllByText(/^xum tool (todo_write|attach_file|notify)$/).length,
      statuses: view.queryAllByText(/^(completed|executing|failed)$/).length,
    };
  }

  test("lists no row or status per xum tool call, collapsed or expanded", () => {
    const view = renderBashOnly();
    // The bash call's own status is the one status the card shows.
    expect(callRows(view)).toEqual({ named: 0, statuses: 1 });
    fireEvent.click(view.getByText("Plan, attach and notify"));
    expect(view.getByText("Output")).toBeTruthy();
    expect(callRows(view)).toEqual({ named: 0, statuses: 1 });
  });

  test("shows the file its attach_file call showed the user, collapsed and expanded", () => {
    const view = renderBashOnly();
    expect(view.getByText(/Release Notes/)).toBeTruthy();
    expect(callRows(view)).toEqual({ named: 0, statuses: 1 });
    fireEvent.click(view.getByText("Plan, attach and notify"));
    expect(view.getByText("Output")).toBeTruthy();
    expect(view.getAllByText(/Release Notes/)).toHaveLength(1);
    expect(callRows(view)).toEqual({ named: 0, statuses: 1 });
  });
});
