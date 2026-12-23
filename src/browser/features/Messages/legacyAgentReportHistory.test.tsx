/**
 * Upgrade from the release in which agent_report also sent progress: a sub-agent's history keeps
 * its progress calls, and its parent's keeps the `in_progress` report rows they produced. Both
 * still render: an old call as a finished tool call, an old update as a collapsed update.
 */
// Loads the tool cards, as the app does once a history row holds a tool call.
import "../../../../tests/ui/dom";

import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import { installDom } from "../../../../tests/ui/dom";
import { APIProvider } from "@/browser/contexts/API";
import { BackgroundBashProvider } from "@/browser/contexts/BackgroundBashContext";
import { ThemeProvider } from "@/browser/contexts/ThemeContext";
import { createTestApiClient } from "@/browser/testUtils";
import { StreamingMessageAggregator } from "@/browser/utils/messages/StreamingMessageAggregator";
import { MuxMessageSchema } from "@/common/orpc/schemas/message";
import type { MuxMessage } from "@/common/types/message";
import { MessageRenderer } from "./MessageRenderer";

const FIXTURES = path.join(
  import.meta.dir,
  "../../../node/services/__fixtures__/legacyAgentReportProgress"
);

/** A fixture history as the browser receives it: each row parsed by the IPC message schema. */
function legacyHistory(name: "child" | "parent"): MuxMessage[] {
  return readFileSync(path.join(FIXTURES, `${name}.chat.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => MuxMessageSchema.parse(JSON.parse(line)) as MuxMessage);
}

function renderTranscript(rows: MuxMessage[]) {
  const aggregator = new StreamingMessageAggregator("2026-12-01T00:00:00.000Z");
  aggregator.loadHistoricalMessages(rows, false);
  const displayed = aggregator.getDisplayedMessages();
  const view = render(
    <APIProvider client={createTestApiClient()}>
      <ThemeProvider forcedTheme="dark">
        <TooltipProvider>
          <BackgroundBashProvider workspaceId="legacy-child">
            {displayed.map((message) => (
              <MessageRenderer key={message.id} message={message} workspaceId="legacy-child" />
            ))}
          </BackgroundBashProvider>
        </TooltipProvider>
      </ThemeProvider>
    </APIProvider>
  );
  return { displayed, view };
}

describe("a history written while agent_report sent progress", () => {
  let restoreDom: () => void;
  beforeEach(() => {
    restoreDom = installDom();
  });

  afterEach(() => {
    cleanup();
    restoreDom();
  });

  test("shows a sub-agent's progress calls as finished tool calls", () => {
    const { displayed, view } = renderTranscript(legacyHistory("child"));

    const reportCalls = displayed.filter(
      (message) => message.type === "tool" && message.toolName === "agent_report"
    );
    expect(reportCalls.map((call) => call.type === "tool" && call.status)).toEqual([
      "completed",
      "failed",
    ]);
    expect(view.getByText("Renderer found")).toBeDefined();
    expect(view.getByText(/tracing its callers next/)).toBeDefined();
    expect(view.getByText(/checkout is unavailable/)).toBeDefined();
    // The final message after the calls still renders as the reply.
    expect(view.getByText("MessageRenderer.tsx renders every chat row.")).toBeDefined();
  });

  test("shows a parent's in_progress report rows as updates, apart from the final report", () => {
    const { view } = renderTranscript(legacyHistory("parent"));

    expect(view.getByText("Renderer found")).toBeDefined();
    expect(view.getByText("In progress")).toBeDefined();
    expect(view.getByText("Renderer traced")).toBeDefined();
    expect(view.queryByText(/mux_subagent_report/)).toBeNull();
  });
});
