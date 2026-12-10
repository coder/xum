import Foundation
import Testing
@testable import Xum

@MainActor
struct ChatStreamReplayTests {
    private func row(_ seq: Int) -> JSONValue {
        ["id": .string("r\(seq)"), "role": "user", "metadata": ["historySequence": .number(Double(seq))],
         "parts": [["type": "text", "text": .string("m\(seq)")]]]
    }

    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    @Test func aLoadOlderPageThatLandsInANewReplayLeavesNoGap() async {
        let gate = ReplyGate()
        var pages: [JSONValue] = [
            ["messages": [row(1)], "hasOlder": true],
            ["messages": [row(0)], "hasOlder": false],
        ]
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { p, _ in
                              guard p == "workspace/history/loadMore" else { return .null }
                              let page = pages.removeFirst()
                              await gate.pass()
                              return page
                          })
        s.apply(row(2))
        s.apply(row(3))
        s.apply(["type": "caught-up"])
        await s.loadOlder()
        #expect(s.rows.map(\.id) == ["r1", "r2", "r3"])

        gate.holding = true
        let older = Task { await s.loadOlder() }
        await settle()
        s.beginReplay()
        s.apply(row(2))
        gate.release()
        await older.value
        s.apply(row(3))
        s.apply(["type": "caught-up"])

        #expect(s.rows.map(\.id) == ["r2", "r3"])
        #expect(s.hasOlder)
    }

    private func wait(_ until: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !until(), Date() < end { try? await Task.sleep(nanoseconds: 20_000_000) }
    }

    /// Nothing listens on port 1, so each subscribe fails at once and the store waits 1 s, then 2 s.
    @Test func refreshingWhileReconnectingKeepsTheCountdown() async throws {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { _, _ in .null })
        s.start()
        await wait { s.reconnectAttempt == 1 }
        s.stop()
        s.start()
        await wait { s.reconnectAttempt == 2 }
        #expect(s.reconnectAttempt == 2)
        try await Task.sleep(nanoseconds: 1_300_000_000)
        #expect(s.nextAttemptAt != nil)
        s.stop()
    }

    /// The Duo unfolding mid-chat: the regular-width screen appears before the compact one disappears.
    /// The stream must keep running for the screen still shown, and stop once no screen shows the chat.
    @Test func theOldScreenLeavingAfterTheNewOneAppearsKeepsTheStream() async throws {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { _, _ in .null })
        s.viewerAppeared()
        s.viewerAppeared()
        s.viewerDisappeared()
        await wait { s.reconnectAttempt == 2 }
        #expect(s.reconnectAttempt == 2)

        s.viewerDisappeared()
        try await Task.sleep(nanoseconds: 2_500_000_000)
        #expect(s.reconnectAttempt == 2)
    }
}
