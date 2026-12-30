import Foundation
import Testing
@testable import Xum

/// Long turns that arrive as their newest steps, with the rest behind `history.earlierParts`.
@MainActor
struct ChatRecentStepsTests {
    private func call(_ id: String, _ name: String = "bash", done: Bool = true) -> JSONValue {
        var call: JSONValue = ["type": "dynamic-tool", "toolCallId": .string(id), "toolName": .string(name), "input": ["script": .string(id)],
                               "state": .string(done ? "output-available" : "input-available")]
        if done { call = call.setting("output", ["success": true]) }
        return call
    }

    private func text(_ s: String) -> JSONValue { ["type": "text", "text": .string(s)] }

    private func earlier(_ through: String, count: Int, steps: Int, calls: [JSONValue] = []) -> JSONValue {
        ["throughToolCallId": .string(through), "count": .number(Double(count)), "steps": .number(Double(steps)), "hasText": true, "parts": .array(calls)]
    }

    private func row(_ parts: [JSONValue], earlier: JSONValue? = nil) -> JSONValue {
        let row: JSONValue = ["type": "message", "id": "a1", "role": "assistant", "parts": .array(parts), "metadata": ["historySequence": 1]]
        return earlier.map { row.setting("earlier", $0) } ?? row
    }

    private let caughtUp: JSONValue = ["type": "caught-up", "replay": "full", "historyReplayStatus": "complete", "hasOlderHistory": false]

    private func store(_ call: @escaping RPCCall = { _, _ in .null }) -> ChatStore {
        ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"), call: call)
    }

    private func open(_ s: ChatStore, _ events: JSONValue...) {
        s.beginReplay()
        for ev in events + [caughtUp] { s.apply(ev) }
    }

    private func ids(_ s: ChatStore) -> [String] { s.rows.last?.tools.map(\.id) ?? [] }

    @Test func earlierStepsLoadPageByPageInFrontOfTheLoadedOnes() async {
        var pages: [JSONValue] = [
            ["parts": [text("second"), call("t2"), call("t3")], "earlier": earlier("t1", count: 2, steps: 1)],
            ["parts": [text("first"), call("t1")]],
        ]
        var asked: [String?] = []
        let s = store { p, body in
            guard p == "workspace/history/earlierParts" else { return .null }
            asked.append(body?["throughToolCallId"]?.string)
            return pages.removeFirst()
        }
        open(s, row([text("third"), call("t4"), text("done")], earlier: earlier("t3", count: 5, steps: 3)))
        #expect(ids(s) == ["t4"])

        await s.loadEarlier("a1")
        #expect(ids(s) == ["t2", "t3", "t4"])
        #expect(s.rows.last?.earlier?.steps == 1)

        // What reads the whole turn (Copy, Start Here) loads the rest first.
        #expect(await s.whole(s.rows[0])?.text == "firstsecondthirddone")
        #expect(asked == ["t3", "t1"])
        #expect(s.rows.last?.earlier == nil)
        let parts = s.rows[0].parts.map(\.id)
        #expect(Set(parts).count == parts.count)
    }

    @Test func aReconnectKeepsTheStepsAlreadyLoaded() {
        let s = store()
        open(s, row([call("t1"), call("t2"), call("t3")]))
        // Meanwhile the turn went on, and the replay is cut inside what this client holds.
        open(s, row([call("t3"), call("t4"), text("done")], earlier: earlier("t2", count: 2, steps: 2)))
        #expect(ids(s) == ["t1", "t2", "t3", "t4"])
        #expect(s.rows.last?.earlier == nil)

        // Cut later than all it holds: the gap is behind the earlier steps, not hidden.
        open(s, row([call("t9")], earlier: earlier("t8", count: 8, steps: 8)))
        #expect(ids(s) == ["t9"])
        #expect(s.rows.last?.earlier?.steps == 8)
    }

    @Test func aReconnectTakesTheResultOfACallItLastSawRunning() {
        let s = store()
        open(s, row([call("t1"), call("t2", done: false)]))
        open(s, row([call("t3")], earlier: earlier("t2", count: 2, steps: 2)))
        #expect(ids(s) == ["t3"])
        #expect(s.rows.last?.earlier?.steps == 2)
    }

    /// The transcript's views are keyed by part id.
    @Test func reconnectingToARunningTurnNamesNoTwoPartsAlike() {
        func delta(_ s: String) -> JSONValue { ["type": "stream-delta", "messageId": "a1", "delta": .string(s), "timestamp": 1] }
        func step(_ id: String) -> [JSONValue] {
            [["type": "tool-call-start", "messageId": "a1", "toolCallId": .string(id), "toolName": "bash", "args": [:]],
             ["type": "tool-call-end", "messageId": "a1", "toolCallId": .string(id), "toolName": "bash", "result": ["success": true]]]
        }
        let start: JSONValue = ["type": "stream-start", "messageId": "a1", "historySequence": 1]
        let s = store()
        s.beginReplay()
        for ev in [start, delta("one")] + step("t1") + [delta("two"), caughtUp] { s.apply(ev) }
        s.beginReplay()
        for ev in [start.setting("earlier", earlier("t1", count: 2, steps: 1)), delta("two")] + step("t2") + [caughtUp, delta("three")] { s.apply(ev) }
        #expect(s.rows.last?.text == "onetwothree")
        let ids = s.rows.last?.parts.map(\.id) ?? []
        #expect(ids.count == 5)
        #expect(Set(ids).count == ids.count)
    }

    @Test func theEndOfAWatchedTurnKeepsWhatWasWatched() {
        let s = store()
        open(s, ["type": "stream-start", "messageId": "a1", "historySequence": 1])
        for id in ["t1", "t2", "t3"] {
            s.apply(["type": "tool-call-start", "messageId": "a1", "toolCallId": .string(id), "toolName": "bash", "args": [:]])
            s.apply(["type": "tool-call-end", "messageId": "a1", "toolCallId": .string(id), "toolName": "bash", "result": ["success": true]])
        }
        s.apply(["type": "stream-end", "messageId": "a1", "parts": [call("t3"), text("done")], "metadata": [:],
                 "earlier": earlier("t2", count: 2, steps: 2)])
        #expect(ids(s) == ["t1", "t2", "t3"])
        #expect(s.rows.last?.earlier == nil)
        #expect(!s.isStreaming)
    }

    @Test func aQuestionAndTheTodoListAmongTheEarlierStepsStillShow() {
        let ask = call("ask", "ask_user_question", done: false).setting("input", ["questions": [["question": "Which?", "header": "Pick", "options": [["label": "A", "description": ""], ["label": "B", "description": ""]]]]])
        let todo = call("todo", "todo_write").setting("input", ["todos": [["content": "Ship", "status": "in_progress"]]])
        let s = store()
        open(s, row([call("t9")], earlier: earlier("t8", count: 8, steps: 8, calls: [todo, ask])))
        #expect(s.pendingQuestion?.toolCallId == "ask")
        #expect(s.todos.map(\.content) == ["Ship"])
    }

    /// Null: the server no longer has the call. Taken for the last page, Start Here would save a
    /// summary that lacks the missing text.
    @Test(arguments: [nil, .null] as [JSONValue?]) func aFailedPageKeepsTheButtonAndSaysWhy(reply: JSONValue?) async {
        let s = store { _, _ in
            guard let reply else { throw APIError.transport("The network connection was lost.") }
            return reply
        }
        open(s, row([call("t9")], earlier: earlier("t8", count: 8, steps: 8)))
        #expect(await s.loadEarlier("a1") == false)
        #expect(s.rows.last?.earlier?.steps == 8)
        #expect(s.lastError != nil)
        #expect(await s.whole(s.rows[0]) == nil)
        #expect(s.loadingEarlier.isEmpty)
    }
}
