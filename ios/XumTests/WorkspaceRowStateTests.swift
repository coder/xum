import Foundation
import Observation
import Testing
@testable import Xum

@MainActor
struct WorkspaceRowStateTests {
    private func store(_ ws: [JSONValue]) -> WorkspaceListStore {
        let s = WorkspaceListStore(client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                                   defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!)
        ws.compactMap(Workspace.init(json:)).forEach(s.upsert)
        return s
    }

    @Test func aParentWithAWorkingSubAgentCountsAsRunning() async throws {
        let s = store([workspaceJSON("p"), workspaceJSON("c", parent: "p")])
        await s.applyActivity(["type": "activity", "workspaceId": "c", "activity": ["recency": 1, "streaming": true]])
        s.syncRows()
        let parent = try #require(s.workspace("p"))
        // The row shows a spinner; the tab count and the filter must agree with it.
        #expect(s.rowState("p").delegated.activeCount == 1)
        #expect(s.summary.active == 1)
        #expect(WorkspaceFilter.active.matches(parent, activeSection: s.activeSection, attention: s.attention))
    }

    private nonisolated final class Flag: @unchecked Sendable { nonisolated(unsafe) var fired = false }

    /// Fires when any of the row's shown values is written.
    private func watch(_ state: WorkspaceRowState) -> () -> Bool {
        let flag = Flag()
        withObservationTracking {
            _ = (state.activity, state.attention, state.diff, state.unread, state.delegated)
        } onChange: { flag.fired = true }
        return { flag.fired }
    }

    @Test func aChangeUpdatesOnlyTheRowItIsAbout() throws {
        let s = store([workspaceJSON("a"), workspaceJSON("b")])
        let a = s.rowState("a"), b = s.rowState("b")
        let aChanged = watch(a), bChanged = watch(b)
        guard case .object(var child) = workspaceJSON("c", parent: "a") else { throw CancellationError() }
        child["taskStatus"] = "running"
        s.upsert(try #require(Workspace(json: .object(child))))
        #expect(a.delegated.activeCount == 1)
        #expect(s.listChildren["a"]?.map(\.id) == ["c"])
        #expect(aChanged())
        #expect(!bChanged())
    }

    @Test func listSectionsChangeOnlyWithWhatTheyShow() throws {
        let s = store([workspaceJSON("a", title: "Old"), workspaceJSON("b")])
        let written = Flag()
        withObservationTracking { _ = s.listSections } onChange: { written.fired = true }
        s.syncRows()
        #expect(!written.fired)
        s.upsert(try #require(Workspace(json: workspaceJSON("a", title: "New"))))
        #expect(written.fired)
        #expect(s.listSections.flatMap(\.allItems).first { $0.id == "a" }?.displayName == "New")
    }
}
