import Foundation
import Testing
@testable import Xum

struct PinnedOrderTests {
    private let projects = [Project(path: "/p/app", name: "app"), Project(path: "/p/web", name: "web")]

    private func ws(_ items: [JSONValue]) -> [Workspace] { items.compactMap(Workspace.init(json:)) }

    private func activity(_ recency: [String: Double]) -> [String: WorkspaceActivity] {
        recency.mapValues { WorkspaceActivity(json: ["recency": .number($0), "streaming": false]) }
    }

    private func sections(_ all: [Workspace], _ act: [String: WorkspaceActivity] = [:]) -> [WorkspaceSection] {
        var prefs = ListPreferences()
        prefs.ageGrouping = false
        return WorkspaceListLayout.sections(projects: projects, workspaces: all, activity: act, preferences: prefs)
    }

    @Test func pinnedRowsLeadTheirOwnSectionInPinOrder() {
        let all = ws([
            workspaceJSON("late", pinnedAt: "2026-03-01T00:00:00.000Z"),
            workspaceJSON("early", project: "/p/web", pinnedAt: "2026-01-01T00:00:00.000Z"),
            workspaceJSON("tie-b", pinnedAt: "2026-02-01T00:00:00.000Z"),
            workspaceJSON("tie-a", pinnedAt: "2026-02-01T00:00:00.000Z"),
            workspaceJSON("chat", kind: "scratch"),
            workspaceJSON("plain"),
        ])
        // Activity never reshuffles pinned rows: the most recent pin is the newest activity here.
        let s = sections(all, activity(["late": 9e12, "plain": 9.5e12]))
        #expect(s.map(\.id) == ["scratch", "project:/p/app", "project:/p/web"])
        #expect(s[1].items.map(\.id) == ["tie-a", "tie-b", "late", "plain"])
        #expect(s[2].items.map(\.id) == ["early"])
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
        #expect(sections(all, activity(["active": 1.9e12])).first?.items.map(\.id) == ["active", "newer", "a", "b"])
    }
}
