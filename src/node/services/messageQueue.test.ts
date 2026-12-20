import { Err, Ok } from "@/common/types/result";
import { describe, it, expect, beforeEach } from "bun:test";
import { MessageQueue } from "./messageQueue";
import { createMuxMessage, type MuxMessageMetadata } from "@/common/types/message";
import type { SendMessageOptions } from "@/common/orpc/types";

describe("MessageQueue", () => {
  let queue: MessageQueue;

  beforeEach(() => {
    queue = new MessageQueue();
  });

  it("keeps a person's receipted send manual but outside composer actions", () => {
    const options = { model: "m", agentId: "exec" };
    const send = { id: "srv-cli-two", digest: "digest" };
    queue.add("one", options);
    queue.add("two", options, {
      sendIdentities: [send],
      cliReceipt: { requestId: "two", onDispatch: () => Promise.resolve() },
    });
    queue.add("three", options);
    expect(queue.getVisibleDisplayText()).toBe("one\nthree");
    expect(queue.getInputForRestore()?.text).toBe("one\nthree");
    expect(queue.getVisibleSendIds()).toEqual([]);
    expect(queue.hasManualUserInput()).toBe(true);
    expect(queue.setVisibleQueueDispatchMode("tool-end")).toBe(true);
    expect(queue.dequeueNext().message).toBe("one");
    expect(queue.dequeueNext().message).toBe("three");
    expect(queue.hasManualUserInput()).toBe(true);
    expect(queue.prioritizeNextUserEntry()).toBe(false);
    expect(queue.peekNext()?.acceptanceOrigin).toBe("manual");
    expect(queue.peekNext()?.inputForRestore()).toBeUndefined();
    expect(queue.peekNext()?.sendForRestore()).toBeUndefined();
    expect(queue.dequeueNext()).toMatchObject({
      message: "two",
      internal: { sendIdentities: [send], cliReceipt: { requestId: "two" } },
    });
  });

  describe("acceptance origin", () => {
    it.each([0, 1])("keeps every compaction probe on a batch (stale add=%s)", (staleAdd) => {
      const stale = [false, false];
      for (const index of [0, 1]) {
        queue.add(`addition ${index}`, undefined, {
          compactionAdmissionStale: () => stale[index],
          refreshCompactionAdmission: () => {
            stale[index] = false;
          },
        });
      }
      const dispatched = queue.dequeueNext();
      expect(dispatched.message).toBe("addition 0\naddition 1");
      expect(queue.isEmpty()).toBe(true);
      expect(dispatched.internal?.admissionStale?.()).toBe(false);
      stale[staleAdd] = true;
      expect(dispatched.internal?.admissionStale?.()).toBe(true);
      stale.fill(true);
      dispatched.internal?.refreshCompactionAdmission?.(() => false);
      expect(dispatched.internal?.admissionStale?.()).toBe(false);
      stale[staleAdd] = true;
      expect(dispatched.internal?.admissionStale?.()).toBe(true);
    });

    it("does not refresh automatic authority in a mixed batch", () => {
      let manualStale = true;
      let automaticStale = true;
      queue.add("automatic", undefined, {
        acceptanceOrigin: "automatic",
        compactionAdmissionStale: () => automaticStale,
        refreshCompactionAdmission: () => {
          automaticStale = false;
        },
      });
      queue.add("manual", undefined, {
        compactionAdmissionStale: () => manualStale,
        refreshCompactionAdmission: () => {
          manualStale = false;
        },
      });
      const dispatched = queue.dequeueNext();
      expect(dispatched.message).toBe("automatic\nmanual");
      dispatched.internal?.refreshCompactionAdmission?.(() => false);
      expect(manualStale).toBe(false);
      expect(automaticStale).toBe(true);
      expect(dispatched.internal?.admissionStale?.()).toBe(true);
    });

    it("removes only a withdrawn add's compaction authority", () => {
      queue.addOnce("automatic", undefined, "auto:1", {
        acceptanceOrigin: "automatic",
        compactionAdmissionStale: () => false,
      });
      let refreshed = false;
      queue.addOnce("manual", undefined, "manual:1", {
        compactionAdmissionStale: () => true,
        refreshCompactionAdmission: () => {
          refreshed = true;
        },
      });
      expect(queue.removeByDedupeKeyPrefix("manual:").removedCount).toBe(1);
      const dispatched = queue.dequeueNext();
      expect(dispatched.message).toBe("automatic");
      expect(dispatched.internal?.acceptanceOrigin).toBe("automatic");
      expect(dispatched.internal?.admissionStale?.()).toBe(false);
      dispatched.internal?.refreshCompactionAdmission?.(() => false);
      expect(refreshed).toBe(false);
    });

    it("preserves automatic origin across batching without changing visibility or billing", () => {
      const internal = { acceptanceOrigin: "automatic" as const };
      queue.add("first", undefined, internal);
      queue.add("second", undefined, internal);
      expect(queue.getMessages()).toEqual(["first", "second"]);
      const dispatched = queue.dequeueNext();
      expect(dispatched.message).toBe("first\nsecond");
      expect(dispatched.internal).toEqual(internal);
      expect(queue.isEmpty()).toBe(true);
    });

    // A turn-end required-report prompt queues behind the live turn: its task-turn provenance
    // must reach exactly the dispatch it was queued for, never batch onto a neighbor.
    it("keeps task turn provenance on its own dispatch", () => {
      const automatic = { acceptanceOrigin: "automatic" as const, synthetic: true };
      queue.add("plain automatic", undefined, automatic);
      queue.add("report prompt", undefined, { ...automatic, taskTurnKind: "required_report" });
      queue.add("later automatic", undefined, automatic);

      expect(queue.dequeueNext()).toMatchObject({ message: "plain automatic" });
      const prompt = queue.dequeueNext();
      expect(prompt.message).toBe("report prompt");
      expect(prompt.internal?.taskTurnKind).toBe("required_report");
      const later = queue.dequeueNext();
      expect(later.message).toBe("later automatic");
      expect(later.internal?.taskTurnKind).toBeUndefined();
      expect(queue.isEmpty()).toBe(true);
    });

    // A queued user send still launches its turn; a batch that also holds input that launches
    // nothing runs within the last launch's tools.
    it("launches a turn only when every batched add launches", () => {
      queue.add("first", undefined, { launchesTurn: true });
      queue.add("second", undefined, { launchesTurn: true });
      expect(queue.dequeueNext().internal?.launchesTurn).toBe(true);

      queue.add("launch", undefined, { launchesTurn: true });
      queue.add("plain", undefined);
      const mixed = queue.dequeueNext();
      expect(mixed.message).toBe("launch\nplain");
      expect(mixed.internal?.launchesTurn).toBeUndefined();
    });

    it("a keyed manual add never lends its manual origin to automatic work", () => {
      const automatic = { acceptanceOrigin: "automatic" as const };
      queue.addOnce("automatic", undefined, "auto:1", automatic);
      queue.addOnce("manual", undefined, "manual:1");
      // Each keyed add owns its entry, so the automatic one stays automatic.
      expect(queue.peekNext()?.acceptanceOrigin).toBe("automatic");
      expect(queue.removeByDedupeKeyPrefix("manual:").removedCount).toBe(1);
      expect(queue.dequeueNext()).toMatchObject({ message: "automatic", internal: automatic });
      expect(queue.isEmpty()).toBe(true);
    });

    it("retains file-only origin and ignores duplicate adds that were never queued", () => {
      const file = { type: "file" as const, url: "file:///input.txt", mediaType: "text/plain" };
      const automatic = { acceptanceOrigin: "automatic" as const };
      queue.addOnce("", { model: "test", agentId: "exec", fileParts: [file] }, "files", automatic);
      expect(queue.addOnce("duplicate manual", undefined, "files")).toBe(false);
      queue.add("automatic text", undefined, automatic);
      expect(queue.dequeueNext()).toMatchObject({
        message: "",
        options: { fileParts: [file] },
        internal: automatic,
      });
      // The keyed add owns its entry, so the later text dispatches on its own.
      expect(queue.dequeueNext()).toMatchObject({ message: "automatic text", internal: automatic });
      expect(queue.isEmpty()).toBe(true);
    });
  });

  describe("durable admission frontier", () => {
    const older = { nonce: null, generation: undefined };
    const newer = { nonce: "new-stop", generation: "new-generation" };

    it.each(["match", "nonce", "generation", "error"] as const)(
      "owned reset receipts preserve %s queued authority through consecutive resets",
      async (kind) => {
        const source =
          kind === "nonce"
            ? { ...older, nonce: "foreign" }
            : kind === "generation"
              ? { ...older, generation: "foreign" }
              : older;
        const result = kind === "error" ? Err("capture failed") : Ok(source);
        queue.add("queued", undefined, { readCompactionAdmission: () => Promise.resolve(result) });
        const first = { ...older, generation: "first-reset" };
        const second = { ...older, generation: "second-reset" };
        queue.advanceCompactionAdmission(older, first);
        queue.advanceCompactionAdmission(first, second);
        expect(await queue.dequeueNext().internal?.readCompactionAdmission?.()).toEqual(
          kind === "match" ? Ok(second) : result
        );
      }
    );

    it.each([1, 2] as const)(
      "does not share settlement proof between mixed-version additions (first=%s)",
      async (firstVersion) => {
        for (const cancellationVersion of [firstVersion, firstVersion === 1 ? 2 : 1] as const)
          queue.add("automatic addition", undefined, {
            acceptanceOrigin: "automatic",
            readCompactionAdmission: () => Promise.resolve(Ok({ ...newer, cancellationVersion })),
          });
        expect((await queue.dequeueNext().internal?.readCompactionAdmission?.())?.success).toBe(
          false
        );
      }
    );

    it.each([1, 2] as const)(
      "owned reset keeps mixed admission versions distinct (first=%s)",
      async (firstVersion) => {
        for (const cancellationVersion of [firstVersion, firstVersion === 1 ? 2 : 1] as const)
          queue.add("automatic addition", undefined, {
            acceptanceOrigin: "automatic",
            readCompactionAdmission: () => Promise.resolve(Ok({ ...newer, cancellationVersion })),
          });
        const settled = { ...newer, cancellationVersion: 2 as const };
        queue.advanceCompactionAdmission(settled, { ...settled, generation: "owned reset" });
        expect((await queue.dequeueNext().internal?.readCompactionAdmission?.())?.success).toBe(
          false
        );
      }
    );

    it.each([false, true])(
      "matching settlement proof follows only its owned transition (retired=%s)",
      async (retired) => {
        const settled = { ...newer, cancellationVersion: 2 as const };
        for (let index = 0; index < 2; index++)
          queue.add("fresh addition", undefined, {
            readCompactionAdmission: () => Promise.resolve(Ok(settled)),
          });
        const successor = { nonce: null, generation: settled.generation };
        if (retired) queue.advanceCompactionAdmission(settled, successor);
        expect(await queue.dequeueNext().internal?.readCompactionAdmission?.()).toEqual(
          Ok(retired ? successor : settled)
        );
      }
    );

    it("does not let a newer batched add authorize an older frontier", async () => {
      queue.add("old", undefined, { readCompactionAdmission: () => Promise.resolve(Ok(older)) });
      queue.add("fresh", undefined, { readCompactionAdmission: () => Promise.resolve(Ok(newer)) });
      expect((await queue.dequeueNext().internal?.readCompactionAdmission?.())?.success).toBe(
        false
      );
    });

    it("removes only the withdrawn add's durable frontier", async () => {
      queue.addOnce("old", undefined, "withdraw:old", {
        readCompactionAdmission: () => Promise.resolve(Ok(older)),
      });
      queue.add("fresh", undefined, { readCompactionAdmission: () => Promise.resolve(Ok(newer)) });
      expect(queue.removeByDedupeKeyPrefix("withdraw:").removedCount).toBe(1);
      expect(await queue.dequeueNext().internal?.readCompactionAdmission?.()).toEqual(Ok(newer));
    });

    it.each(["manual", "automatic"] as const)(
      "Send Now refreshes manual additions without reauthorizing %s siblings",
      async (origin) => {
        queue.add("manual", undefined, {
          readCompactionAdmission: () => Promise.resolve(Ok(older)),
        });
        queue.add("sibling", undefined, {
          acceptanceOrigin: origin,
          readCompactionAdmission: () => Promise.resolve(Ok(older)),
        });
        const { internal } = queue.dequeueNext();
        internal?.refreshCompactionAdmission?.(() => false, newer);
        const acquired = await internal?.readCompactionAdmission?.();
        if (origin === "manual") expect(acquired).toEqual(Ok(newer));
        else expect(acquired?.success).toBe(false);
      }
    );
  });

  describe("authoredAtMs", () => {
    it("returns the request-entry authoring time from dequeueNext when provided", () => {
      // Codex P2 (PRRT_kwDOPxxmWM6b-orA): the sender captures authoring time
      // before its preflight awaits (pricing gate, settings persistence);
      // sampling Date.now() at enqueue instead would postdate a goal that
      // became visible during those awaits and misclassify the message as an
      // intervention against a goal the user had not seen.
      const authoredAtMs = Date.now() - 5_000;
      queue.add("typed before preflight", undefined, { authoredAtMs });

      const { enqueuedAtMs } = queue.dequeueNext();
      expect(enqueuedAtMs).toBe(authoredAtMs);
    });

    it("keeps the newest authoring time when batched adds arrive out of authoring order", () => {
      // Codex security P2 (PRRT_kwDOPxxmWM6b_OS9): overlapping sends can
      // complete preflight out of authoring order. The batched entry must
      // report the NEWEST authoring time so a later post-goal stop/correction
      // is never masked by an older pre-goal message — otherwise the batch
      // would satisfy the pre-goal guard and keep the goal running despite
      // the user's intervention.
      const newerAuthoredAtMs = Date.now() - 1_000;
      const olderAuthoredAtMs = Date.now() - 10_000;
      queue.add("post-goal stop", undefined, { authoredAtMs: newerAuthoredAtMs });
      // The older send finishes its preflight late and batches into the entry.
      queue.add("pre-goal message", undefined, { authoredAtMs: olderAuthoredAtMs });

      const { enqueuedAtMs } = queue.dequeueNext();
      expect(enqueuedAtMs).toBe(newerAuthoredAtMs);
    });

    it("falls back to the queue's clock when authoring time is absent", () => {
      let clock = 1_000;
      const clocked = new MessageQueue({ now: () => clock });
      clocked.add("plain add");
      clock = 2_000;
      // Batches into the same entry: the newer enqueue time wins, as with authoredAtMs.
      clocked.add("second plain add");

      const { enqueuedAtMs } = clocked.dequeueNext();
      expect(enqueuedAtMs).toBe(2_000);
    });
  });

  describe("entry ids", () => {
    it("takes each new entry's id from the queue's id source", () => {
      let next = 0;
      const ids = new MessageQueue({ newEntryId: () => `entry-${++next}` });
      ids.add("user text");
      // A synthetic send never batches with a user entry, so it opens a second entry.
      ids.add("background text", undefined, { synthetic: true });

      expect(ids.dequeueNext().entryId).toBe("entry-1");
      expect(ids.dequeueNext().entryId).toBe("entry-2");
    });
  });

  describe("getDisplayText", () => {
    it("should return joined messages for normal messages", () => {
      queue.add("First message");
      queue.add("Second message");

      expect(queue.getDisplayText()).toBe("First message\nSecond message");
    });

    it("should hide synthetic background entries from the user-visible queue snapshot", () => {
      queue.add(
        "Background monitor wake",
        { model: "gpt-4", agentId: "exec", queueDispatchMode: "tool-end" },
        { synthetic: true, agentInitiated: true }
      );
      queue.add("User follow-up", {
        model: "gpt-4",
        agentId: "exec",
        queueDispatchMode: "turn-end",
      });

      // Content projection hides backend work, while the visible card reflects the FIFO head's
      // effective boundary until the user explicitly reprioritizes their queued follow-up.
      expect(queue.getMessages()).toEqual(["Background monitor wake", "User follow-up"]);
      expect(queue.getVisibleMessages()).toEqual(["User follow-up"]);
      expect(queue.getVisibleDisplayText()).toBe("User follow-up");
      expect(queue.getQueueDispatchMode()).toBe("tool-end");
      expect(queue.getVisibleQueueDispatchMode()).toBe("tool-end");
      const background = queue.dequeueNext();
      expect(background.message).toBe("Background monitor wake");
      expect(background.internal).toMatchObject({ synthetic: true, agentInitiated: true });
      expect(queue.dequeueNext().message).toBe("User follow-up");
    });

    // #5170: an ACP prompt's turn binds only the dispatch that carries its correlation, so a
    // correlated send must neither join an open entry nor absorb later messages.
    it("dispatches an ACP-correlated send on its own, with its own correlation", () => {
      queue.add("/compact", {
        model: "gpt-4",
        agentId: "exec",
        muxMetadata: { type: "compaction-request", rawCommand: "/compact", parsed: {} },
      });
      queue.add("resent held input", { model: "gpt-4", agentId: "exec", acpPromptId: "acp-1" });
      queue.add("desktop follow-up", { model: "gpt-4", agentId: "exec" });

      expect(queue.dequeueNext().message).toBe("/compact");
      const acpEntry = queue.dequeueNext();
      expect(acpEntry.message).toBe("resent held input");
      expect(acpEntry.options?.acpPromptId).toBe("acp-1");
      const followUp = queue.dequeueNext();
      expect(followUp.message).toBe("desktop follow-up");
      expect(followUp.options?.acpPromptId).toBeUndefined();
    });

    it("keeps agent peer messages sealed so later messages never coalesce with them", () => {
      const peerMetadata: MuxMessageMetadata = {
        type: "agent-peer-message",
        fromWorkspaceId: "task-sibling",
        fromTitle: "Watcher",
        relationship: "sibling",
      };
      queue.add(
        "<mux_agent_message>...</mux_agent_message>",
        { model: "gpt-4", agentId: "exec", muxMetadata: peerMetadata },
        // Matches the peer-send path, whose dedupe key seals its entry.
        { synthetic: true, agentInitiated: true, sealed: true }
      );
      queue.add("User follow-up");

      // The follow-up starts a new entry: sender attribution stays on the peer entry alone,
      // and the count reflects exactly the queued peer messages.
      expect(queue.countAgentPeerMessageEntries()).toBe(1);
      expect(queue.getVisibleMessages()).toEqual(["User follow-up"]);

      const peerEntry = queue.dequeueNext();
      expect(peerEntry.message).toBe("<mux_agent_message>...</mux_agent_message>");
      expect(peerEntry.options?.muxMetadata).toEqual(peerMetadata);
      expect(queue.countAgentPeerMessageEntries()).toBe(0);
      expect(queue.dequeueNext().message).toBe("User follow-up");
    });

    it("threads the admission probe onto its own sealed entry and re-emits it at dispatch", () => {
      // A Stop landing after dequeue is invisible to queue clearing, so the probe must ride
      // the entry into the session's turn-admission gates — and it must not gate unrelated
      // batched messages.
      const admissionStale = () => true;
      queue.add("wake trigger", undefined, { synthetic: true, admissionStale });
      queue.add("User follow-up");

      const probeEntry = queue.dequeueNext();
      expect(probeEntry.message).toBe("wake trigger");
      expect(probeEntry.internal?.admissionStale).toBe(admissionStale);

      const followUp = queue.dequeueNext();
      expect(followUp.message).toBe("User follow-up");
      expect(followUp.internal?.admissionStale).toBeUndefined();
    });

    it("counts peer triggers by dedupe-key prefix when metadata carries a workspace-turn correlation", () => {
      // Upward sends into a delegated workspace turn replace the trigger's muxMetadata with the
      // turn correlation; the agent-msg: dedupe prefix must keep the peer count exact.
      queue.addOnce(
        "Peer agent task-sibling sent an agent message…",
        {
          model: "gpt-4",
          agentId: "exec",
          muxMetadata: {
            type: "workspace-turn-task",
            taskHandleId: "wt-1",
            ownerWorkspaceId: "owner-1",
            turnId: "turn-1",
          },
        },
        "agent-msg:task-sibling:uuid-1",
        { synthetic: true, agentInitiated: true }
      );
      queue.add("User follow-up");

      expect(queue.countAgentPeerMessageEntries()).toBe(1);
      queue.dequeueNext();
      expect(queue.countAgentPeerMessageEntries()).toBe(0);
    });

    it("should return rawCommand for compaction request", () => {
      const metadata: MuxMessageMetadata = {
        type: "compaction-request",
        rawCommand: "/compact -t 3000",
        parsed: { maxOutputTokens: 3000 },
      };

      const options: SendMessageOptions = {
        model: "claude-3-5-sonnet-20241022",
        agentId: "exec",
        muxMetadata: metadata,
      };

      queue.add("Summarize this conversation into a compact form...", options);

      expect(queue.getDisplayText()).toBe("/compact -t 3000");
    });

    it("should queue compaction after normal message as its own entry", () => {
      queue.add("First message");

      const metadata: MuxMessageMetadata = {
        type: "compaction-request",
        rawCommand: "/compact",
        parsed: {},
      };

      const options: SendMessageOptions = {
        model: "claude-3-5-sonnet-20241022",
        agentId: "exec",
        muxMetadata: metadata,
      };

      // Compaction must not adopt earlier batched texts; it starts a new entry
      // and dispatches after the pending messages instead of erroring.
      expect(queue.add("Summarize this conversation...", options)).toBe(true);
      expect(queue.getDisplayText()).toBe("First message\n/compact");

      const first = queue.dequeueNext();
      expect(first.message).toBe("First message");
      expect(first.options?.muxMetadata).toBeUndefined();

      const second = queue.dequeueNext();
      expect(second.message).toBe("Summarize this conversation...");
      expect((second.options?.muxMetadata as MuxMessageMetadata).type).toBe("compaction-request");
      expect(queue.isEmpty()).toBe(true);
    });

    it("should return joined messages when metadata type is not compaction-request", () => {
      const metadata: MuxMessageMetadata = {
        type: "normal",
      };

      const options: SendMessageOptions = {
        model: "claude-3-5-sonnet-20241022",
        agentId: "exec",
        muxMetadata: metadata,
      };

      queue.add("Regular message", options);

      expect(queue.getDisplayText()).toBe("Regular message");
    });

    it("should return empty string for empty queue", () => {
      expect(queue.getDisplayText()).toBe("");
    });

    it("should return joined messages after clearing compaction metadata", () => {
      const metadata: MuxMessageMetadata = {
        type: "compaction-request",
        rawCommand: "/compact",
        parsed: {},
      };

      const options: SendMessageOptions = {
        model: "claude-3-5-sonnet-20241022",
        agentId: "exec",
        muxMetadata: metadata,
      };

      queue.add("Summarize this...", options);
      queue.clear();
      queue.add("New message");

      expect(queue.getDisplayText()).toBe("New message");
    });
  });

  describe("getMessages", () => {
    it("should return raw messages even for compaction requests", () => {
      const metadata: MuxMessageMetadata = {
        type: "compaction-request",
        rawCommand: "/compact",
        parsed: {},
      };

      const options: SendMessageOptions = {
        model: "claude-3-5-sonnet-20241022",
        agentId: "exec",
        muxMetadata: metadata,
      };

      queue.add("Summarize this conversation...", options);

      // getMessages should return the actual message text for editing
      expect(queue.getMessages()).toEqual(["Summarize this conversation..."]);
      // getDisplayText should return the slash command
      expect(queue.getDisplayText()).toBe("/compact");
    });
  });

  describe("hasCompactionRequest", () => {
    it("should return false for empty queue", () => {
      expect(queue.hasCompactionRequest()).toBe(false);
    });

    it("should return false for normal messages", () => {
      queue.add("Regular message", { model: "gpt-4", agentId: "exec" });
      expect(queue.hasCompactionRequest()).toBe(false);
    });

    it("should return true when compaction request is queued", () => {
      const metadata: MuxMessageMetadata = {
        type: "compaction-request",
        rawCommand: "/compact",
        parsed: {},
      };

      queue.add("Summarize...", {
        model: "claude-3-5-sonnet-20241022",
        agentId: "exec",
        muxMetadata: metadata,
      });

      expect(queue.hasCompactionRequest()).toBe(true);
    });

    it("should return false after clearing", () => {
      const metadata: MuxMessageMetadata = {
        type: "compaction-request",
        rawCommand: "/compact",
        parsed: {},
      };

      queue.add("Summarize...", {
        model: "claude-3-5-sonnet-20241022",
        agentId: "exec",
        muxMetadata: metadata,
      });
      queue.clear();

      expect(queue.hasCompactionRequest()).toBe(false);
    });
  });

  describe("queue dispatch mode", () => {
    it("should default to tool-end when queueing without explicit mode", () => {
      queue.add("Follow up");

      expect(queue.getQueueDispatchMode()).toBe("tool-end");
    });

    it("should store explicit turn-end mode", () => {
      queue.add("Follow up", {
        model: "gpt-4",
        agentId: "exec",
        queueDispatchMode: "turn-end",
      });

      expect(queue.getQueueDispatchMode()).toBe("turn-end");
    });

    it("should prioritize tool-end mode when mixed", () => {
      queue.add("Wait until turn ends", {
        model: "gpt-4",
        agentId: "exec",
        queueDispatchMode: "turn-end",
      });
      queue.add("Interrupt at next tool step", {
        model: "gpt-4",
        agentId: "exec",
        queueDispatchMode: "tool-end",
      });

      expect(queue.getQueueDispatchMode()).toBe("tool-end");
    });

    it("should report tool-end when any pending entry wants tool-end", () => {
      const validOptions: SendMessageOptions = {
        model: "gpt-4",
        agentId: "exec",
      };

      queue.add("wait for turn end", {
        ...validOptions,
        queueDispatchMode: "turn-end",
      });
      expect(queue.getQueueDispatchMode()).toBe("turn-end");

      const metadata: MuxMessageMetadata = {
        type: "agent-skill",
        rawCommand: "/init",
        skillName: "init",
        scope: "built-in",
      };

      // A later entry queued for tool-end makes the whole queue drain at tool-end
      // (sticky, matching pre-entry batching semantics).
      queue.add("run skill", {
        ...validOptions,
        queueDispatchMode: "tool-end",
        muxMetadata: metadata,
      });
      expect(queue.getQueueDispatchMode()).toBe("tool-end");

      // Once the tool-end entry dispatches, the remaining entries' mode wins again.
      queue.dequeueNext(); // "wait for turn end" (FIFO head)
      expect(queue.getQueueDispatchMode()).toBe("tool-end");
      queue.dequeueNext(); // the tool-end skill entry
      expect(queue.getQueueDispatchMode()).toBe("tool-end"); // empty queue default
    });

    it("should keep per-entry modes so a turn-end tail does not downgrade the queue", () => {
      queue.add("interrupt soon", {
        model: "gpt-4",
        agentId: "exec",
        queueDispatchMode: "tool-end",
      });
      queue.add("later is fine", {
        model: "gpt-4",
        agentId: "exec",
        queueDispatchMode: "turn-end",
      });

      expect(queue.getQueueDispatchMode()).toBe("tool-end");
    });

    it("updates and prioritizes all visible entries while preserving their relative order", () => {
      const validOptions: SendMessageOptions = { model: "gpt-4", agentId: "exec" };
      queue.add(
        "hidden wake",
        { ...validOptions, queueDispatchMode: "tool-end" },
        {
          synthetic: true,
          agentInitiated: true,
          sealed: true,
        }
      );
      queue.add("visible first", { ...validOptions, queueDispatchMode: "tool-end" });
      queue.add("visible second", {
        ...validOptions,
        queueDispatchMode: "turn-end",
        muxMetadata: {
          type: "agent-skill",
          rawCommand: "/init",
          skillName: "init",
          scope: "built-in",
        },
      });

      expect(queue.setVisibleQueueDispatchMode("turn-end")).toBe(true);
      expect(queue.getVisibleQueueDispatchMode()).toBe("turn-end");
      expect(queue.getNextDispatchableMode()).toBe("turn-end");
      expect(queue.getQueueDispatchMode()).toBe("tool-end");
      expect(queue.getMessages()).toEqual(["visible first", "visible second", "hidden wake"]);

      queue.dequeueNext();
      expect(queue.getNextDispatchableMode()).toBe("turn-end");
    });

    it("reports a hidden predecessor's effective mode until the user reprioritizes the visible card", () => {
      const validOptions: SendMessageOptions = { model: "gpt-4", agentId: "exec" };
      queue.add(
        "hidden predecessor",
        { ...validOptions, queueDispatchMode: "turn-end" },
        {
          synthetic: true,
          agentInitiated: true,
          sealed: true,
        }
      );
      queue.add("visible follow-up", { ...validOptions, queueDispatchMode: "tool-end" });

      expect(queue.getVisibleQueueDispatchMode()).toBe("turn-end");
      expect(queue.setVisibleQueueDispatchMode("tool-end")).toBe(true);
      expect(queue.getMessages()).toEqual(["visible follow-up", "hidden predecessor"]);
      expect(queue.getVisibleQueueDispatchMode()).toBe("tool-end");
      expect(queue.getNextDispatchableMode()).toBe("tool-end");
    });

    it("reports the first visible entry mode instead of a later visible tool-end entry", () => {
      const validOptions: SendMessageOptions = { model: "gpt-4", agentId: "exec" };
      queue.add("visible turn-end head", {
        ...validOptions,
        queueDispatchMode: "turn-end",
        muxMetadata: {
          type: "agent-skill",
          rawCommand: "/init",
          skillName: "init",
          scope: "built-in",
        },
      });
      queue.add("visible tool-end tail", { ...validOptions, queueDispatchMode: "tool-end" });

      expect(queue.getVisibleQueueDispatchMode()).toBe("turn-end");
      queue.dequeueNext();
      expect(queue.getVisibleQueueDispatchMode()).toBe("tool-end");
    });

    it("uses the FIFO head mode for the next drain even when a later hidden entry is tool-end", () => {
      const validOptions: SendMessageOptions = { model: "gpt-4", agentId: "exec" };
      queue.add("visible first", { ...validOptions, queueDispatchMode: "turn-end" });
      queue.add(
        "hidden later",
        { ...validOptions, queueDispatchMode: "tool-end" },
        {
          synthetic: true,
          agentInitiated: true,
          sealed: true,
        }
      );

      expect(queue.getQueueDispatchMode()).toBe("tool-end");
      expect(queue.getNextDispatchableMode()).toBe("turn-end");
      queue.dequeueNext();
      expect(queue.getNextDispatchableMode()).toBe("tool-end");
    });

    it("does not update a queue containing only hidden entries", () => {
      queue.add("hidden wake", undefined, { synthetic: true, agentInitiated: true });

      expect(queue.setVisibleQueueDispatchMode("turn-end")).toBe(false);
      expect(queue.getQueueDispatchMode()).toBe("tool-end");
    });

    it("skips withdrawn entries when reporting the next dispatchable mode", () => {
      const validOptions: SendMessageOptions = { model: "gpt-4", agentId: "exec" };
      const withdrawn = new AbortController();
      queue.add(
        "withdrawn wake",
        { ...validOptions, queueDispatchMode: "tool-end" },
        { synthetic: true, agentInitiated: true, cancelSignal: withdrawn.signal }
      );
      expect(queue.getNextDispatchableMode()).toBe("tool-end");

      withdrawn.abort();
      expect(queue.getNextDispatchableMode()).toBeUndefined();
      expect(queue.isEmpty()).toBe(false);

      queue.add("follow up", { ...validOptions, queueDispatchMode: "turn-end" });
      expect(queue.getNextDispatchableMode()).toBe("turn-end");
      expect(queue.getVisibleQueueDispatchMode()).toBe("turn-end");
    });

    it.each(["admission", "task", "compaction"] as const)(
      "uses the first surviving entry's mode after %s admission goes stale",
      (gate) => {
        const stale = { admission: false, task: false, compaction: false };
        queue.add(
          "automatic guidance",
          { model: "gpt-4", agentId: "exec", queueDispatchMode: "tool-end" },
          {
            synthetic: true,
            sealed: true,
            admissionStale: () => stale.admission,
            turnAdmission: {
              admissionStale: () => stale.task,
              onEnqueued: () => undefined,
              onAdmitted: () => undefined,
              onDisposed: () => undefined,
            },
            compactionAdmissionStale: () => stale.compaction,
          }
        );
        expect(queue.hasDispatchableEntries()).toBe(true);
        expect(queue.getNextDispatchableMode()).toBe("tool-end");

        stale[gate] = true;
        expect(queue.hasDispatchableEntries()).toBe(false);
        expect(queue.getNextDispatchableMode()).toBeUndefined();
        // Refusal/cancellation callbacks still belong to the normal FIFO drain.
        expect(queue.isEmpty()).toBe(false);

        queue.add("held user input", {
          model: "gpt-4",
          agentId: "exec",
          queueDispatchMode: "turn-end",
        });
        expect(queue.hasDispatchableEntries()).toBe(true);
        expect(queue.getNextDispatchableMode()).toBe("turn-end");
        expect(queue.getNextQueueCutCandidate()?.dispatchMode).toBe("turn-end");
      }
    );

    it("should reset mode to tool-end when cleared", () => {
      queue.add("Follow up", {
        model: "gpt-4",
        agentId: "exec",
        queueDispatchMode: "turn-end",
      });

      queue.clear();

      expect(queue.getQueueDispatchMode()).toBe("tool-end");
    });
  });

  describe("promoteAheadOfHiddenTurnEnd", () => {
    const validOptions: SendMessageOptions = { model: "gpt-4", agentId: "exec" };
    const hidden = { synthetic: true, agentInitiated: true, sealed: true };

    it("moves a tool-end progress report ahead of hidden turn-end predecessors so it cuts the turn", () => {
      queue.addOnce(
        "peer message",
        { ...validOptions, queueDispatchMode: "turn-end" },
        "agent-msg:child:1",
        hidden
      );
      expect(queue.getNextDispatchableMode()).toBe("turn-end");

      expect(
        queue.addOnce(
          "progress report",
          { ...validOptions, queueDispatchMode: "tool-end" },
          "agent-report:child:call-1",
          { ...hidden, promoteAheadOfHiddenTurnEnd: true }
        )
      ).toBe(true);

      expect(queue.getNextDispatchableMode()).toBe("tool-end");
      expect(queue.getMessages()).toEqual(["progress report", "peer message"]);
      // The dedupe key follows the promoted entry, not the old tail.
      expect(queue.removeByDedupeKeyPrefix("agent-report:child:").removedCount).toBe(1);
      expect(queue.getMessages()).toEqual(["peer message"]);
    });

    it("predicts whether a promoted tool-end add becomes the head", () => {
      const promote = () =>
        queue.add(
          "promoted",
          { ...validOptions, queueDispatchMode: "tool-end" },
          { ...hidden, promoteAheadOfHiddenTurnEnd: true }
        );
      const scenarios: Array<[string, () => void, boolean]> = [
        ["empty", () => undefined, true],
        [
          "hidden turn-end only",
          () => queue.add("peer", { ...validOptions, queueDispatchMode: "turn-end" }, hidden),
          true,
        ],
        [
          "user-authored entry",
          () => queue.add("user", { ...validOptions, queueDispatchMode: "turn-end" }),
          false,
        ],
        [
          "hidden tool-end entry",
          () => queue.add("tool-end", { ...validOptions, queueDispatchMode: "tool-end" }, hidden),
          false,
        ],
        [
          // The tool-end entry cannot cut from behind the turn-end entry, so it is overtaken too.
          "hidden tool-end entry behind a hidden turn-end entry",
          () => {
            queue.add("peer", { ...validOptions, queueDispatchMode: "turn-end" }, hidden);
            queue.add("tool-end", { ...validOptions, queueDispatchMode: "tool-end" }, hidden);
          },
          true,
        ],
      ];
      for (const [name, seed, expected] of scenarios) {
        queue = new MessageQueue();
        seed();
        expect([name, queue.promotedToolEndWouldLead()]).toEqual([name, expected]);
        promote();
        // The prediction must agree with where the promoted entry actually lands.
        expect([name, queue.getMessages()[0] === "promoted"]).toEqual([name, expected]);
      }
    });

    it.each(["cancel", "admission", "task", "compaction"] as const)(
      "promotion, dispatch and correlation agree after hidden %s withdrawal",
      (gate) => {
        const turnMetadata: MuxMessageMetadata = {
          type: "workspace-turn-task",
          taskHandleId: "wst_parent",
          ownerWorkspaceId: "grandparent",
          turnId: "turn-1",
        };
        for (const mode of ["tool-end", "turn-end"] as const) {
          queue = new MessageQueue();
          const withdrawn = new AbortController();
          let stale = false;
          queue.add(
            "withdrawn wake",
            { ...validOptions, queueDispatchMode: mode },
            {
              ...hidden,
              cancelSignal: withdrawn.signal,
              admissionStale: () => gate === "admission" && stale,
              turnAdmission: {
                admissionStale: () => gate === "task" && stale,
                onEnqueued: () => undefined,
                onAdmitted: () => undefined,
                onDisposed: () => undefined,
              },
              compactionAdmissionStale: () => gate === "compaction" && stale,
            }
          );
          const peerCanceled = () => undefined;
          queue.add(
            "peer message",
            { ...validOptions, queueDispatchMode: "turn-end", muxMetadata: turnMetadata },
            { ...hidden, workspaceTurnContinuation: true, onCanceled: peerCanceled }
          );
          expect(queue.promotedToolEndWouldLead()).toBe(mode === "turn-end");
          if (gate === "cancel") withdrawn.abort();
          stale = true;
          expect(queue.promotedToolEndWouldLead()).toBe(true);
          expect(
            queue.hasAllWorkspaceTurnContinuations("wst_parent", "grandparent", "turn-1", {
              promoteAheadOfHiddenTurnEnd: true,
            })
          ).toBe(true);
          queue.add(
            "progress report",
            { ...validOptions, queueDispatchMode: "tool-end", muxMetadata: turnMetadata },
            { ...hidden, workspaceTurnContinuation: true, promoteAheadOfHiddenTurnEnd: true }
          );
          expect(queue.getNextDispatchableMode()).toBe("tool-end");
          expect(queue.dequeueNext().message).toBe("withdrawn wake");
          const promoted = queue.dequeueNext();
          expect(promoted.message).toBe("progress report");
          expect(promoted.options?.muxMetadata).toEqual(turnMetadata);
          const skipped = queue.dequeueNext();
          expect(skipped.message).toBe("peer message");
          expect(skipped.options?.muxMetadata).toEqual(turnMetadata);
          expect(skipped.internal?.onCanceled).toBe(peerCanceled);
        }
      }
    );

    it("never overtakes a user-authored turn-end entry", () => {
      queue.add("hidden turn-end", { ...validOptions, queueDispatchMode: "turn-end" }, hidden);
      queue.add("user wait for turn end", { ...validOptions, queueDispatchMode: "turn-end" });
      queue.add(
        "later hidden turn-end",
        { ...validOptions, queueDispatchMode: "turn-end" },
        hidden
      );

      queue.add(
        "progress report",
        { ...validOptions, queueDispatchMode: "tool-end" },
        { ...hidden, promoteAheadOfHiddenTurnEnd: true }
      );

      expect(queue.getMessages()).toEqual([
        "hidden turn-end",
        "user wait for turn end",
        "progress report",
        "later hidden turn-end",
      ]);
      expect(queue.getNextDispatchableMode()).toBe("turn-end");
    });

    it("keeps FIFO order behind an earlier tool-end entry and without the flag", () => {
      queue.add("hidden tool-end", { ...validOptions, queueDispatchMode: "tool-end" }, hidden);
      queue.add("hidden turn-end", { ...validOptions, queueDispatchMode: "turn-end" }, hidden);
      queue.add(
        "promoted",
        { ...validOptions, queueDispatchMode: "tool-end" },
        { ...hidden, promoteAheadOfHiddenTurnEnd: true }
      );
      queue.add("plain tool-end", { ...validOptions, queueDispatchMode: "tool-end" }, hidden);

      expect(queue.getMessages()).toEqual([
        "hidden tool-end",
        "promoted",
        "hidden turn-end",
        "plain tool-end",
      ]);
    });

    it("strips a skipped continuation's correlation, matching other reorders", () => {
      const onCanceled = () => undefined;
      queue.add(
        "continuation report",
        {
          ...validOptions,
          queueDispatchMode: "turn-end",
          muxMetadata: {
            type: "workspace-turn-task",
            taskHandleId: "wst_followup",
            ownerWorkspaceId: "parent-workspace",
            turnId: "turn-1",
          },
        },
        { ...hidden, workspaceTurnContinuation: true, onCanceled }
      );
      queue.add(
        "progress report",
        { ...validOptions, queueDispatchMode: "tool-end" },
        { ...hidden, promoteAheadOfHiddenTurnEnd: true }
      );

      expect(queue.dequeueNext().message).toBe("progress report");
      const skipped = queue.dequeueNext();
      expect(skipped.message).toBe("continuation report");
      expect(skipped.options?.muxMetadata).toBeUndefined();
      expect(skipped.internal?.onCanceled).toBeUndefined();
    });

    it("keeps same-turn correlation on skipped entries when the promoted report continues that turn", () => {
      // Parent runs as a delegated workspace turn: both the child's ancestor-bound peer message
      // and its later progress report continue the same turn. Promotion must revalidate with the
      // promoted entry's own metadata populated, or the peer message would be stripped and later
      // supersede the turn instead of continuing it.
      const turnMetadata: MuxMessageMetadata = {
        type: "workspace-turn-task",
        taskHandleId: "wst_parent",
        ownerWorkspaceId: "grandparent",
        turnId: "turn-1",
      };
      const peerCanceled = () => undefined;
      queue.add(
        "peer message",
        { ...validOptions, queueDispatchMode: "turn-end", muxMetadata: turnMetadata },
        { ...hidden, workspaceTurnContinuation: true, onCanceled: peerCanceled }
      );
      queue.add(
        "progress report",
        { ...validOptions, queueDispatchMode: "tool-end", muxMetadata: turnMetadata },
        { ...hidden, workspaceTurnContinuation: true, promoteAheadOfHiddenTurnEnd: true }
      );

      expect(queue.hasAllWorkspaceTurnContinuations("wst_parent", "grandparent", "turn-1")).toBe(
        true
      );
      const promoted = queue.dequeueNext();
      expect(promoted.message).toBe("progress report");
      expect(promoted.options?.muxMetadata).toEqual(turnMetadata);
      const skipped = queue.dequeueNext();
      expect(skipped.message).toBe("peer message");
      expect(skipped.options?.muxMetadata).toEqual(turnMetadata);
      expect(skipped.internal?.onCanceled).toBe(peerCanceled);
    });

    it("ignores the hidden turn-end entries a promoted report overtakes when judging its correlation", () => {
      // A queued heartbeat (hidden, turn-end, uncorrelated) would make the plain check report a
      // superseding predecessor and strip the report's correlation before enqueue — yet the
      // promoted report dispatches ahead of it, so it must keep continuing the delegated turn.
      const turnMetadata: MuxMessageMetadata = {
        type: "workspace-turn-task",
        taskHandleId: "wst_parent",
        ownerWorkspaceId: "grandparent",
        turnId: "turn-1",
      };
      const ahead = (): boolean =>
        queue.hasAllWorkspaceTurnContinuations("wst_parent", "grandparent", "turn-1", {
          promoteAheadOfHiddenTurnEnd: true,
        });

      expect(ahead()).toBe(true);
      queue.add(
        "same-turn follow-up",
        { ...validOptions, queueDispatchMode: "tool-end", muxMetadata: turnMetadata },
        hidden
      );
      expect(ahead()).toBe(true);

      queue.addOnce(
        "heartbeat",
        { ...validOptions, queueDispatchMode: "turn-end" },
        "heartbeat-request",
        hidden
      );
      expect(queue.hasAllWorkspaceTurnContinuations("wst_parent", "grandparent", "turn-1")).toBe(
        false
      );
      expect(ahead()).toBe(true);

      // An uncorrelated tool-end entry behind the heartbeat cuts nothing, so the report overtakes
      // it too.
      queue.add("unrelated tool-end", { ...validOptions, queueDispatchMode: "tool-end" }, hidden);
      expect(ahead()).toBe(true);
    });

    it("counts an uncorrelated tool-end entry the promoted report stays behind", () => {
      // The tool-end entry leads and cuts on its own, so the report dispatches after it.
      queue.add("unrelated tool-end", { ...validOptions, queueDispatchMode: "tool-end" }, hidden);
      queue.add("peer message", { ...validOptions, queueDispatchMode: "turn-end" }, hidden);
      expect(
        queue.hasAllWorkspaceTurnContinuations("wst_parent", "grandparent", "turn-1", {
          promoteAheadOfHiddenTurnEnd: true,
        })
      ).toBe(false);
    });

    it("counts a user-authored turn-end tail as a predecessor for a promoted report", () => {
      queue.add("user wait for turn end", { ...validOptions, queueDispatchMode: "turn-end" });
      expect(
        queue.hasAllWorkspaceTurnContinuations("wst_parent", "grandparent", "turn-1", {
          promoteAheadOfHiddenTurnEnd: true,
        })
      ).toBe(false);
    });
  });

  describe("workspace turn metadata", () => {
    const metadata: MuxMessageMetadata = {
      type: "workspace-turn-task",
      taskHandleId: "wst_followup",
      ownerWorkspaceId: "parent-workspace",
      turnId: "turn-1",
    };

    it("should queue user messages behind a workspace-turn follow-up instead of erroring", () => {
      // Regression: sending a message while an internal workspace-turn follow-up
      // was queued used to fail with "Cannot queue additional messages".
      const onAccepted = () => undefined;
      queue.add(
        "Follow up",
        { model: "gpt-4", agentId: "exec", muxMetadata: metadata },
        { agentInitiated: true, onAccepted }
      );

      expect(queue.add("Second message")).toBe(true);
      expect(queue.getMessages()).toEqual(["Follow up", "Second message"]);

      // FIFO: the workspace turn dispatches first with its metadata + callbacks...
      const first = queue.dequeueNext();
      expect(first.message).toBe("Follow up");
      expect((first.options?.muxMetadata as MuxMessageMetadata).type).toBe("workspace-turn-task");
      expect(first.internal?.onAccepted).toBe(onAccepted);

      // ...and the user message dispatches after it, without adopting either.
      const second = queue.dequeueNext();
      expect(second.message).toBe("Second message");
      expect(second.options?.muxMetadata).toBeUndefined();
      expect(second.internal).toBeUndefined();
      expect(queue.isEmpty()).toBe(true);
    });

    it("should queue a workspace-turn follow-up behind pending messages", () => {
      queue.add("Normal message");
      expect(
        queue.add("Follow up", { model: "gpt-4", agentId: "exec", muxMetadata: metadata })
      ).toBe(true);
      expect(queue.hasWorkspaceTurn("wst_followup")).toBe(true);

      const first = queue.dequeueNext();
      expect(first.message).toBe("Normal message");
      expect(first.options?.muxMetadata).toBeUndefined();
      expect(queue.hasWorkspaceTurn("wst_followup")).toBe(true);

      const second = queue.dequeueNext();
      expect((second.options?.muxMetadata as MuxMessageMetadata).type).toBe("workspace-turn-task");
      expect(queue.hasWorkspaceTurn("wst_followup")).toBe(false);
    });

    it("should detect only the next entry with the exact workspace-turn correlation", () => {
      queue.add("Normal message");
      queue.add("Follow up", { model: "gpt-4", agentId: "exec", muxMetadata: metadata });

      expect(
        queue.hasNextWorkspaceTurnContinuation("wst_followup", "parent-workspace", "turn-1")
      ).toBe(false);

      queue.dequeueNext();
      expect(
        queue.hasNextWorkspaceTurnContinuation("wst_followup", "parent-workspace", "turn-1")
      ).toBe(true);
      expect(
        queue.hasNextWorkspaceTurnContinuation("wst_other", "parent-workspace", "turn-1")
      ).toBe(false);
    });

    it("should reject a same-turn continuation when any queued predecessor is unrelated", () => {
      queue.add("First follow up", { model: "gpt-4", agentId: "exec", muxMetadata: metadata });
      queue.add("Second follow up", { model: "gpt-4", agentId: "exec", muxMetadata: metadata });

      expect(
        queue.hasAllWorkspaceTurnContinuations("wst_followup", "parent-workspace", "turn-1")
      ).toBe(true);

      queue.add("Unrelated message");

      expect(
        queue.hasAllWorkspaceTurnContinuations("wst_followup", "parent-workspace", "turn-1")
      ).toBe(false);
    });

    it.each(["continuation", "wake", "manual"] as const)(
      "ignores withdrawn predecessors when the live successor is %s",
      (kind) => {
        const options = { model: "gpt-4", agentId: "exec" };
        const canceled = new AbortController();
        queue.add(
          "withdrawn continuation",
          { ...options, muxMetadata: metadata },
          {
            synthetic: true,
            cancelSignal: canceled.signal,
          }
        );
        queue.add(
          "withdrawn wake",
          {
            ...options,
            muxMetadata: { type: "bash-monitor-wake", records: [] },
          },
          { synthetic: true, cancelSignal: canceled.signal }
        );
        canceled.abort();
        expect(queue.getNextQueueCutCandidate()).toBeUndefined();
        expect(queue.isNextEntryBashMonitorWake()).toBe(false);
        expect(
          queue.hasAllWorkspaceTurnContinuations("wst_followup", "parent-workspace", "turn-1")
        ).toBe(true);

        const liveMetadata =
          kind === "continuation"
            ? metadata
            : kind === "wake"
              ? { type: "bash-monitor-wake" as const, records: [] }
              : undefined;
        queue.add("live", { ...options, muxMetadata: liveMetadata, queueDispatchMode: "turn-end" });
        expect(queue.getNextQueueCutCandidate()).toMatchObject({
          muxMetadata: liveMetadata,
          dispatchMode: "turn-end",
        });
        expect(queue.isNextEntryBashMonitorWake()).toBe(kind === "wake");
        expect(
          queue.hasNextWorkspaceTurnContinuation("wst_followup", "parent-workspace", "turn-1")
        ).toBe(kind === "continuation");
        expect(
          queue.hasAllWorkspaceTurnContinuations("wst_followup", "parent-workspace", "turn-1")
        ).toBe(kind === "continuation");
      }
    );

    it("exposes the head entry's metadata and dispatch mode as the queue-cut candidate", () => {
      expect(queue.getNextQueueCutCandidate()).toBeUndefined();

      queue.add("Follow up", {
        model: "gpt-4",
        agentId: "exec",
        muxMetadata: metadata,
        queueDispatchMode: "turn-end",
      });

      const candidate = queue.getNextQueueCutCandidate();
      expect(candidate?.dispatchMode).toBe("turn-end");
      expect((candidate?.muxMetadata as MuxMessageMetadata).type).toBe("workspace-turn-task");
    });

    it("dispatch returns the cut candidate's entry identity and the entry leaves the queue", () => {
      queue.add("Follow up", { model: "gpt-4", agentId: "exec", muxMetadata: metadata });
      queue.add("Manual user message");
      const candidate = queue.getNextQueueCutCandidate();
      expect(candidate).toBeDefined();
      expect(queue.hasEntry(candidate!.entryId)).toBe(true);

      const dispatched = queue.dequeueNext();
      expect(dispatched.entryId).toBe(candidate!.entryId);
      expect(queue.hasEntry(candidate!.entryId)).toBe(false);
      // The remaining entry keeps its own identity.
      expect(queue.getNextQueueCutCandidate()?.entryId).not.toBe(candidate!.entryId);
      expect(queue.hasEntry(queue.getNextQueueCutCandidate()!.entryId)).toBe(true);
    });

    it("never batches a user message into a sealed workspace-turn entry", () => {
      // Cut attribution reads the head entry's muxMetadata; the sealing
      // invariant guarantees a manual user message queued after a
      // workspace-turn follow-up lands in a SEPARATE entry, so workspace-turn
      // metadata can never mask user-authored text.
      queue.add("Follow up", { model: "gpt-4", agentId: "exec", muxMetadata: metadata });
      queue.add("Manual user message");

      expect(queue.getMessages()).toEqual(["Follow up", "Manual user message"]);
      expect((queue.getNextQueueCutCandidate()?.muxMetadata as MuxMessageMetadata).type).toBe(
        "workspace-turn-task"
      );

      queue.dequeueNext();
      const next = queue.getNextQueueCutCandidate();
      expect(next).toBeDefined();
      expect(next?.muxMetadata).toBeUndefined();
    });

    it("should strip correlation when queue reordering moves user input ahead", () => {
      const onCanceled = () => undefined;
      const onAcceptedPreStreamFailure = () => undefined;
      queue.add(
        "Background report",
        { model: "gpt-4", agentId: "exec", muxMetadata: metadata },
        {
          synthetic: true,
          agentInitiated: true,
          workspaceTurnContinuation: true,
          onCanceled,
          onAcceptedPreStreamFailure,
        }
      );
      queue.add("User send now", { model: "gpt-4", agentId: "exec" });

      expect(queue.setVisibleQueueDispatchMode("tool-end")).toBe(true);

      const first = queue.dequeueNext();
      expect(first.message).toBe("User send now");

      const second = queue.dequeueNext();
      expect(second.message).toBe("Background report");
      expect(second.options?.muxMetadata).toBeUndefined();
      expect(second.internal?.onCanceled).toBeUndefined();
      expect(second.internal?.onAcceptedPreStreamFailure).toBeUndefined();
    });

    it("should keep peer trigger identity but drop owner callbacks when correlation is stripped", () => {
      const onCanceled = () => undefined;
      const onAcceptedPreStreamFailure = () => undefined;
      queue.add(
        "Peer trigger",
        {
          model: "gpt-4",
          agentId: "exec",
          muxMetadata: {
            ...metadata,
            agentPeerMessageTrigger: { fromWorkspaceId: "sib-a", relationship: "sibling" },
          },
        },
        {
          synthetic: true,
          agentInitiated: true,
          workspaceTurnContinuation: true,
          onCanceled,
          onAcceptedPreStreamFailure,
        }
      );
      queue.add("User send now", { model: "gpt-4", agentId: "exec" });

      expect(queue.setVisibleQueueDispatchMode("tool-end")).toBe(true);

      const first = queue.dequeueNext();
      expect(first.message).toBe("User send now");

      // The superseded correlation is stripped, but a peer trigger keeps its
      // machine-notification identity (downgraded to plain peer attribution). The callbacks
      // settle the superseded owner handle, so they are dropped like any other entry's.
      const second = queue.dequeueNext();
      expect(second.options?.muxMetadata).toEqual({
        type: "agent-peer-message",
        fromWorkspaceId: "sib-a",
        relationship: "sibling",
      });
      expect(second.internal?.onCanceled).toBeUndefined();
      expect(second.internal?.onAcceptedPreStreamFailure).toBeUndefined();
    });

    it("retains the sender's receipt callbacks when reordering supersedes a CLI continuation", () => {
      const onCanceled = () => undefined;
      const onAcceptedPreStreamFailure = () => undefined;
      const cliReceipt = { requestId: "peer" };
      queue.add(
        "Peer trigger",
        { model: "gpt-4", agentId: "exec", muxMetadata: metadata },
        {
          synthetic: true,
          agentInitiated: true,
          workspaceTurnContinuation: true,
          cliReceipt,
          onCanceled,
          onAcceptedPreStreamFailure,
        }
      );
      queue.add("Send now", { model: "gpt-4", agentId: "exec" });
      expect(queue.setVisibleQueueDispatchMode("tool-end")).toBe(true);
      expect(queue.dequeueNext().message).toBe("Send now");
      const peer = queue.dequeueNext();
      expect(peer.options?.muxMetadata).toBeUndefined();
      expect(peer.internal?.cliReceipt).toBe(cliReceipt);
      expect(peer.internal?.onCanceled).toBe(onCanceled);
      expect(peer.internal?.onAcceptedPreStreamFailure).toBe(onAcceptedPreStreamFailure);
    });

    it("should preserve an original queued workspace-turn prompt during reordering", () => {
      const onAccepted = () => undefined;
      const onCanceled = () => undefined;
      queue.add(
        "Original workspace-turn prompt",
        { model: "gpt-4", agentId: "exec", muxMetadata: metadata },
        { agentInitiated: true, onAccepted, onCanceled }
      );
      queue.add("User send now", { model: "gpt-4", agentId: "exec" });

      expect(queue.setVisibleQueueDispatchMode("tool-end")).toBe(true);

      const first = queue.dequeueNext();
      expect(first.message).toBe("User send now");

      const second = queue.dequeueNext();
      expect(second.message).toBe("Original workspace-turn prompt");
      expect(second.options?.muxMetadata).toEqual(metadata);
      expect(second.internal?.onAccepted).toBe(onAccepted);
      expect(second.internal?.onCanceled).toBe(onCanceled);
    });

    it("should preserve internal workspace-turn callbacks", () => {
      const onAccepted = () => undefined;
      const onAcceptedPreStreamFailure = () => undefined;
      const onCanceled = () => undefined;

      queue.add(
        "Follow up",
        { model: "gpt-4", agentId: "exec", muxMetadata: metadata },
        { agentInitiated: true, onAccepted, onAcceptedPreStreamFailure, onCanceled }
      );

      const clearCallbacks = queue.getClearCallbacks();
      expect(clearCallbacks).toHaveLength(1);
      expect(clearCallbacks[0].onCanceled).toBe(onCanceled);

      const { internal } = queue.dequeueNext();
      expect(internal?.agentInitiated).toBe(true);
      expect(internal?.onAccepted).toBe(onAccepted);
      expect(internal?.onAcceptedPreStreamFailure).toBe(onAcceptedPreStreamFailure);
      expect(internal?.onCanceled).toBe(onCanceled);
    });

    it("removeWorkspaceTurn drops only the matching entry and keeps user messages", () => {
      const onCanceled = () => undefined;
      queue.add("User message before");
      queue.add(
        "Follow up",
        { model: "gpt-4", agentId: "exec", muxMetadata: metadata },
        { agentInitiated: true, onCanceled }
      );
      queue.add("User message after");

      expect(queue.removeWorkspaceTurn("wst_other")).toBeNull();

      const callbacks = queue.removeWorkspaceTurn("wst_followup");
      expect(callbacks?.onCanceled).toBe(onCanceled);
      expect(queue.hasWorkspaceTurn("wst_followup")).toBe(false);
      // Unrelated queued input survives the targeted cancel.
      expect(queue.getMessages()).toEqual(["User message before", "User message after"]);
    });

    it("should report clear callbacks for every pending entry", () => {
      const onCanceledFirst = () => undefined;
      const onCanceledSecond = () => undefined;

      queue.add(
        "First follow up",
        { model: "gpt-4", agentId: "exec" },
        {
          onCanceled: onCanceledFirst,
        }
      );
      queue.add("User message in between");
      queue.add(
        "Second follow up",
        { model: "gpt-4", agentId: "exec" },
        {
          onCanceled: onCanceledSecond,
        }
      );

      const clearCallbacks = queue.getClearCallbacks();
      expect(clearCallbacks.map((callbacks) => callbacks.onCanceled)).toEqual([
        onCanceledFirst,
        onCanceledSecond,
      ]);
    });
  });

  describe("goal intervention policy", () => {
    it("should preserve steering policy for queued user messages", () => {
      queue.add("Steer next turn", {
        model: "gpt-4",
        agentId: "exec",
        goalInterventionPolicy: "steer",
      });

      const { options } = queue.dequeueNext();

      expect(options?.goalInterventionPolicy).toBe("steer");
    });

    it("should keep explicit pause sticky when mixed with steering", () => {
      queue.add("Pause this goal", {
        model: "gpt-4",
        agentId: "exec",
        goalInterventionPolicy: "pause",
      });
      queue.add("Also steer", {
        model: "gpt-4",
        agentId: "exec",
        goalInterventionPolicy: "steer",
      });

      const { options } = queue.dequeueNext();

      expect(options?.goalInterventionPolicy).toBe("pause");
    });

    it("should reset goal intervention policy when cleared", () => {
      queue.add("Pause this goal", {
        model: "gpt-4",
        agentId: "exec",
        goalInterventionPolicy: "pause",
      });

      queue.clear();
      queue.add("Plain follow-up", { model: "gpt-4", agentId: "exec" });

      const { options } = queue.dequeueNext();
      expect(options?.goalInterventionPolicy).toBeUndefined();
    });
  });

  describe("addOnce", () => {
    it("should dedupe repeated entries by key", () => {
      const image = { url: "data:image/png;base64,abc", mediaType: "image/png" };
      const addedFirst = queue.addOnce(
        "Follow up",
        { model: "gpt-4", agentId: "exec", fileParts: [image] },
        "follow-up"
      );
      const addedSecond = queue.addOnce(
        "Follow up",
        { model: "gpt-4", agentId: "exec", fileParts: [image] },
        "follow-up"
      );

      expect(addedFirst).toBe(true);
      expect(addedSecond).toBe(false);
      expect(queue.getMessages()).toEqual(["Follow up"]);
      expect(queue.getFileParts()).toEqual([image]);
    });

    it("keeps ordinary addOnce batching semantics for non-removable dedupe keys", () => {
      const queue = new MessageQueue();
      queue.add("User follow-up");
      queue.addOnce("Heartbeat", undefined, "heartbeat-request");

      expect(queue.getMessages()).toEqual(["User follow-up", "Heartbeat"]);
    });

    it("removes entries by dedupe key prefix while preserving unrelated messages", () => {
      const queue = new MessageQueue();
      queue.addOnce("child one", undefined, "agent-report:child-one:update", {
        synthetic: true,
      });
      queue.addOnce("child two", undefined, "agent-report:child-two:update", {
        synthetic: true,
      });
      queue.add("other synthetic", undefined, { synthetic: true });

      expect(queue.removeByDedupeKeyPrefix("agent-report:child-one:")).toEqual({
        removedCount: 1,
        callbacks: [],
      });
      expect(queue.hasDedupeKey("agent-report:child-one:update")).toBe(false);
      expect(queue.hasDedupeKey("agent-report:child-two:update")).toBe(true);
      expect(queue.dequeueNext().message).toBe("child two");
      expect(queue.dequeueNext().message).toBe("other synthetic");
    });

    it("should report pending dedupe keys and reset them when the queue clears", () => {
      expect(queue.hasDedupeKey("heartbeat-request")).toBe(false);

      queue.addOnce("Heartbeat", { model: "gpt-4", agentId: "exec" }, "heartbeat-request");
      expect(queue.hasDedupeKey("heartbeat-request")).toBe(true);

      // Drain and user-clear both go through clear(), which must release the key so the
      // next scheduled message can enqueue again.
      queue.clear();
      expect(queue.hasDedupeKey("heartbeat-request")).toBe(false);
      expect(
        queue.addOnce("Heartbeat", { model: "gpt-4", agentId: "exec" }, "heartbeat-request")
      ).toBe(true);
    });

    it("holdsOnlyDedupeKey is true only when the keyed entry is the sole queue content", () => {
      // Empty queue: nothing to supersede.
      expect(queue.holdsOnlyDedupeKey("heartbeat-request")).toBe(false);

      // Sole keyed entry: droppable so later real input never batches behind it.
      queue.addOnce("Heartbeat", { model: "gpt-4", agentId: "exec" }, "heartbeat-request");
      expect(queue.holdsOnlyDedupeKey("heartbeat-request")).toBe(true);

      // Once anything else shares the queue, a blanket drop would destroy real input.
      queue.add("User follow-up", { model: "gpt-4", agentId: "exec" });
      expect(queue.holdsOnlyDedupeKey("heartbeat-request")).toBe(false);
    });

    it("should dedupe a keyed entry queued behind an existing plain message", () => {
      queue.add("User follow-up", { model: "gpt-4", agentId: "exec" });

      expect(
        queue.addOnce("Heartbeat", { model: "gpt-4", agentId: "exec" }, "heartbeat-request")
      ).toBe(true);
      expect(
        queue.addOnce("Heartbeat", { model: "gpt-4", agentId: "exec" }, "heartbeat-request")
      ).toBe(false);
      expect(queue.getMessages()).toEqual(["User follow-up", "Heartbeat"]);
    });

    it("prioritizeNextUserEntry moves user input ahead of hidden background work", () => {
      queue.add("Background wake", { model: "gpt-4", agentId: "exec" }, { synthetic: true });
      queue.add("User send now", { model: "gpt-4", agentId: "exec" });
      queue.add(
        "Later background wake",
        { model: "gpt-4", agentId: "exec" },
        {
          synthetic: true,
        }
      );

      expect(queue.prioritizeNextUserEntry()).toBe(true);
      expect(queue.dequeueNext().message).toBe("User send now");
      expect(queue.dequeueNext().message).toBe("Background wake");
      expect(queue.dequeueNext().message).toBe("Later background wake");
      expect(queue.prioritizeNextUserEntry()).toBe(false);
    });

    it("should release a dedupe key when its entry dispatches", () => {
      queue.addOnce("Heartbeat", { model: "gpt-4", agentId: "exec" }, "heartbeat-request");
      expect(queue.hasDedupeKey("heartbeat-request")).toBe(true);

      queue.dequeueNext();

      // The key belongs to the dispatched entry, so the next scheduled message
      // can enqueue again even if other entries were still pending.
      expect(queue.hasDedupeKey("heartbeat-request")).toBe(false);
      expect(
        queue.addOnce("Heartbeat", { model: "gpt-4", agentId: "exec" }, "heartbeat-request")
      ).toBe(true);
    });
  });

  describe("multi-message batching", () => {
    it("should batch multiple follow-up messages", () => {
      queue.add("First message");
      queue.add("Second message");
      queue.add("Third message");

      expect(queue.getMessages()).toEqual(["First message", "Second message", "Third message"]);
      expect(queue.getDisplayText()).toBe("First message\nSecond message\nThird message");
    });

    it("restores each batched add's authored text while dispatching the provider-facing text", () => {
      const review = {
        filePath: "src/a.ts",
        lineRange: "1",
        selectedCode: "a()",
        userNote: "note",
      };
      const options = { model: "claude-3-5-sonnet-20241022", agentId: "exec" };
      queue.add("<review>note</review>\n\nFirst authored", {
        ...options,
        muxMetadata: { type: "normal", reviews: [review] },
        authoredText: "First authored",
      });
      // A review-only add has no authored text; a plain add's authored text is the message.
      queue.add("<review>only</review>", { ...options, authoredText: "" });
      queue.add("Plain follow-up", options);

      expect(queue.getInputForRestore()).toEqual({
        text: "First authored\nPlain follow-up",
        fileParts: [],
        reviews: [review],
      });
      const dispatched = queue.dequeueNext();
      expect(dispatched.message).toBe(
        "<review>note</review>\n\nFirst authored\n<review>only</review>\nPlain follow-up"
      );
      expect(dispatched.options != null && "authoredText" in dispatched.options).toBe(false);
    });

    it("restores the reviews of every batched add, behind a /compact too", () => {
      // Codex PRRT_kwDOPxxmWM6rZqyS: the entry keeps only its first add's metadata, so a later
      // review-only send lost its reviews when a hook blocked the batch and it was restored.
      const first = { filePath: "src/a.ts", lineRange: "1", selectedCode: "a()", userNote: "1" };
      const second = { filePath: "src/b.ts", lineRange: "2", selectedCode: "b()", userNote: "2" };
      const options = { model: "claude-3-5-sonnet-20241022", agentId: "exec" };
      queue.add("Summarize the conversation.", {
        ...options,
        agentId: "compact",
        muxMetadata: { type: "compaction-request", rawCommand: "/compact", parsed: {} },
      });
      queue.add("<review>2</review>", {
        ...options,
        muxMetadata: { type: "normal", reviews: [second] },
        authoredText: "",
      });
      expect(queue.getInputForRestore()?.reviews).toEqual([second]);

      queue.clear();
      queue.add("<review>1</review>", {
        ...options,
        muxMetadata: { type: "normal", reviews: [first] },
        authoredText: "",
      });
      queue.add("<review>2</review>", {
        ...options,
        muxMetadata: { type: "normal", reviews: [second] },
        authoredText: "",
      });
      expect(queue.getInputForRestore()?.reviews).toEqual([first, second]);
      expect(queue.getInputsForRestore()[0]?.reviews).toEqual([first, second]);
      // A held re-send carries them in its metadata too (Codex PRRT_kwDOPxxmWM6s3RUw), also
      // behind a first add whose metadata has no reviews.
      expect(queue.getRestorableManualSends()[0]?.options.muxMetadata).toEqual({
        type: "normal",
        reviews: [first, second],
      });
      // A dispatch carries them too (Codex PRRT_kwDOPxxmWM6s3-n2).
      expect(queue.dequeueNext().options?.muxMetadata).toEqual({
        type: "normal",
        reviews: [first, second],
      });
      queue.clear();
      queue.add("plain", { ...options, muxMetadata: { type: "normal" } });
      queue.add("<review>2</review>", {
        ...options,
        muxMetadata: { type: "normal", reviews: [second] },
        authoredText: "",
      });
      expect(queue.getRestorableManualSends()[0]?.options.muxMetadata).toEqual({
        type: "normal",
        reviews: [second],
      });
    });

    it("restores a /compact follow-up's attachments and review notes from its compaction metadata", () => {
      // Codex P1 (PRRT_kwDOPxxmWM6r_ubq): prepareCompactionMessage keeps them only under
      // parsed.followUpContent; a message.send block that restores the entry must give them back.
      const review = { filePath: "src/a.ts", lineRange: "1", selectedCode: "a()", userNote: "n" };
      const fileParts = [{ url: "data:image/png;base64,aGVsbG8=", mediaType: "image/png" }];
      queue.add("Summarize the conversation.", {
        model: "claude-3-5-sonnet-20241022",
        agentId: "compact",
        muxMetadata: {
          type: "compaction-request",
          rawCommand: "/compact\nfix the bug",
          parsed: {
            followUpContent: {
              text: "fix the bug",
              fileParts,
              reviews: [review],
              model: "claude-3-5-sonnet-20241022",
              agentId: "exec",
            },
          },
        },
      });

      expect(queue.getInputForRestore()).toEqual({
        text: "/compact\nfix the bug",
        fileParts,
        reviews: [review],
      });
      const [perSend] = queue.getInputsForRestore();
      expect(perSend?.fileParts).toEqual(fileParts);
      expect(perSend?.reviews).toEqual([review]);
    });

    it("captures a refused task-attempt entry's full original send only for manual user input", () => {
      const token = () => ({
        admissionStale: () => true,
        onEnqueued: () => undefined,
        onAdmitted: () => undefined,
        onDisposed: () => undefined,
      });
      const review = { filePath: "src/a.ts", lineRange: "1", selectedCode: "a()", userNote: "n" };
      const fileParts = [{ url: "data:image/png;base64,aGVsbG8=", mediaType: "image/png" }];
      queue.add(
        "<review>n</review>\n\nAuthored",
        {
          model: "claude-3-5-sonnet-20241022",
          agentId: "exec",
          queueDispatchMode: "turn-end",
          fileParts,
          muxMetadata: { type: "normal", reviews: [review] },
          authoredText: "Authored",
        },
        { turnAdmission: token() }
      );
      queue.add(
        "automatic wake",
        { model: "claude-3-5-sonnet-20241022", agentId: "exec" },
        {
          turnAdmission: token(),
          acceptanceOrigin: "automatic",
        }
      );

      expect(queue.peekNext()?.refusedManualSend()).toEqual({
        message: "<review>n</review>\n\nAuthored",
        // Re-sent as a new send: the old queue slot's dispatch mode does not carry over.
        options: {
          model: "claude-3-5-sonnet-20241022",
          agentId: "exec",
          fileParts,
          muxMetadata: { type: "normal", reviews: [review] },
          authoredText: "Authored",
        },
        displayText: "Authored",
        attachmentCount: 1,
        reviewCount: 1,
      });
      queue.removeEntry(queue.peekNext()?.identity);
      // Automatic sends are only refused, never kept for the user.
      expect(queue.peekNext()?.refusedManualSend()).toBeUndefined();
    });

    it("runs a send typed behind a queued /compact as its own turn after the compaction", () => {
      const metadata: MuxMessageMetadata = {
        type: "compaction-request",
        rawCommand: "/compact",
        parsed: {},
      };
      const review = {
        filePath: "src/a.ts",
        lineRange: "+1",
        selectedCode: "x",
        userNote: "check this",
      };

      queue.add("Summarize...", {
        model: "anthropic:claude-haiku-4-5",
        agentId: "compact",
        maxOutputTokens: 2000,
        toolPolicy: [{ regex_match: ".*", action: "disable" }],
        muxMetadata: metadata,
      });
      queue.add("And then do this follow-up task", {
        model: "anthropic:claude-sonnet-4-5",
        agentId: "exec",
        muxMetadata: { type: "normal", reviews: [review] },
      });

      expect(queue.getDisplayText()).toBe("/compact\nAnd then do this follow-up task");

      // The compaction runs with only its own text, options and metadata.
      const compaction = queue.dequeueNext();
      expect(compaction.message).toBe("Summarize...");
      expect(compaction.options).toMatchObject({
        model: "anthropic:claude-haiku-4-5",
        agentId: "compact",
        maxOutputTokens: 2000,
        toolPolicy: [{ regex_match: ".*", action: "disable" }],
        muxMetadata: metadata,
      });
      // The typed send follows with its own options and review cards.
      const followUp = queue.dequeueNext();
      expect(followUp.message).toBe("And then do this follow-up task");
      expect(followUp.options).toMatchObject({
        model: "anthropic:claude-sonnet-4-5",
        agentId: "exec",
        muxMetadata: { type: "normal", reviews: [review] },
      });
      expect(queue.isEmpty()).toBe(true);
    });

    it("keeps plan-review feedback one-to-one with its metadata in both queue orderings", () => {
      // The feedback row is authentic only when its metadata and its single envelope text
      // describe the same record. Batching would either drop the metadata (an earlier message
      // owns the entry) or append later text to the envelope — either way the projection
      // rejects the persisted row and the submitted comments silently never appear.
      const envelope = '<mux_plan_review>\n{"v": 1}\n</mux_plan_review>';
      const feedbackMetadata: MuxMessageMetadata = {
        type: "plan-review",
        kind: "feedback",
        recordId: "rec_1",
        snapshotId: "snap_1",
        feedbackId: "fb_1",
      };
      const options: SendMessageOptions = {
        model: "claude-3-5-sonnet-20241022",
        agentId: "plan",
        muxMetadata: feedbackMetadata,
      };

      // Ordinary text first, feedback second.
      queue.add("Also consider caching");
      expect(queue.add(envelope, options)).toBe(true);
      const first = queue.dequeueNext();
      expect(first.message).toBe("Also consider caching");
      expect(first.options?.muxMetadata).toBeUndefined();
      const second = queue.dequeueNext();
      expect(second.message).toBe(envelope);
      expect(second.options?.muxMetadata).toEqual(feedbackMetadata);
      expect(queue.isEmpty()).toBe(true);

      // Feedback first, ordinary text second.
      expect(queue.add(envelope, options)).toBe(true);
      queue.add("And rename the flag");
      const feedback = queue.dequeueNext();
      expect(feedback.message).toBe(envelope);
      expect(feedback.options?.muxMetadata).toEqual(feedbackMetadata);
      const followUp = queue.dequeueNext();
      expect(followUp.message).toBe("And rename the flag");
      expect(followUp.options?.muxMetadata).toBeUndefined();
      expect(queue.isEmpty()).toBe(true);
    });

    it("should queue an agent-skill invocation after a normal message as its own entry", () => {
      queue.add("First message");

      const metadata: MuxMessageMetadata = {
        type: "agent-skill",
        rawCommand: "/init",
        skillName: "init",
        scope: "built-in",
      };

      const options: SendMessageOptions = {
        model: "claude-3-5-sonnet-20241022",
        agentId: "exec",
        muxMetadata: metadata,
      };

      // Skill metadata must not adopt earlier batched texts; the invocation
      // dispatches after the pending messages instead of erroring.
      expect(queue.add("Using skill init", options)).toBe(true);
      expect(queue.getDisplayText()).toBe("First message\n/init");

      const first = queue.dequeueNext();
      expect(first.message).toBe("First message");
      expect(first.options?.muxMetadata).toBeUndefined();

      const second = queue.dequeueNext();
      expect((second.options?.muxMetadata as MuxMessageMetadata).type).toBe("agent-skill");
    });

    it("should queue an MCP prompt invocation after a normal message as its own entry", () => {
      queue.add("First message");

      const metadata: MuxMessageMetadata = {
        type: "normal",
        rawCommand: "/mcp__coder__review src",
        mcpPromptRefs: [
          {
            serverName: "coder",
            promptName: "review",
            commandKey: "mcp__coder__review",
            source: "slash",
            arguments: { path: "src" },
          },
        ],
      };

      // Batching keeps only an entry's first muxMetadata, which would drop the
      // prompt refs and skip snapshot materialization at dispatch.
      expect(
        queue.add("Using MCP prompt coder/review: src", {
          model: "claude-3-5-sonnet-20241022",
          agentId: "exec",
          muxMetadata: metadata,
        })
      ).toBe(true);

      const first = queue.dequeueNext();
      expect(first.message).toBe("First message");
      expect(first.options?.muxMetadata).toBeUndefined();

      const second = queue.dequeueNext();
      expect((second.options?.muxMetadata as MuxMessageMetadata).mcpPromptRefs).toHaveLength(1);
    });

    it("should queue an inline skill reference after a normal message as its own entry", () => {
      queue.add("First message");

      const metadata: MuxMessageMetadata = {
        type: "normal",
        agentSkillRefs: [{ skillName: "tdd", scope: "global", source: "inline" }],
      };

      expect(
        queue.add("Apply $tdd here", {
          model: "claude-3-5-sonnet-20241022",
          agentId: "exec",
          muxMetadata: metadata,
        })
      ).toBe(true);

      const first = queue.dequeueNext();
      expect(first.options?.muxMetadata).toBeUndefined();

      const second = queue.dequeueNext();
      expect((second.options?.muxMetadata as MuxMessageMetadata).agentSkillRefs).toHaveLength(1);
    });

    it("should queue a normal message behind an agent-skill invocation without leaking metadata", () => {
      const metadata: MuxMessageMetadata = {
        type: "agent-skill",
        rawCommand: "/init",
        skillName: "init",
        scope: "built-in",
      };

      queue.add("Use skill init", {
        model: "claude-3-5-sonnet-20241022",
        agentId: "exec",
        muxMetadata: metadata,
      });

      expect(queue.getDisplayText()).toBe("/init");

      // Skill entries are sealed: the follow-up starts a new entry and dispatches
      // after the skill turn instead of adopting its metadata (or erroring).
      expect(queue.add("Follow-up message")).toBe(true);
      expect(queue.getDisplayText()).toBe("/init\nFollow-up message");

      const first = queue.dequeueNext();
      expect(first.message).toBe("Use skill init");
      expect((first.options?.muxMetadata as MuxMessageMetadata).type).toBe("agent-skill");

      const second = queue.dequeueNext();
      expect(second.message).toBe("Follow-up message");
      expect(second.options?.muxMetadata).toBeUndefined();
    });

    it("should produce combined message for API call", () => {
      queue.add("First message", { model: "gpt-4", agentId: "exec" });
      queue.add("Second message");

      const { message, options } = queue.dequeueNext();

      // Messages are joined with newlines
      expect(message).toBe("First message\nSecond message");
      // Latest options are used
      expect(options?.model).toBe("gpt-4");
    });

    it("should batch messages with mixed images", () => {
      const image1 = { url: "data:image/png;base64,abc", mediaType: "image/png" };
      const image2 = { url: "data:image/jpeg;base64,def", mediaType: "image/jpeg" };

      queue.add("Message with image", {
        model: "gpt-4",
        agentId: "exec",
        fileParts: [image1],
      });
      queue.add("Follow-up without image");
      queue.add("Another with image", {
        model: "gpt-4",
        agentId: "exec",
        fileParts: [image2],
      });

      expect(queue.getMessages()).toEqual([
        "Message with image",
        "Follow-up without image",
        "Another with image",
      ]);
      expect(queue.getFileParts()).toEqual([image1, image2]);
      expect(queue.getDisplayText()).toBe(
        "Message with image\nFollow-up without image\nAnother with image"
      );
    });
  });

  describe("internal flags", () => {
    it("should preserve synthetic flag for queued backend messages", () => {
      queue.add(
        "Background maintenance message",
        { model: "gpt-4", agentId: "exec" },
        { synthetic: true }
      );

      const { internal } = queue.dequeueNext();
      expect(internal).toEqual({ synthetic: true });
    });

    it("should keep synthetic and user messages in separate entries", () => {
      queue.add("Idle compaction", { model: "gpt-4", agentId: "compact" }, { synthetic: true });
      queue.add("User follow-up", { model: "gpt-4", agentId: "exec" });

      const background = queue.dequeueNext();
      expect(background.message).toBe("Idle compaction");
      expect(background.internal).toEqual({ synthetic: true });

      const user = queue.dequeueNext();
      expect(user.message).toBe("User follow-up");
      expect(user.internal).toBeUndefined();
    });

    it("should clear synthetic flag when queue is cleared", () => {
      queue.add("Synthetic one", { model: "gpt-4", agentId: "exec" }, { synthetic: true });
      queue.clear();

      queue.add("User message", { model: "gpt-4", agentId: "exec" });
      const { internal } = queue.dequeueNext();
      expect(internal).toBeUndefined();
    });
  });

  describe("getFileParts", () => {
    it("should return accumulated images from multiple messages", () => {
      const image1 = {
        url: "data:image/png;base64,abc",
        mediaType: "image/png",
      };
      const image2 = {
        url: "data:image/jpeg;base64,def",
        mediaType: "image/jpeg",
      };
      const image3 = {
        url: "data:image/gif;base64,ghi",
        mediaType: "image/gif",
      };

      queue.add("First message", {
        model: "gpt-4",
        agentId: "exec",
        fileParts: [image1],
      });
      queue.add("Second message", {
        model: "gpt-4",
        agentId: "exec",
        fileParts: [image2, image3],
      });

      const images = queue.getFileParts();
      expect(images).toEqual([image1, image2, image3]);
    });

    it("should return empty array when no images", () => {
      queue.add("Text only message");
      expect(queue.getFileParts()).toEqual([]);
    });

    it("should return copy of images array", () => {
      const image = {
        type: "file" as const,
        url: "data:image/png;base64,abc",
        mediaType: "image/png",
      };
      queue.add("Message", { model: "gpt-4", agentId: "exec", fileParts: [image] });

      const images1 = queue.getFileParts();
      const images2 = queue.getFileParts();

      expect(images1).toEqual(images2);
      expect(images1).not.toBe(images2); // Different array instances
    });

    it("should clear images when queue is cleared", () => {
      const image = {
        url: "data:image/png;base64,abc",
        mediaType: "image/png",
      };
      queue.add("Message", { model: "gpt-4", agentId: "exec", fileParts: [image] });

      expect(queue.getFileParts()).toHaveLength(1);

      queue.clear();
      expect(queue.getFileParts()).toEqual([]);
    });
  });

  describe("image-only messages", () => {
    it("should accept image-only messages (empty text with images)", () => {
      const image = { url: "data:image/png;base64,abc", mediaType: "image/png" };
      queue.add("", { model: "gpt-4", agentId: "exec", fileParts: [image] });

      expect(queue.getMessages()).toEqual([]);
      expect(queue.getFileParts()).toEqual([image]);
      expect(queue.isEmpty()).toBe(false);
    });

    it("should reject messages with empty text and no images", () => {
      queue.add("", { model: "gpt-4", agentId: "exec" });

      expect(queue.isEmpty()).toBe(true);
      expect(queue.getMessages()).toEqual([]);
      expect(queue.getFileParts()).toEqual([]);
    });

    it("should handle mixed text and image-only messages", () => {
      const image1 = { url: "data:image/png;base64,abc", mediaType: "image/png" };
      const image2 = { url: "data:image/jpeg;base64,def", mediaType: "image/jpeg" };

      queue.add("Text message", { model: "gpt-4", agentId: "exec", fileParts: [image1] });
      queue.add("", { model: "gpt-4", agentId: "exec", fileParts: [image2] }); // Image-only

      expect(queue.getMessages()).toEqual(["Text message"]);
      expect(queue.getFileParts()).toEqual([image1, image2]);
      expect(queue.isEmpty()).toBe(false);
    });

    it("should consider queue non-empty when only images present", () => {
      const image = { url: "data:image/png;base64,abc", mediaType: "image/png" };
      queue.add("", { model: "gpt-4", agentId: "exec", fileParts: [image] });

      expect(queue.isEmpty()).toBe(false);
    });

    it("should produce correct message for image-only queue", () => {
      const image = { url: "data:image/png;base64,abc", mediaType: "image/png" };
      queue.add("", { model: "gpt-4", agentId: "exec", fileParts: [image] });

      const { message, options } = queue.dequeueNext();

      expect(message).toBe("");
      expect(options?.fileParts).toEqual([image]);
      expect(options?.model).toBe("gpt-4");
    });

    it("should return empty string for getDisplayText with image-only", () => {
      const image = { url: "data:image/png;base64,abc", mediaType: "image/png" };
      queue.add("", { model: "gpt-4", agentId: "exec", fileParts: [image] });

      expect(queue.getDisplayText()).toBe("");
    });
  });

  describe("skipOnSendCompaction", () => {
    it("keeps the opt-out on its own entry and forwards it at dispatch", () => {
      // #4721: the opt-out must reach the session for the guarded wake, and must not leak onto
      // (or be lost to) a later plain message batched into the same entry.
      queue.add(
        "guarded wake",
        { model: "gpt-4", agentId: "exec", queueDispatchMode: "tool-end" },
        { synthetic: true, agentInitiated: true, skipOnSendCompaction: true }
      );
      queue.add(
        "plain follow-up",
        { model: "gpt-4", agentId: "exec", queueDispatchMode: "tool-end" },
        { synthetic: true, agentInitiated: true }
      );

      const first = queue.dequeueNext();
      expect(first.message).toBe("guarded wake");
      expect(first.internal?.skipOnSendCompaction).toBe(true);
      const second = queue.dequeueNext();
      expect(second.message).toBe("plain follow-up");
      expect(second.internal?.skipOnSendCompaction).toBeUndefined();
    });
  });

  describe("preTurnMessages", () => {
    const preTurnRow = (id: string) =>
      createMuxMessage(id, "assistant", `payload ${id}`, { timestamp: 0, synthetic: true });

    it("seals entries carrying pre-turn rows and returns them from dequeueNext", () => {
      // r30: a family trigger and its payload row must stay 1:1 — a later
      // synthetic message batching into the same entry would join the trigger
      // texts while both payloads pile onto one dispatch.
      queue.add(
        "trigger one",
        { model: "gpt-4", agentId: "exec", queueDispatchMode: "tool-end" },
        { synthetic: true, agentInitiated: true, preTurnMessages: [preTurnRow("fam-1")] }
      );
      queue.add(
        "trigger two",
        { model: "gpt-4", agentId: "exec", queueDispatchMode: "tool-end" },
        { synthetic: true, agentInitiated: true, preTurnMessages: [preTurnRow("fam-2")] }
      );

      const first = queue.dequeueNext();
      expect(first.message).toBe("trigger one");
      expect(first.internal?.preTurnMessages?.map((row) => row.id)).toEqual(["fam-1"]);

      const second = queue.dequeueNext();
      expect(second.message).toBe("trigger two");
      expect(second.internal?.preTurnMessages?.map((row) => row.id)).toEqual(["fam-2"]);
      expect(queue.isEmpty()).toBe(true);
    });

    it("keeps later plain synthetic messages out of a pre-turn entry", () => {
      queue.add(
        "trigger",
        { model: "gpt-4", agentId: "exec", queueDispatchMode: "tool-end" },
        { synthetic: true, agentInitiated: true, preTurnMessages: [preTurnRow("fam-3")] }
      );
      queue.add(
        "unrelated background wake",
        { model: "gpt-4", agentId: "exec", queueDispatchMode: "tool-end" },
        { synthetic: true, agentInitiated: true }
      );

      const first = queue.dequeueNext();
      expect(first.message).toBe("trigger");
      expect(first.internal?.preTurnMessages?.map((row) => row.id)).toEqual(["fam-3"]);

      const second = queue.dequeueNext();
      expect(second.message).toBe("unrelated background wake");
      expect(second.internal?.preTurnMessages).toBeUndefined();
    });
  });

  // #4448: Stop keeps each restored manual entry as held input; its Send must reproduce the send
  // the drain would have made.
  describe("getRestorableManualSends", () => {
    const reviews = [
      { filePath: "src/file.ts", lineRange: "1", selectedCode: "call()", userNote: "check" },
    ];
    const filePart = { url: "data:text/plain;base64,cXVldWVk", mediaType: "text/plain" };
    const fill = (target: MessageQueue) => {
      target.add(
        "first provider text",
        {
          model: "openai:gpt-5.2",
          agentId: "exec",
          fileParts: [filePart],
          muxMetadata: { type: "normal", reviews },
          authoredText: "first authored",
          queueDispatchMode: "turn-end",
        },
        { acceptanceOrigin: "manual" }
      );
      // Batched into the same entry: the drain sends both texts with the latest options.
      target.add(
        "second",
        { model: "openai:gpt-5.2", agentId: "plan" },
        { acceptanceOrigin: "manual" }
      );
      target.add(
        "background wake",
        { model: "openai:gpt-5.2", agentId: "exec" },
        { synthetic: true }
      );
      target.add(
        "/init",
        {
          model: "openai:gpt-5.2",
          agentId: "exec",
          muxMetadata: {
            type: "agent-skill",
            rawCommand: "/init",
            skillName: "init",
            scope: "built-in",
          },
        },
        { acceptanceOrigin: "manual" }
      );
    };

    it("holds one send per restorable manual entry, equal to what the drain would send", () => {
      fill(queue);
      const drained = new MessageQueue();
      fill(drained);
      const drainSends = [drained.dequeueNext(), drained.dequeueNext(), drained.dequeueNext()];

      const sends = queue.getRestorableManualSends();

      // The synthetic wake is never the user's input.
      expect(sends.map((send) => send.displayText)).toEqual(["first authored\nsecond", "/init"]);
      const expected = [drainSends[0], drainSends[2]];
      sends.forEach((send, index) => {
        const { authoredText, ...options } = send.options;
        expect(send.message).toBe(expected[index].message);
        // The drain passes `fileParts: undefined` when there are none; the held send omits it.
        const drain = expected[index].options;
        if (drain === undefined) throw new Error("the drain sends options for a manual entry");
        const { fileParts, ...drainOptions } = drain;
        expect(options).toEqual({ ...drainOptions, ...(fileParts ? { fileParts } : {}) });
        expect(authoredText).toBe(index === 0 ? "first authored\nsecond" : undefined);
      });
      expect(sends[0].attachmentCount).toBe(1);
      expect(sends[0].reviewCount).toBe(1);
    });

    it("skips canceled and stale entries, like the composer restore", () => {
      const controller = new AbortController();
      queue.add(
        "canceled",
        { model: "openai:gpt-5.2", agentId: "exec" },
        { cancelSignal: controller.signal }
      );
      queue.add(
        "stale",
        { model: "openai:gpt-5.2", agentId: "exec" },
        { admissionStale: () => true }
      );
      queue.add("kept", { model: "openai:gpt-5.2", agentId: "exec" });
      controller.abort();

      expect(queue.getRestorableManualSends().map((send) => send.displayText)).toEqual(["kept"]);
      expect(queue.getInputForRestore()?.text).toBe("kept");
    });
  });

  describe("artifact sends (Artifacts M5b)", () => {
    const interaction = {
      id: "i-1",
      artifactPath: "form.html",
      title: "Form",
      action: "send" as const,
      text: "Ship it",
    };
    const queueArtifactSend = () =>
      queue.add(
        '<artifact_interaction path="form.html">Ship it</artifact_interaction>',
        {
          model: "anthropic:claude-sonnet-4-5",
          agentId: "exec",
          muxMetadata: { type: "normal", artifactInteraction: interaction },
        } as SendMessageOptions,
        { onAccepted: () => undefined }
      );

    it("projects a lone artifact send with its metadata and confirmed text", () => {
      queueArtifactSend();
      expect(queue.getVisibleArtifactInteraction()).toEqual(interaction);
      expect(queue.getVisibleDisplayText()).toBe("Ship it");
    });

    it("drops the metadata once a typed message queues behind it, but keeps the friendly text", () => {
      queueArtifactSend();
      queue.add("and also this");
      expect(queue.getVisibleArtifactInteraction()).toBeUndefined();
      expect(queue.getVisibleDisplayText()).toBe("Ship it\nand also this");
    });
  });
});
