import Foundation
import Testing
@testable import Xum

struct PinnedOrderTests {
    private let projects = [Project(path: "/p/app", name: "app"), Project(path: "/p/web", name: "web")]

    private func ws(_ items: [JSONValue]) -> [Workspace] { items.compactMap(Workspace.init(json:)) }

    private func activity(_ recency: [String: Double]) -> [String: WorkspaceActivity] {
        recency.mapValues { WorkspaceActivity(json: ["recency": .number($0), "streaming": false]) }
    }

    @Test func pinnedRowsLeadInPinOrderAcrossProjectsAndLeaveTheirSections() {
        let all = ws([
            workspaceJSON("late", pinnedAt: "2026-03-01T00:00:00.000Z"),
            workspaceJSON("early", project: "/p/web", pinnedAt: "2026-01-01T00:00:00.000Z"),
            workspaceJSON("tie-b", pinnedAt: "2026-02-01T00:00:00.000Z"),
            workspaceJSON("tie-a", project: "/p/web", pinnedAt: "2026-02-01T00:00:00.000Z"),
            workspaceJSON("chat", kind: "scratch"),
            workspaceJSON("plain"),
        ])
        // Activity never reshuffles pinned rows: the most recent pin is the newest activity here.
        let sections = WorkspaceListStore.makeSections(projects: projects, workspaces: all, activity: activity(["late": 9e12]))
        #expect(sections.map(\.id) == ["pinned", "project:/p/app", "scratch"])
        #expect(sections[0].title == "Pinned")
        #expect(sections[0].items.map(\.id) == ["early", "tie-a", "tie-b", "late"])
        #expect(sections[1].items.map(\.id) == ["plain"])
    }

    @Test func subAgentsAndArchivedRowsAreNeverPinned() {
        var archived = workspaceJSON("gone", pinnedAt: "2026-01-01T00:00:00.000Z").object!
        archived["archivedAt"] = "2026-01-02T00:00:00.000Z"
        var restored = archived
        restored["id"] = "back"
        restored["unarchivedAt"] = "2026-01-03T00:00:00.000Z"
        let all = ws([workspaceJSON("sub", pinnedAt: "2026-01-01T00:00:00.000Z", parent: "root"), .object(archived), .object(restored)])
        #expect(all.map(\.isPinned) == [false, false, true])
        #expect(all.map(\.isPinnable) == [false, false, true])
    }

    @Test func unpinnedRowsSortByRecencyThenCreationThenName() {
        let all = ws([
            workspaceJSON("b", createdAt: "2026-01-01T00:00:00.000Z"),
            workspaceJSON("a", createdAt: "2026-01-01T00:00:00.000Z"),
            workspaceJSON("newer", createdAt: "2026-01-05T00:00:00.000Z"),
            workspaceJSON("active", createdAt: "2025-01-01T00:00:00.000Z"),
        ])
        let sections = WorkspaceListStore.makeSections(projects: projects, workspaces: all, activity: activity(["active": 1.9e12]))
        #expect(sections.first?.items.map(\.id) == ["active", "newer", "a", "b"])
    }
}
