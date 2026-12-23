import Foundation
import Testing
@testable import Xum

struct ActivityGroupsTests {
    private func wake(_ id: String, _ kind: MachineRow.Kind = .backgroundWake) -> ChatMessage {
        ChatMessage(id: id, role: .user, parts: [], special: .machine(MachineRow(kind: kind, summary: id, content: id)))
    }

    private func work(_ id: String, name: String = "bash") -> ChatMessage {
        let tool = ToolCall(id: id + "-tool", name: name, input: [:], state: .done)
        return ChatMessage(id: id, role: .assistant, parts: [.tool(tool)])
    }

    private func group(_ messages: [ChatMessage]) throws -> ActivityGroup {
        let items = TranscriptItem.build(messages)
        #expect(items.count == 1)
        return try #require(items.first?.activity)
    }

    @Test func consecutiveWakesOwnTheirWorkAndNudges() throws {
        let nudge = wake("n", .todoNudge)
        let g = try group([wake("a"), work("1"), nudge, work("2"), wake("b"), work("3")])
        #expect(g.events.map(\.id) == ["a", "b"])
        #expect(g.events.map { $0.work.map(\.id) } == [["1", "2"], ["3"]])
        #expect(g.events.first?.foldedNudges == [nudge])
        #expect(g.events.first?.wakePrompt == "a\n\nn")
        #expect(g.stepCount == 3)
        let standalone = try group([nudge, work("1")])
        #expect(standalone.events.first?.trigger == nudge)
        #expect(standalone.stepCount == 1)
    }

    @Test func ordinaryMessagesPassThroughAndBreakGroups() throws {
        let user = ChatMessage(id: "u", role: .user, parts: [.text(id: "t", "go")])
        #expect(TranscriptItem.build([]).isEmpty)
        #expect(TranscriptItem.build([user, work("1")]) == [.message(0), .message(1)])
        var partial = work("partial"), failed = work("failed"), mixed = work("mixed"), summary = work("summary")
        partial.isPartial = true
        failed.failure = StreamFailure(message: "failed", type: "network")
        mixed.parts.append(.text(id: "t", "answer"))
        summary.compaction = .summary(source: "auto")
        let answered = ToolCall(id: "q", name: "ask_user_question", input: [:],
                                output: ["questions": [], "answers": ["where": "here"]], state: .done)
        let boundaries = [user, partial, failed, mixed, summary, work("plan", name: "propose_plan"),
                          ChatMessage(id: "answer", role: .assistant, parts: [.tool(answered)]),
                          ChatMessage(id: "limit", role: .user, parts: [], special: .goal(GoalCard(isBudgetLimit: true, description: "limit"))),
                          ChatMessage(id: "label", role: .user, parts: [], special: .labeled(.auto)),
                          ChatMessage(id: "reset", role: .assistant, parts: [], special: .contextBoundary("reset"))]
        for boundary in boundaries {
            let items = TranscriptItem.build([wake("a"), work("1"), boundary, wake("b")])
            try #require(items.count == 3)
            #expect(items[0].activity?.stepCount == 1)
            #expect(items[1] == .message(2))
            #expect(items[2].activity?.events.first?.id == "b")
        }
    }

    @Test func disclosureDefaultsFollowRealTurnsAndRememberOverrides() throws {
        let user = ChatMessage(id: "u", role: .user, parts: [])
        let items = TranscriptItem.build([wake("a"), wake("b"), user, wake("c"), wake("d")])
        let old = try #require(items.first?.activity)
        let latest = try #require(items.last?.activity)
        var expansion = ActivityExpansion()
        #expect(!expansion.isExpanded(old))
        #expect(expansion.isExpanded(latest))
        expansion.groups[latest.id] = false
        #expect(!expansion.isExpanded(latest))
        let single = try #require(TranscriptItem.build([wake("a"), user]).first?.activity)
        #expect(expansion.isExpanded(single))
    }

    @Test func pagingPreservesAGroupChoiceAndArtifactSendsStartANewTurn() throws {
        let artifact = ChatMessage(id: "send", role: .user, parts: [], special: .labeled(.fromArtifact(title: "Review")))
        let recent = [wake("a"), wake("b"), artifact]
        let before = try #require(TranscriptItem.build(recent).first?.activity)
        let after = try #require(TranscriptItem.build([wake("older")] + recent).first?.activity)
        var state = ActivityExpansion()
        #expect(!state.isExpanded(before))
        state.groups[before.id] = true
        #expect(state.isExpanded(after))
        state.groups[after.id] = false
        #expect(!state.isExpanded(after))
    }

    @Test func failedPeerPayloadKeepsItsOwnRowAndReadableSender() throws {
        let peer = PeerMessage(fromWorkspaceId: "w2", fromTitle: "Reviewer", message: "Findings")
        let message = ChatMessage(id: "peer", role: .assistant, parts: [], failure: StreamFailure(message: "offline", type: "network"),
                                  special: .peerMessage(peer))
        let items = TranscriptItem.build([wake("before"), message, wake("after")])
        try #require(items.count == 3)
        #expect(items[1] == .message(1))
        let event = try #require(ActivityEvent(message))
        #expect(event.title.contains(peer.sender))
        #expect(event.trigger.failure == message.failure)
    }

    @Test func streamingWorkLeavesWhenTextArrives() throws {
        var reply = ChatMessage(id: "r", role: .assistant, parts: [], isStreaming: true)
        let trigger = wake("a")
        let thinking = try group([trigger, reply])
        #expect(thinking.isThinking)
        let tool = ToolCall(id: "tool", name: "bash", input: [:], state: .running)
        reply.parts = [.reasoning(id: "r", "plan"), .text(id: "blank", " \n"), .tool(tool)]
        let live = try group([trigger, reply])
        #expect(live.id == thinking.id)
        #expect(live.running == tool)
        #expect(live.stepCount == 1)
        #expect(live.events.first?.finishedTools.isEmpty == true)
        reply.parts.append(.text(id: "text", "answer"))
        let items = TranscriptItem.build([trigger, reply])
        #expect(items.first?.activity?.events.first?.work == [])
        #expect(items.last == .message(1))
    }

    @Test func outcomesPreserveEarlierRunsAndAgentIdentity() throws {
        let report = SubagentReport(taskId: "r", agentType: "explore", status: .completed, title: "review", reportMarkdown: "body")
        let peer = PeerMessage(fromWorkspaceId: "peer", message: "done")
        let stale = BashMonitorRecord(kind: .match, displayName: "test", staleTerminal: .init(status: "exited", exitCode: 3))
        let ok = BashMonitorRecord(kind: .match, displayName: "build", terminal: .init(status: "exited", exitCode: 0))
        func process(_ id: String, _ records: [BashMonitorRecord]) -> ChatMessage {
            let row = MachineRow(kind: .bashMonitor, summary: BashMonitorRecord.summary(records), content: "wake", records: records)
            return ChatMessage(id: id, role: .user, parts: [], special: .machine(row))
        }
        let g = try group([ChatMessage(id: "r", role: .user, parts: [], special: .subagentReport(report)),
                           ChatMessage(id: "p", role: .assistant, parts: [], special: .peerMessage(peer)),
                           process("batch", [ok, stale]), process("ok", [ok]), process("bad", [stale])])
        #expect(g.events.map(\.tone) == [.sky, .violet, .failure, .neutral, .failure])
        #expect(g.events.map(\.result) == [.plain(report.statusLabel), nil, nil, .plain("Exit 0"), .pill("Exit 3")])
        #expect(g.events.last?.detail.contains("earlier run") == true)
    }

    @Test func detailSpansAllCompletedWork() throws {
        let start = Date(timeIntervalSince1970: 1000)
        func timed(_ id: String, _ offset: TimeInterval) -> ChatMessage {
            let tool = ToolCall(id: id, name: "bash", input: [:], state: .done, startedAt: start.addingTimeInterval(offset),
                                endedAt: start.addingTimeInterval(offset + 2))
            return ChatMessage(id: id, role: .assistant, parts: [.tool(tool)])
        }
        let g = try group([wake("w"), timed("1", 0), timed("2", 70)])
        #expect(g.events.first?.detail == "Ran 2 steps · 1m 12s")
    }
}
