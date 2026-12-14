import { describe, expect, test } from "bun:test";
import type { BridgeCallRecord } from "@/common/types/stream";
import { BRIDGED_CALL_MAX_WAIT_MS } from "./bridgedCall";
import { holderCommandOf, lostHoldersNotice, lostHoldersOf } from "./lostHolders";

describe("holderCommandOf", () => {
  test.each([
    // A `>` inside a quoted argument is not a redirection.
    ['xum tool task --json \'{"prompt":"a > b"}\' > /tmp/out.md 2>&1 &', "task", "/tmp/out.md"],
    ['cd x && xum tool task --prompt hi >> "$DIR/out file.md" 2>&1', "task", '"$DIR/out file.md"'],
    [
      "xum tool task_send_message --task_id c --wait &> answer.md &",
      "task_send_message",
      "answer.md",
    ],
    ["echo start\nxum tool task --prompt x >out.md\necho done > other.md", "task", "out.md"],
    // stderr only, or a pipe: no file holds its stdout.
    ["xum tool task --prompt hi 2> err.log | tee log.md", "task", null],
  ])("%j sent %s's stdout to %j", (script, toolName, target) => {
    expect(holderCommandOf(script, toolName)?.target).toEqual(target);
  });

  test("finds no command for another tool's name prefix", () => {
    expect(holderCommandOf("xum tool task_send_message --task_id c > a.md", "task")).toBeNull();
  });
});

describe("lostHoldersOf", () => {
  const call = (ts: number, ended: boolean): BridgeCallRecord => ({
    callId: `call-${ts}`,
    messageId: "m",
    parentToolCallId: "b",
    toolName: "task",
    input: {},
    ts,
    processId: null,
    work: { kind: "tasks", taskIds: [`child-${ts}`] },
    result: ended ? { output: {}, ui_only: null, ok: true, ts } : null,
  });

  test("keeps the open calls that could still wait when this process started", () => {
    const startedAt = 10 * BRIDGED_CALL_MAX_WAIT_MS;
    const records = [
      call(startedAt - 1_000, false),
      call(startedAt - 2_000, true),
      call(startedAt - BRIDGED_CALL_MAX_WAIT_MS - 1, false),
      call(startedAt + 1, false),
    ];
    expect(lostHoldersOf(records, startedAt).flatMap((lost) => lost.taskIds)).toEqual([
      `child-${startedAt - 1_000}`,
    ]);
  });
});

describe("lostHoldersNotice", () => {
  test("re-attaches a child whose output went to no file in the foreground, and names what it ran", () => {
    const line = "xum tool task --prompt hi | tee log.md";
    const notice = lostHoldersNotice([
      { taskId: "c1", title: "Probe", command: { line, target: null } },
    ]);
    const reattach = notice.split("\n").find((row) => row.includes("--task_id c1"));
    expect(reattach).toContain("--wait");
    expect(reattach).not.toContain(">>");
    expect(reattach).toContain(line);
  });
});
