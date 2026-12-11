import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "fs";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { AGENT_INTERFACE_STATUS_ARTIFACT } from "@/common/constants/artifacts";
import type { CompletedMessagePart } from "@/common/types/stream";
import type { NestedToolCall } from "@/common/orpc/schemas/message";
import { bashCallKey } from "@/common/utils/tools/bridgeCalls";
import {
  AGENT_INTERFACE_STATUS_TEMPLATE,
  needsStatusPageTurnEndNudge,
  prepareAgentInterfaceStatusPage,
} from "./agentInterfaceStatusPage";
import type { ArtifactsLocation } from "./artifactsOperations";
import { transformMCPResult } from "./mcpResultTransform";

const ALL_ON = {
  scratchDirSet: true,
  artifactsEnabled: true,
  agentInterfaceEnabled: true,
  sideChat: false,
  compactionRequest: false,
};

describe("prepareAgentInterfaceStatusPage", () => {
  let scratchDir: string;
  let artifactsDir: string;
  let location: ArtifactsLocation;
  const statusPath = () => path.join(artifactsDir, AGENT_INTERFACE_STATUS_ARTIFACT);
  const prepare = (flags: typeof ALL_ON) =>
    prepareAgentInterfaceStatusPage({ ...flags, resolveLocation: () => Promise.resolve(location) });

  beforeEach(async () => {
    scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-interface-seed-"));
    artifactsDir = path.join(scratchDir, "artifacts");
    location = { kind: "host", dir: artifactsDir };
  });

  afterEach(async () => {
    await fs.rm(scratchDir, { recursive: true, force: true });
  });

  test("writes the template when the status page is missing", async () => {
    expect(await prepare(ALL_ON)).not.toBeNull();
    expect(await fs.readFile(statusPath(), "utf8")).toBe(AGENT_INTERFACE_STATUS_TEMPLATE);
  });

  test("never overwrites a page the agent wrote", async () => {
    await fs.mkdir(artifactsDir);
    await fs.writeFile(statusPath(), "<p>agent status</p>");
    expect(await prepare(ALL_ON)).not.toBeNull();
    expect(await fs.readFile(statusPath(), "utf8")).toBe("<p>agent status</p>");
  });

  test.each([
    { ...ALL_ON, artifactsEnabled: false },
    { ...ALL_ON, agentInterfaceEnabled: false },
    { ...ALL_ON, scratchDirSet: false },
    { ...ALL_ON, sideChat: true },
    { ...ALL_ON, compactionRequest: true },
  ])(
    "is inactive and writes nothing unless both flags are on in a main chat turn that is not a compaction, with a scratch dir (%o)",
    async (flags) => {
      expect(await prepare(flags)).toBeNull();
      expect(existsSync(statusPath())).toBe(false);
    }
  );

  test("a failing location does not throw into the turn", async () => {
    const active = prepareAgentInterfaceStatusPage({
      ...ALL_ON,
      resolveLocation: () => Promise.reject(new Error("runtime unreachable")),
    });
    expect(await active).not.toBeNull();
  });
});

describe("needsStatusPageTurnEndNudge", () => {
  let scratchDir: string;
  let artifactsDir: string;
  const statusPath = () => path.join(artifactsDir, AGENT_INTERFACE_STATUS_ARTIFACT);
  const startTurn = () =>
    prepareAgentInterfaceStatusPage({
      ...ALL_ON,
      resolveLocation: () => Promise.resolve({ kind: "host", dir: artifactsDir }),
    });
  const writePage = async (content: string) => {
    await fs.mkdir(artifactsDir, { recursive: true });
    await fs.writeFile(statusPath(), content);
  };
  const toolCall = (output: unknown): CompletedMessagePart => ({
    type: "dynamic-tool",
    toolCallId: "bash-1",
    toolName: "bash",
    input: { script: "make test" },
    state: "output-available",
    output,
  });
  const statusUpdate = (output: unknown): CompletedMessagePart & { toolName: string } => ({
    type: "dynamic-tool",
    toolCallId: "status-1",
    toolName: "status_update",
    input: { update: "Fixing the build" },
    state: "output-available",
    output,
  });
  const ranTools: CompletedMessagePart[] = [
    toolCall({ success: true }),
    { type: "text", text: "Done." },
  ];
  const nestedTools: CompletedMessagePart[] = [
    {
      type: "dynamic-tool",
      toolCallId: "code-1",
      toolName: "code_execution",
      input: { code: "" },
      state: "output-available",
      // The code failed after its nested call succeeded: the nested call alone counts.
      output: { success: false, error: "TypeError" },
      nestedCalls: [
        {
          toolCallId: "bash-1",
          toolName: "bash",
          input: { script: "make test" },
          state: "output-available",
          output: { success: true },
        },
      ],
    },
  ];
  const failedTools: CompletedMessagePart[] = [toolCall({ success: false, error: "exit 2" })];
  const screenshot = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
  const textOnly: CompletedMessagePart[] = [{ type: "text", text: "Hello." }];

  beforeEach(async () => {
    scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-interface-nudge-"));
    artifactsDir = path.join(scratchDir, "artifacts");
  });

  afterEach(async () => {
    await fs.rm(scratchDir, { recursive: true, force: true });
  });

  test.each([
    {
      name: "a tool-free turn left the placeholder",
      agentPage: false,
      parts: textOnly,
      nudge: true,
    },
    {
      name: "a turn that ran tools left the page unchanged",
      agentPage: true,
      parts: ranTools,
      nudge: true,
    },
    {
      name: "a nested tool call left the page unchanged",
      agentPage: true,
      parts: nestedTools,
      nudge: true,
    },
    {
      name: "a tool call with an MCP-shaped result (no success marker) left the page unchanged",
      agentPage: true,
      parts: [toolCall({ content: [{ type: "text", text: "Created CODAGT-12" }] })],
      nudge: true,
    },
    {
      name: "an MCP call with an image result left the page unchanged",
      agentPage: true,
      parts: [toolCall(transformMCPResult({ content: [screenshot] }))],
      nudge: true,
    },
    {
      name: "a failed MCP call with an image result left the page unchanged",
      agentPage: true,
      parts: [
        toolCall(
          transformMCPResult({
            content: [{ type: "text", text: "capture failed" }, screenshot],
            isError: true,
          })
        ),
      ],
      nudge: false,
    },
    {
      name: "a tool-free turn left the agent's page unchanged",
      agentPage: true,
      parts: textOnly,
      nudge: false,
    },
    {
      name: "a failed tool call left the page unchanged",
      agentPage: true,
      parts: failedTools,
      nudge: false,
    },
  ])("$name: nudge $nudge", async (row) => {
    if (row.agentPage) await writePage("<p>Fixing the build</p>");
    const turn = await startTurn();
    expect(
      await needsStatusPageTurnEndNudge({
        viewEnabled: true,
        turn: turn ?? undefined,
        parts: row.parts,
      })
    ).toBe(row.nudge);
  });

  test("a turn that updated the page gets no nudge", async () => {
    const turn = await startTurn();
    await writePage("<p>Build fixed</p>");
    expect(
      await needsStatusPageTurnEndNudge({
        viewEnabled: true,
        turn: turn ?? undefined,
        parts: ranTools,
      })
    ).toBe(false);
  });

  test("in status page agent mode, a turn that sent status_update gets no nudge", async () => {
    // The placeholder at turn end: the status page agent may not have applied the update yet.
    const turn = await startTurn();
    expect(
      await needsStatusPageTurnEndNudge({
        viewEnabled: true,
        turn: turn == null ? undefined : { ...turn, statusPageAgent: true },
        parts: [...ranTools, statusUpdate({ success: true, queued: true })],
      })
    ).toBe(false);
  });

  // Bash-only: `xum tool status_update` has no part of its own; the side log holds it under the
  // bash call that ran it.
  test.each([
    { name: "sent status_update", output: { success: true, queued: true }, nudge: false },
    { name: "refused status_update", output: { success: false, error: "disabled" }, nudge: true },
  ])(
    "in status page agent mode, a bash-only turn whose bash call $name: nudge $nudge",
    async (row) => {
      const turn = await startTurn();
      const { type: _type, ...call } = statusUpdate(row.output);
      const read = () =>
        Promise.resolve(new Map([[bashCallKey("m1", "bash-1"), [call as NestedToolCall]]]));
      expect(
        await needsStatusPageTurnEndNudge({
          viewEnabled: true,
          turn: turn == null ? undefined : { ...turn, statusPageAgent: true },
          parts: ranTools,
          bridgedCalls: { messageId: "m1", read },
        })
      ).toBe(row.nudge);
    }
  );

  test.each([
    { name: "a refused status_update", agentPage: false, statusPageAgent: true },
    {
      name: "a status_update outside status page agent mode",
      agentPage: true,
      statusPageAgent: false,
    },
  ])("a turn that ran tools and made $name is nudged", async (row) => {
    if (row.agentPage) await writePage("<p>Fixing the build</p>");
    const turn = await startTurn();
    const sent = statusUpdate(
      row.statusPageAgent ? { success: false, error: "disabled" } : { success: true }
    );
    expect(
      await needsStatusPageTurnEndNudge({
        viewEnabled: true,
        turn: turn == null ? undefined : { ...turn, statusPageAgent: row.statusPageAgent },
        parts: [...ranTools, sent],
      })
    ).toBe(true);
  });

  test.each([
    {
      name: "the placeholder an earlier release seeded with another comment",
      page: AGENT_INTERFACE_STATUS_TEMPLATE.replace(/<!--[\s\S]*?-->/, "<!-- Older guidance -->"),
      nudge: true,
    },
    { name: "a blank page", page: " \n\t\n", nudge: true },
    { name: "a page with only a comment", page: "<!-- status -->\n", nudge: true },
    {
      name: "the placeholder plus a card the agent added",
      page: AGENT_INTERFACE_STATUS_TEMPLATE.replace(
        "</main>",
        '  <p class="card">Fixing the build</p>\n</main>'
      ),
      nudge: false,
    },
    { name: "an oversize page", page: `<p>${"x".repeat(1024 * 1024 + 1)}</p>`, nudge: false },
  ])("a tool-free turn that left $name: nudge $nudge", async (row) => {
    await writePage(row.page);
    const turn = await startTurn();
    expect(
      await needsStatusPageTurnEndNudge({
        viewEnabled: true,
        turn: turn ?? undefined,
        parts: textOnly,
      })
    ).toBe(row.nudge);
  });

  test("a page that is one unclosed comment at the size limit gets the nudge without a stall", async () => {
    // A lazy comment regex takes minutes on this page instead of milliseconds.
    await writePage("<!--".repeat(256 * 1024));
    const turn = await startTurn();
    expect(
      await needsStatusPageTurnEndNudge({
        viewEnabled: true,
        turn: turn ?? undefined,
        parts: textOnly,
      })
    ).toBe(true);
  }, 5_000);

  test("a page emptied during the turn gets the nudge", async () => {
    await writePage("<p>Fixing the build</p>");
    const turn = await startTurn();
    await writePage("");
    expect(
      await needsStatusPageTurnEndNudge({
        viewEnabled: true,
        turn: turn ?? undefined,
        parts: textOnly,
      })
    ).toBe(true);
  });

  test.each([
    { name: "is seeded again and gets the nudge", viewEnabled: true },
    { name: "after the view was switched off gets neither", viewEnabled: false },
  ])("a page the agent deleted $name", async (row) => {
    const turn = await startTurn();
    await fs.rm(statusPath());
    expect(
      await needsStatusPageTurnEndNudge({
        viewEnabled: row.viewEnabled,
        turn: turn ?? undefined,
        parts: textOnly,
      })
    ).toBe(row.viewEnabled);
    if (row.viewEnabled) {
      expect(await fs.readFile(statusPath(), "utf8")).toBe(AGENT_INTERFACE_STATUS_TEMPLATE);
    } else {
      expect(existsSync(statusPath())).toBe(false);
    }
  });

  test("a folder at the page's path gets no nudge", async () => {
    const turn = await startTurn();
    await fs.rm(statusPath());
    await fs.mkdir(statusPath());
    expect(
      await needsStatusPageTurnEndNudge({
        viewEnabled: true,
        turn: turn ?? undefined,
        parts: ranTools,
      })
    ).toBe(false);
  });

  test.each([
    { name: "a small page", bytes: 64 },
    { name: "an oversize page", bytes: 1024 * 1024 + 1 },
  ])("a turn that only touched $name gets the nudge", async (row) => {
    await writePage(`<p>${"x".repeat(row.bytes)}</p>`);
    const turn = await startTurn();
    const later = new Date(Date.now() + 60_000);
    await fs.utimes(statusPath(), later, later);
    expect(
      await needsStatusPageTurnEndNudge({
        viewEnabled: true,
        turn: turn ?? undefined,
        parts: ranTools,
      })
    ).toBe(true);
  });

  test("an inactive view gets no nudge", async () => {
    expect(
      await needsStatusPageTurnEndNudge({ viewEnabled: true, turn: undefined, parts: ranTools })
    ).toBe(false);
  });

  test("a location that fails at turn end gets no nudge and does not throw", async () => {
    const turn = await startTurn();
    expect(turn).not.toBeNull();
    const failing = {
      startFingerprint: turn?.startFingerprint ?? null,
      resolveLocation: () => Promise.reject(new Error("runtime unreachable")),
    };
    expect(
      await needsStatusPageTurnEndNudge({ viewEnabled: true, turn: failing, parts: ranTools })
    ).toBe(false);
  });
});
