import Foundation
import Testing
@testable import Xum

/// The server reports a turn's `streaming` phase just before its `stream-start` (#8346): the turn
/// must read as running across that gap, or the chat shows an idle frame between the two.
@MainActor
struct StreamStartGapTests {
    private func store(_ server: FakeServer = FakeServer()) -> ChatStore {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.draft.retryDelay = { _ in .milliseconds(1) }
        s.apply(["type": "caught-up"])
        return s
    }

    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    private let streaming: JSONValue = ["type": "stream-lifecycle", "phase": "streaming", "hadAnyOutput": false]
    private let start: JSONValue = ["type": "stream-start", "messageId": "a1", "model": "m", "historySequence": 2]

    @Test func aSentTurnStaysRunningFromSendToItsStreamStart() async throws {
        let server = FakeServer()
        let s = store(server)
        s.draft.setText("hi")
        let sending = Task { try await s.send("hi", model: "m", agentId: "exec", thinking: nil) }
        await settle()
        let sendId = try #require(server.bodies("drafts/beginSend").first?["pendingSend"]?["sendId"]?.string)
        var running: [Bool] = [s.isStreaming]
        for ev: JSONValue in [
            ["type": "message", "id": "u1", "role": "user", "parts": [["type": "text", "text": "hi"]],
             "metadata": ["historySequence": 1, "sendIds": [.string(sendId)]]],
            ["type": "stream-lifecycle", "phase": "preparing", "hadAnyOutput": false],
            streaming,
            start,
        ] {
            s.apply(ev)
            running.append(s.isStreaming)
        }
        #expect(running == [true, true, true, true, true])
        server.finishSend()
        try await sending.value
    }

    @Test func anotherClientsTurnStaysRunningFromPreparingToItsStreamStart() {
        let s = store()
        s.apply(["type": "stream-lifecycle", "phase": "preparing", "hadAnyOutput": false])
        s.apply(streaming)
        #expect(s.isStreaming)
        s.apply(start)
        #expect(s.isStreaming)
    }

    @Test func aStreamAbortedBeforeItsFirstOutputEndsTheTurnAtOnce() {
        let s = store()
        s.apply(streaming)
        s.apply(start)
        s.apply(["type": "stream-abort", "messageId": "a1"])
        #expect(!s.isStreaming)
    }
}
