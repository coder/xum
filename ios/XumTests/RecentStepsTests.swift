import Foundation
import Testing
@testable import Xum

/// Chats fetched ahead, and opening on them before the server has answered.
@MainActor
@Suite(.timeLimit(.minutes(1)))
struct RecentStepsTests {
    private let root = URL.temporaryDirectory.appending(path: "recent-\(UUID().uuidString)")

    private func row(_ id: String, _ role: String, _ text: String, seq: Int, _ more: [JSONValue] = []) -> JSONValue {
        ["type": "message", "id": .string(id), "role": .string(role), "metadata": ["historySequence": .number(Double(seq))],
         "parts": .array([["type": "text", "text": .string(text)]] + more)]
    }

    private let caughtUp: JSONValue = ["type": "caught-up", "replay": "full", "historyReplayStatus": "complete"]
    private let question: JSONValue = ["type": "dynamic-tool", "toolName": "ask_user_question", "toolCallId": "q", "state": "input-available",
                                       "input": ["questions": [["question": "Merge?", "options": []]]]]

    private func answer(_ id: String, _ events: [JSONValue], recent: Bool = true) -> JSONValue {
        let reply: JSONValue = ["type": "replay", "workspaceId": .string(id), "events": .array(events + [caughtUp])]
        return recent ? reply.setting("recentSteps", true) : reply
    }

    private func eventually(_ done: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !done(), Date() < end { try? await Task.sleep(for: .milliseconds(5)) }
        #expect(done())
    }

    private func ahead(_ streams: RecordedStreams, busy: @escaping () -> Bool = { false }) -> RecentSteps {
        RecentSteps(client: streams.client, serverID: "s1", root: root, isBusy: busy)
    }

    private func asked(_ streams: RecordedStreams) -> [String?] {
        streams.bodies("workspace/readWaits").map { $0["workspaceIds"]?[0]?.string }
    }

    @Test func fetchesInOrderAndOnlyWhatChanged() async {
        let streams = RecordedStreams()
        let steps = ahead(streams)
        steps.fetchAhead([("w1", 1000), ("w2", 2000)])
        await eventually { streams.opened == 1 }
        streams.send(answer("w1", [row("a", "assistant", "one", seq: 0)]))
        await eventually { streams.opened == 2 }
        streams.send(answer("w2", [row("b", "assistant", "two", seq: 0)]))
        await eventually { steps.saved("w2") != nil }
        #expect(asked(streams) == ["w1", "w2"])

        // A later launch reads the same files; only the chat with new activity is asked for.
        let next = ahead(streams)
        next.fetchAhead([("w1", 1000), ("w2", 2500)])
        await eventually { streams.opened == 3 }
        #expect(asked(streams).last == "w2")
        streams.send(answer("w2", [row("b", "assistant", "newer", seq: 0)]))
        await eventually { next.saved("w2")?.events.first?["parts"]?[0]?["text"]?.string == "newer" }
        #expect(abs(next.saved("w2")?.savedAt.timeIntervalSinceNow ?? 99) < 10)

        // A running turn that stops to ask has no new activity.
        next.outdate("w1")
        next.fetchAhead([("w1", 1000)])
        await eventually { streams.opened == 4 }
        #expect(asked(streams).last == "w1")

        RecentSteps.removeAll(serverID: "s1", root: root)
        #expect(next.saved("w2") == nil)
    }

    /// The turn runs on while it waits for an answer, so no activity says the chat has changed.
    @Test func aRunningTurnThatStopsToAskIsOfferedAgain() async throws {
        let streams = RecordedStreams()
        let list = WorkspaceListStore(client: streams.client, defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!)
        list.upsert(try #require(Workspace(json: ["id": "w1", "name": "w1", "projectPath": "/p", "projectName": "p"])))
        let (events, chat) = AsyncThrowingStream<JSONValue, Error>.makeStream()
        list.openChat = { _ in events }
        var told: [String] = []
        list.onAsked = { told.append("asked " + $0) }
        list.onLikely = { told.append("likely " + $0.map(\.id).joined(separator: ",")) }
        await list.applyActivity(["type": "activity", "workspaceId": "w1", "activity": ["recency": 1, "streaming": true]])
        chat.yield(["type": "stream-start", "messageId": "a"])
        chat.yield(caughtUp)
        try await Task.sleep(for: .milliseconds(50))
        #expect(told.isEmpty)
        chat.yield(["type": "tool-call-start", "messageId": "a", "toolCallId": "q", "toolName": "ask_user_question",
                    "args": ["questions": [["question": "Merge?"]]]])
        await eventually { told.count == 2 }
        #expect(told == ["asked w1", "likely w1"])
        list.stop()
    }

    @Test func anOpenChatThatIsLoadingGoesFirst() async {
        let streams = RecordedStreams()
        var busy = true
        ahead(streams) { busy }.fetchAhead([("w1", 1000)])
        let steps = ahead(streams) { busy }
        steps.fetchAhead([("w1", 1000)])
        try? await Task.sleep(for: .milliseconds(100))
        #expect(streams.opened == 0)
        busy = false
        await eventually { streams.opened >= 1 }
    }

    /// It drops the flag and answers with replays cut down to what a chat waits for.
    @Test func anOlderServersAnswerIsNotKept() async {
        let streams = RecordedStreams()
        let steps = ahead(streams)
        steps.fetchAhead([("w1", 1000), ("w2", 2000)])
        await eventually { streams.opened == 1 }
        streams.send(answer("w1", [row("a", "assistant", "cut", seq: 0)], recent: false))
        await eventually { streams.closed == 1 }
        steps.fetchAhead([("w1", 1000), ("w2", 2000)])
        try? await Task.sleep(for: .milliseconds(100))
        #expect(steps.saved("w1") == nil)
        #expect(streams.opened == 1)
    }

    // MARK: - Opening

    private func chat(_ streams: RecordedStreams, _ clock: ManualClock = ManualClock()) -> ChatStore {
        ChatStore(workspaceId: "ws", client: streams.client, call: { _, _ in .null }, clock: clock.clock)
    }

    @Test func aChatOpensOnItsSavedStepsAndQuestionThenOnTheServers() async {
        let streams = RecordedStreams()
        let clock = ManualClock()
        let s = chat(streams, clock)
        #expect(!s.hasLoaded)
        s.open(on: .init(events: [row("u", "user", "go", seq: 0), row("a", "assistant", "saved", seq: 1, [question]), caughtUp], savedAt: Date()))
        #expect(s.hasLoaded)
        #expect(s.messages.map(\.text) == ["go", "saved"])
        #expect(s.pendingQuestion?.toolCallId == "q")
        // Not the server's word yet: nothing acts on these rows.
        #expect(!s.caughtUp)

        s.start()
        await eventually { streams.opened == 1 }
        #expect(!s.isCatchingUp)
        clock.advance(1)
        await eventually { s.isCatchingUp }
        streams.send(row("u", "user", "go", seq: 0))
        try? await Task.sleep(for: .milliseconds(50))
        #expect(s.messages.map(\.text) == ["go", "saved"])
        streams.send(row("a", "assistant", "live", seq: 1), caughtUp)
        await eventually { s.caughtUp }
        #expect(s.messages.map(\.text) == ["go", "live"])
        #expect(!s.isCatchingUp)
        s.stop()
    }

    @Test func aVisitedChatTakesOnlyNewerStepsAndStillAsksForTheRest() async {
        let streams = RecordedStreams()
        let s = chat(streams)
        s.start()
        await eventually { streams.opened == 1 }
        let cursor: JSONValue = ["messageId": "a", "historySequence": 1, "oldestHistorySequence": 0, "priorHistoryFingerprint": "f"]
        streams.send(row("u", "user", "go", seq: 0), row("a", "assistant", "seen", seq: 1), caughtUp.setting("cursor", ["history": cursor]))
        await eventually { s.caughtUp }
        s.stop()

        s.open(on: .init(events: [row("a", "assistant", "older", seq: 1), caughtUp], savedAt: Date().addingTimeInterval(-60)))
        #expect(s.messages.map(\.text) == ["go", "seen"])

        s.open(on: .init(events: [row("u", "user", "go", seq: 0), row("a", "assistant", "seen", seq: 1), row("b", "assistant", "since", seq: 2), caughtUp],
                         savedAt: Date().addingTimeInterval(1)))
        #expect(s.messages.map(\.text) == ["go", "seen", "since"])

        s.start()
        await eventually { streams.opened == 2 }
        #expect(streams.requests.last?.body["mode"]?["type"]?.string == "since")
        streams.send(row("a", "assistant", "seen", seq: 1), row("b", "assistant", "since", seq: 2),
                     ["type": "caught-up", "replay": "since", "historyReplayStatus": "complete"])
        await eventually { s.caughtUp }
        #expect(s.messages.map(\.text) == ["go", "seen", "since"])
        s.stop()
    }
}
