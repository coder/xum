/**
 * `xum run --output-schema` in process: the flag's schema, the result read back from the run's
 * history, and the one follow-up a run without a result gets. run.outputSchema.test.ts drives
 * the same paths through the real CLI.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createMuxMessage } from "@/common/types/message";
import * as bridgeCallLog from "@/node/services/xumToolBridge/bridgeCallLog";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import {
  collectStructuredResult,
  readOutputSchemaOption,
  readStructuredResult,
} from "./runStructuredResult";

const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};

describe("readOutputSchemaOption", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  test("no flag asks for no result", async () => {
    expect(await readOutputSchemaOption(undefined, "/")).toEqual({
      success: true,
      data: undefined,
    });
  });

  test("takes inline JSON, or @<file> relative to the working directory", async () => {
    const history = await createTestHistoryService();
    cleanups.push(history.cleanup);
    await fs.writeFile(path.join(history.tempDir, "s.json"), JSON.stringify(SCHEMA), "utf-8");

    expect(await readOutputSchemaOption(JSON.stringify(SCHEMA), "/")).toEqual({
      success: true,
      data: SCHEMA,
    });
    expect(await readOutputSchemaOption("@s.json", history.tempDir)).toEqual({
      success: true,
      data: SCHEMA,
    });
  });

  test.each([
    { kind: "a missing file", value: "@/nonexistent/schema.json", reason: "cannot read" },
    { kind: "invalid JSON", value: "{not json", reason: "not valid JSON" },
    { kind: "a scalar root", value: '{"type":"string"}', reason: "not a supported JSON Schema" },
  ])("refuses $kind and says why", async (row) => {
    const read = await readOutputSchemaOption(row.value, "/");
    expect(read.success).toBe(false);
    if (!read.success) expect(read.error).toContain(row.reason);
  });
});

describe("collectStructuredResult", () => {
  const valid = { ok: true as const, result: { answer: "yes" } };
  const missing = {
    ok: false as const,
    diagnostic: "$.structuredOutput: Required property is missing",
  };

  test("a run without a schema, or one that stopped, reads nothing", async () => {
    const read = mock(() => Promise.resolve(valid));
    const askAgain = mock(() => Promise.resolve());
    expect(
      await collectStructuredResult({ schema: undefined, stopped: () => false, read, askAgain })
    ).toBeUndefined();
    expect(
      await collectStructuredResult({ schema: SCHEMA, stopped: () => true, read, askAgain })
    ).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(askAgain).not.toHaveBeenCalled();
  });

  test("a result the run already holds needs no follow-up", async () => {
    const askAgain = mock(() => Promise.resolve());
    const result = await collectStructuredResult({
      schema: SCHEMA,
      stopped: () => false,
      read: () => Promise.resolve(valid),
      askAgain,
    });
    expect(result).toEqual(valid.result);
    expect(askAgain).not.toHaveBeenCalled();
  });

  test("a missing result gets one follow-up that names the tool and the finding", async () => {
    const reads = [missing, valid];
    const prompts: string[] = [];
    const result = await collectStructuredResult({
      schema: SCHEMA,
      stopped: () => false,
      read: () => Promise.resolve(reads.shift() ?? missing),
      askAgain: (prompt) => {
        prompts.push(prompt);
        return Promise.resolve();
      },
    });
    expect(result).toEqual(valid.result);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("agent_report");
    expect(prompts[0]).toContain("$.structuredOutput");
  });

  test("still no result after the follow-up fails the run, unless the budget stopped it", async () => {
    const run = (stoppedAfterFollowUp: boolean) => {
      let followedUp = false;
      return collectStructuredResult({
        schema: SCHEMA,
        stopped: () => followedUp && stoppedAfterFollowUp,
        read: () => Promise.resolve(missing),
        askAgain: () => {
          followedUp = true;
          return Promise.resolve();
        },
      });
    };
    let failure: unknown;
    try {
      await run(false);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("$.structuredOutput");
    expect(await run(true)).toBeUndefined();
  });
});

describe("readStructuredResult", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  const reportCall = (toolCallId: string, input: unknown, success = true) => ({
    type: "dynamic-tool" as const,
    toolCallId,
    toolName: "agent_report",
    input,
    state: "output-available" as const,
    output: success
      ? { success: true, message: "Structured output recorded." }
      : { success: false, message: "Structured output failed schema validation." },
  });

  async function readFrom(calls: Array<ReturnType<typeof reportCall> | null>) {
    const history = await createTestHistoryService();
    cleanups.push(history.cleanup);
    for (const [index, call] of calls.entries()) {
      const message = createMuxMessage(
        `assistant-${index}`,
        "assistant",
        call == null ? `step ${index}` : "",
        { timestamp: index },
        call == null ? [] : [call]
      );
      expect((await history.historyService.appendToHistory("run-ws", message)).success).toBe(true);
    }
    return readStructuredResult({
      historyService: history.historyService,
      workspaceId: "run-ws",
      sessionDir: path.join(history.tempDir, "sessions", "run-ws"),
      schema: SCHEMA,
    });
  }

  test("takes the newest successful agent_report call", async () => {
    expect(
      await readFrom([reportCall("a", { answer: "old" }), reportCall("b", { answer: "new" })])
    ).toEqual({ ok: true, result: { answer: "new" } });
  });

  test("a newer failed call hides an older success, so a stale result is never reused", async () => {
    const read = await readFrom([
      reportCall("a", { answer: "old" }),
      reportCall("b", { answer: 1 }, false),
    ]);
    expect(read.ok).toBe(false);
  });

  test("reads the bridge-call log once, however many turns it searches", async () => {
    // A long bash-only run without a result: each read of the log parses all of it.
    const reads = spyOn(bridgeCallLog, "readBridgeCalls");
    cleanups.push(() => Promise.resolve(reads.mockRestore()));
    const read = await readFrom(Array.from({ length: 20 }, () => null));
    expect(read.ok).toBe(false);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  test("names every failure of the run's own schema, which the user wrote", async () => {
    // A model-supplied task schema stops at its first error; --output-schema's does not.
    const read = await readFrom([reportCall("a", { answer: 1, extra: true })]);
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.diagnostic).toContain("$.answer");
      expect(read.diagnostic).toContain("$.extra");
    }
  });

  test("a run without any call reports the missing result", async () => {
    const read = await readFrom([]);
    expect(read).toMatchObject({ ok: false });
    if (!read.ok) expect(read.diagnostic).toContain("$.structuredOutput");
  });
});
