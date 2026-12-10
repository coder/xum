import Foundation
import Testing
@testable import Xum

/// Mirrors transcriptRenderProjection.test.ts for what the iOS transcript bundles.
struct TranscriptBundlesTests {
    private let t0 = Date(timeIntervalSince1970: 1_000)

    private func tool(_ name: String, _ state: ToolState = .done, output: JSONValue? = nil, id: String = UUID().uuidString,
                      at offset: TimeInterval = 0) -> ToolCall {
        ToolCall(id: id, name: name, input: [:], output: output, state: state, startedAt: t0.addingTimeInterval(offset))
    }

    private func work(_ id: String) -> WorkBundle.Element { .init(id: id, isText: false) }
    private func text(_ id: String) -> WorkBundle.Element { .init(id: id, isText: true) }

    private func message(streaming: Bool = false, partial: Bool = false, tools: [ToolCall] = [],
                         textStarts: [String: Date] = [:]) -> ChatMessage {
        var m = ChatMessage(id: "a1", role: .assistant, parts: tools.map(ChatPart.tool), timestamp: t0)
        m.isStreaming = streaming
        m.isPartial = partial
        m.textStartedAt = textStarts
        return m
    }

    /// GLM pads its reasoning with newlines and sends a lone one after each tool call: the
    /// Thinking block must show the thoughts without that padding as blank space around them.
    @Test func thinkingDropsTheModelsBlankPadding() {
        #expect(ThinkingBlock.tidy("\n") == "")
        #expect(ThinkingBlock.tidy(" \n\nDeployed 155fc920fc5, healthz 200.\n\n\n") == "Deployed 155fc920fc5, healthz 200.")
        #expect(ThinkingBlock.tidy("Plan.\n\n \n\n\nAct.\nCheck.") == "Plan.\n\nAct.\nCheck.")
    }

    @Test func unknownDensityIsNormal() {
        #expect(TranscriptDensity(preference: nil) == .normal)
        #expect(TranscriptDensity(preference: "dense") == .normal)
        #expect(TranscriptDensity(preference: "hyper") == .hyper)
    }

    @Test func onlyRunsOfTwoOrMorePollsFold() {
        let a = tool("bash"), p1 = tool("task_await"), p2 = tool("task_await"), b = tool("bash"), p3 = tool("task_await")
        #expect(StepSegment.of([a, p1, p2, b, p3]) == [.tool(a), .polls(TaskAwaitPolls(tools: [p1, p2])), .tool(b), .tool(p3)])
    }

    @Test func pollTitlesFollowTheirState() {
        let settled = TaskAwaitPolls(tools: [tool("task_await"), tool("task_await")])
        #expect(settled.title == "Checked task status 2 times")
        #expect(settled.details == nil)
        #expect(!settled.alwaysExpanded)
        let active = TaskAwaitPolls(tools: [tool("task_await"), tool("task_await"), tool("task_await", .running)])
        #expect(active.title == "Waiting for tasks · 3 checks")
    }

    @Test func aFailedOrInterruptedPollNeedsAttentionAndStaysOpen() {
        let failedEntry: JSONValue = ["type": "json", "value": ["results": [["status": "not_found"]]]]
        let failed = TaskAwaitPolls(tools: [tool("task_await"), tool("task_await", output: failedEntry)])
        #expect(failed.tone == .danger)
        #expect(failed.title == "Task wait needs attention")
        #expect(failed.details == "2 checks")
        #expect(failed.alwaysExpanded)

        let interruptedEntry: JSONValue = ["results": [["status": "error", "error": " Interrupted "]]]
        let interrupted = TaskAwaitPolls(tools: [tool("task_await", output: interruptedEntry), tool("task_await")])
        #expect(interrupted.tone == .interrupted)
        #expect(interrupted.title == "Task wait interrupted")
        #expect(TaskAwaitPolls(tools: [tool("task_await", .interrupted), tool("task_await")]).tone == .interrupted)
    }

    @Test func aSettledBundleFoldsTheWorkBeforeTheFinalReply() throws {
        let elements = [work("r"), work("grp-1"), text("t1"), work("grp-2"), text("t2"), work("grp-3")]
        let m = message(tools: [tool("bash", at: 5)], textStarts: ["t1": t0.addingTimeInterval(30), "t2": t0.addingTimeInterval(72)])
        let bundle = try #require(WorkBundle.of(elements, message: m))
        #expect(bundle.state == .settled(finalIndex: 4))
        #expect(bundle.shown(elements.count, expanded: false) == 4..<6)
        #expect(bundle.shown(elements.count, expanded: true) == 0..<6)
        #expect(bundle.label(now: .now) == "Worked for 1m 12s")
        #expect(!bundle.defaultExpanded(elements, tailPlanToolId: nil))
    }

    @Test func aBundleWithoutAReplyTimeSaysWorked() throws {
        let bundle = try #require(WorkBundle.of([work("r"), text("t")], message: message()))
        #expect(bundle.label(now: .now) == "Worked")
    }

    @Test func noBundleWithoutWorkBeforeTheReplyOrForAnInterruptedTurn() {
        #expect(WorkBundle.of([text("t")], message: message()) == nil)
        #expect(WorkBundle.of([text("t"), work("grp")], message: message()) == nil)
        #expect(WorkBundle.of([work("grp"), text("t")], message: message(partial: true)) == nil)
    }

    @Test func aStreamingMessageStaysOneOpenActiveBundle() throws {
        let elements = [work("grp"), text("t")]
        let streaming = try #require(WorkBundle.of(elements, message: message(streaming: true, textStarts: ["t": t0.addingTimeInterval(3)])))
        #expect(streaming.isActive)
        #expect(streaming.defaultExpanded(elements, tailPlanToolId: nil))
        #expect(streaming.shown(elements.count, expanded: false).isEmpty)
        #expect(streaming.label(now: t0.addingTimeInterval(12)) == "Working for 12s...")

        let running = try #require(WorkBundle.of([work("grp"), text("t")], message: message(tools: [tool("bash", .running)])))
        #expect(running.isActive)
    }

    @Test func aFoldedTailPlanOpensItsBundle() throws {
        let elements = [work("plan-1"), text("t"), work("plan-2")]
        let bundle = try #require(WorkBundle.of(elements, message: message()))
        #expect(bundle.defaultExpanded(elements, tailPlanToolId: "plan-1"))
        #expect(!bundle.defaultExpanded(elements, tailPlanToolId: "plan-2"))
    }

    @Test func preciseDurationsMatchTheWeb() {
        #expect(WorkBundle.precise(0.4) == "400ms")
        #expect(WorkBundle.precise(3.2) == "3.2s")
        #expect(WorkBundle.precise(42) == "42s")
        #expect(WorkBundle.precise(72) == "1m 12s")
    }

    @Test func persistedTextPartsKeepTheirStartTime() {
        let parsed = ChatStore.parseTimedParts([
            ["type": "reasoning", "text": "hm", "timestamp": 1_000_000],
            ["type": "text", "text": "Hel", "timestamp": 1_005_000],
            ["type": "text", "text": "lo", "timestamp": 1_006_000],
        ], messageId: "m")
        #expect(parsed.textStartedAt == ["m-t1": Date(timeIntervalSince1970: 1_005)])
    }
}
