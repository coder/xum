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

    /// A slider drag fires one nudge per step; the server must see them in pick order even when
    /// an earlier call is slow, so each nudge awaits the previous one before calling.
    @Test func chatThinkingNudgesReachTheServerInPickOrder() async {
        let server = FakeServer()
        server.held = ["workspace/setActiveTurnThinkingLevel"]
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.requestActiveTurnThinkingLevel(.high)
        for _ in 0..<20 { await Task.yield() }
        s.requestActiveTurnThinkingLevel(.low)
        for _ in 0..<20 { await Task.yield() }
        #expect(server.bodies("workspace/setActiveTurnThinkingLevel").compactMap { $0["thinkingLevel"]?.string } == ["high"],
                "the slow first nudge holds the second back")
        server.release("workspace/setActiveTurnThinkingLevel")
        for _ in 0..<20 { await Task.yield() }
        #expect(server.bodies("workspace/setActiveTurnThinkingLevel").compactMap { $0["thinkingLevel"]?.string } == ["high", "low"])
    }
}