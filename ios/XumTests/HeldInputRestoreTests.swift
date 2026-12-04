import Foundation
import Testing
@testable import Xum

@MainActor
struct HeldInputRestoreTests {
    private func loadedStore(_ server: FakeServer) -> ChatStore {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.draft.applyEvent(["type": "snapshot", "drafts": []])
        s.apply(["type": "held-inputs-changed", "workspaceId": "ws", "heldInputs": [["id": "h1", "displayText": "follow-up"]]])
        return s
    }

    /// The composer took the input: the dock no longer offers Send Again for it, and the server
    /// drops its copy only after the draft holds the text.
    @Test func aTakenInputLeavesTheDockAndIsDroppedOnlyOnceSaved() async {
        let server = FakeServer()
        let s = loadedStore(server)
        s.draft.restore("follow-up")
        server.held = ["drafts/update"]
        let ack = s.acceptRestored(["h1"])
        #expect(s.visibleHeldInputs.isEmpty)
        for _ in 0..<20 { await Task.yield() }
        #expect(!server.procedures().contains("workspace/discardHeldInput"))
        server.release("drafts/update")
        await ack.value
        #expect(server.procedures().filter { $0 == "drafts/update" || $0 == "workspace/discardHeldInput" } == ["drafts/update", "workspace/discardHeldInput"])
        #expect(server.text == "follow-up")
        #expect(s.heldInputs.isEmpty)
    }

    /// When the draft cannot be saved the held copy stays and the dock shows it again.
    @Test func anUnsavedDraftKeepsTheHeldCopy() async {
        let server = FakeServer()
        let s = loadedStore(server)
        s.draft.restore("follow-up")
        server.failures["drafts/update"] = APIError.transport("offline")
        await s.acceptRestored(["h1"]).value
        #expect(!server.procedures().contains("workspace/discardHeldInput"))
        #expect(s.visibleHeldInputs.map(\.id) == ["h1"])
    }

    /// A failed drop puts the input back on the dock.
    @Test func aFailedDropShowsTheInputAgain() async {
        let server = FakeServer()
        let s = loadedStore(server)
        s.draft.restore("follow-up")
        server.failures["workspace/discardHeldInput"] = APIError.transport("offline")
        await s.acceptRestored(["h1"]).value
        #expect(s.visibleHeldInputs.map(\.id) == ["h1"])
        #expect(s.lastError != nil)
    }
}
