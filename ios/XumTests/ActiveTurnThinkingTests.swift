import Foundation
import Testing
@testable import Xum

@MainActor
struct ActiveTurnThinkingTests {
    /// requestActiveTurnThinkingLevel: a deliberate thinking pick nudges the active turn's next
    /// step (web requestActiveTurnThinkingLevel) — one best-effort call with the workspace id
    /// and the level.
    @Test func chatThinkingPickNudgesTheActiveTurn() async {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.requestActiveTurnThinkingLevel(.high)
        for _ in 0..<20 { await Task.yield() }
        #expect(server.procedures() == ["workspace/setActiveTurnThinkingLevel"])
        #expect(server.bodies("workspace/setActiveTurnThinkingLevel").first?["workspaceId"]?.string == "ws")
        #expect(server.bodies("workspace/setActiveTurnThinkingLevel").first?["thinkingLevel"]?.string == "high")
    }

    /// A failed nudge does not surface and does not discard the next-send pick (best effort,
    /// like the web's swallowed catch; an idle workspace's accepted:false is fine too).
    @Test func chatThinkingNudgeFailureStaysQuiet() async {
        let server = FakeServer()
        server.failures["workspace/setActiveTurnThinkingLevel"] = APIError.http(500, "no")
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.requestActiveTurnThinkingLevel(.low)
        for _ in 0..<20 { await Task.yield() }
        #expect(server.procedures() == ["workspace/setActiveTurnThinkingLevel"])
    }
}