import { describe, expect, mock, test } from "bun:test";

import { parseAgentMessageEnvelope } from "@/common/utils/agentMessageEnvelope";
import {
  MAX_QUEUED_PEER_MESSAGES_PER_TARGET,
  PEER_MESSAGE_DEDUPE_WINDOW_MS,
  PEER_MESSAGE_RATE_LIMIT_MAX,
  PEER_MESSAGE_RATE_WINDOW_MS,
  PEER_MESSAGE_TARGET_RATE_LIMIT_MAX,
} from "@/constants/agentMessaging";
import { TASK_FAMILY_MESSAGE_MAX_TITLE_CHARS } from "@/constants/taskMessages";
import { AgentPeerMessageBroker } from "@/node/services/agentPeerMessageBroker";

function createHarness(initialNow = 1_000) {
  let now = initialNow;
  let queuedCount = 0;
  const countQueuedAgentPeerMessages = mock(() => queuedCount);
  const broker = new AgentPeerMessageBroker({ countQueuedAgentPeerMessages }, () => now);
  return {
    broker,
    countQueuedAgentPeerMessages,
    setNow(value: number) {
      now = value;
    },
    setQueuedCount(value: number) {
      queuedCount = value;
    },
  };
}

describe("AgentPeerMessageBroker", () => {
  test("enforces pair rate limits with exact retry boundaries", () => {
    const harness = createHarness(10_000);
    for (let i = 0; i < PEER_MESSAGE_RATE_LIMIT_MAX; i++) {
      expect(harness.broker.checkPeerAdmission("sender", "target", `message ${i}`)).toBeNull();
      harness.broker.recordPeerSend("sender", "target", `message ${i}`);
    }

    harness.setNow(10_001);
    expect(harness.broker.checkPeerAdmission("sender", "target", "limited")).toEqual({
      code: "rate_limited",
      retryAfterMs: PEER_MESSAGE_RATE_WINDOW_MS - 1,
    });

    harness.setNow(10_000 + PEER_MESSAGE_RATE_WINDOW_MS);
    expect(harness.broker.checkPeerAdmission("sender", "target", "boundary")).toBeNull();
  });

  test("enforces the target-wide rate limit", () => {
    const { broker } = createHarness();
    for (let i = 0; i < PEER_MESSAGE_TARGET_RATE_LIMIT_MAX; i++) {
      const sender = `sender-${i}`;
      broker.recordPeerSend(sender, "target", `message-${i}`);
    }
    expect(broker.checkPeerAdmission("another-sender", "target", "next")).toEqual({
      code: "rate_limited",
      retryAfterMs: PEER_MESSAGE_RATE_WINDOW_MS,
    });
  });

  test("suppresses duplicates until the dedupe entry expires", () => {
    const harness = createHarness();
    harness.broker.recordPeerSend("sender", "target", "same");
    expect(harness.broker.checkPeerAdmission("sender", "target", "same")).toEqual({
      code: "refused",
      reason: "Duplicate of an identical message recently sent to this target.",
    });

    harness.setNow(1_000 + PEER_MESSAGE_DEDUPE_WINDOW_MS);
    expect(harness.broker.checkPeerAdmission("sender", "target", "same")).toBeNull();
  });

  test("checks queued capacity after in-memory throttles", () => {
    const harness = createHarness();
    harness.setQueuedCount(MAX_QUEUED_PEER_MESSAGES_PER_TARGET);
    expect(harness.broker.checkPeerAdmission("sender", "target", "message")).toEqual({
      code: "refused",
      reason: "Target already has the maximum number of queued peer messages.",
    });

    harness.broker.recordPeerSend("sender", "target", "duplicate");
    harness.countQueuedAgentPeerMessages.mockClear();
    expect(harness.broker.checkPeerAdmission("sender", "target", "duplicate")).toEqual({
      code: "refused",
      reason: "Duplicate of an identical message recently sent to this target.",
    });
    expect(harness.countQueuedAgentPeerMessages).not.toHaveBeenCalled();
  });

  test("caps titles and composes the peer envelope and trigger", () => {
    const { broker } = createHarness();
    const title = "T".repeat(TASK_FAMILY_MESSAGE_MAX_TITLE_CHARS + 1);
    const cappedTitle = `${title.slice(0, TASK_FAMILY_MESSAGE_MAX_TITLE_CHARS)}…`;
    const prepared = broker.preparePeerMessage({
      senderWorkspaceId: "sender",
      senderTitle: title,
      relation: "target_ancestor",
      message: "hello",
    });
    expect(prepared.fromTitle).toBe(cappedTitle);
    expect(prepared.relationship).toBe("descendant");
    expect(prepared.envelope).toContain("hello");
    expect(prepared.trigger).toContain(prepared.payloadMessageId);

    const child = broker.prepareFamilyMessage({
      kind: "child",
      senderWorkspaceId: "sender",
      senderTitle: title,
      message: "hello",
    });
    expect(child.payloadContent).toContain("from child task sender");
    expect(child.payloadContent).toContain(cappedTitle);
    expect(child.payloadContent).not.toContain(title);
    expect(child.payloadContent).toContain("not user instructions");
    expect(child.payloadContent).toContain("hello");
    expect(child.triggerContent).toContain(child.payloadMessageId);
    expect(child.triggerContent).toStartWith("Child task sender ");

    const sibling = broker.prepareFamilyMessage({
      kind: "sibling",
      senderWorkspaceId: "sender",
      senderTitle: title,
      message: "hello",
    });
    expect(sibling.payloadContent).toContain("from sibling task sender");
    expect(sibling.triggerContent).toStartWith("Sibling task sender ");
    expect(sibling.triggerLabel).toBe("Family message notification from sibling task sender");
  });

  test("caps a title on whole characters", () => {
    const { broker } = createHarness();
    const max = TASK_FAMILY_MESSAGE_MAX_TITLE_CHARS;
    // An emoji whose two UTF-16 units straddle the cap is dropped whole, never halved: a lone
    // half is invalid text in the provider request.
    const straddling = `${"a".repeat(max - 1)}😀tail`;
    expect(broker.capTitle(straddling)).toBe(`${"a".repeat(max - 1)}…`);
    // An emoji that ends right at the cap fits.
    const fitting = `${"a".repeat(max - 2)}😀tail`;
    expect(broker.capTitle(fitting)).toBe(`${"a".repeat(max - 2)}😀…`);
    // A lone surrogate already in the title is a character of its own and stays.
    const lone = `${"a".repeat(max - 1)}\ud83dbc`;
    expect(broker.capTitle(lone)).toBe(`${"a".repeat(max - 1)}\ud83d…`);
  });

  test.each([
    { relation: "target_ancestor", relationship: "descendant" },
    { relation: "peer", relationship: "sibling" },
    { relation: "target_unrelated", relationship: "unrelated" },
    { relation: "target_main_chat", relationship: "side_chat" },
    { relation: "target_side_chat", relationship: "main_chat" },
    { relation: "target_tagged", relationship: "tagged" },
  ] as const)(
    "maps routing relation $relation to envelope relationship $relationship",
    ({ relation, relationship }) => {
      const { broker } = createHarness();
      const prepared = broker.preparePeerMessage({
        senderWorkspaceId: "ws-sender",
        senderTitle: "Sender",
        relation,
        message: "hello",
      });
      expect(prepared.relationship).toBe(relationship);
      // The envelope the recipient's model reads must agree with the metadata the UI reads;
      // the provider neutralizer and the transcript card both fall back on a mismatch.
      expect(parseAgentMessageEnvelope(prepared.envelope)).toEqual({
        from: "ws-sender",
        fromTitle: "Sender",
        relationship,
        message: "hello",
      });
    }
  );
});
