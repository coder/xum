import Foundation
import Testing
@testable import Xum

/// The status line's elapsed time counts from `turnStartedAt`: it must never move later while
/// the same turn runs, or the label counts backwards (#8339).
@MainActor
struct TurnClockTests {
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

    private func ms(_ d: Date) -> JSONValue { .number(d.timeIntervalSince1970 * 1000) }

    private func userRow(_ sendId: String? = nil) -> JSONValue {
        var meta: [String: JSONValue] = ["historySequence": 1]
        if let sendId { meta["sendIds"] = [.string(sendId)] }
        return ["type": "message", "id": "u1", "role": "user", "parts": [["type": "text", "text": "hi"]], "metadata": .object(meta)]
    }

    private let preparing: JSONValue = ["type": "stream-lifecycle", "phase": "preparing", "hadAnyOutput": false]
    private let streaming: JSONValue = ["type": "stream-lifecycle", "phase": "streaming", "hadAnyOutput": false]

    private func start(at d: Date) -> JSONValue {
        ["type": "stream-start", "messageId": "a1", "model": "m", "historySequence": 2, "startTime": ms(d)]
    }

    /// Every start the clock had after each event, from the first one on.
    private func starts(_ s: ChatStore, _ events: [JSONValue]) -> [Date?] {
        var seen: [Date?] = [s.turnStartedAt]
        for ev in events {
            s.apply(ev)
            seen.append(s.turnStartedAt)
        }
        return seen
    }

    @Test func aSentTurnKeepsTheTapAsItsStartWhenTheServerReportsALaterOne() async throws {
        let server = FakeServer()
        let s = store(server)
        s.draft.setText("hi")
        let sending = Task { try await s.send("hi", model: "m", agentId: "exec", thinking: nil) }
        await settle()
        let tapped = try #require(s.turnStartedAt)
        let sendId = try #require(server.bodies("drafts/beginSend").first?["pendingSend"]?["sendId"]?.string)
        // The confirmation was held back: the server started the turn a second after the tap.
        let seen = starts(s, [userRow(sendId), preparing, streaming, start(at: tapped.addingTimeInterval(1))])
        #expect(seen.allSatisfy { $0 == tapped })
        server.finishSend()
        try await sending.value
    }

    @Test func aReconnectDuringATurnKeepsItsStart() {
        let s = store()
        let began = Date().addingTimeInterval(-30)
        _ = starts(s, [preparing, streaming, start(at: began)])
        let shown = s.turnStartedAt
        #expect(shown != nil)
        s.beginReplay()
        let seen = starts(s, [
            streaming,
            ["type": "message-batch", "messages": [userRow()]],
            start(at: began),
            ["type": "caught-up"],
        ])
        #expect(seen.allSatisfy { $0 == shown })
        #expect(s.isStreaming)
    }

    @Test func aReconnectBeforeTheStreamStartsKeepsTheTurnsStart() {
        let s = store()
        _ = starts(s, [userRow(), preparing])
        let shown = s.turnStartedAt
        #expect(shown != nil)
        s.beginReplay()
        let seen = starts(s, [preparing, ["type": "message-batch", "messages": [userRow()]], ["type": "caught-up"]])
        #expect(seen.allSatisfy { $0 == shown })
    }

    @Test func aReplayThatFindsTheTurnOverStopsTheClock() {
        let s = store()
        _ = starts(s, [preparing, streaming, start(at: Date())])
        s.beginReplay()
        _ = starts(s, [
            ["type": "stream-lifecycle", "phase": "idle", "hadAnyOutput": true],
            ["type": "message-batch", "messages": [userRow()]],
            ["type": "caught-up"],
        ])
        #expect(!s.isStreaming)
        #expect(s.turnStartedAt == nil)
    }
}
