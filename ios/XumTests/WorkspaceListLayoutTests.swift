import Foundation
import Testing
@testable import Xum

struct WorkspaceListLayoutTests {
    private let projects = [Project(path: "/p/app", name: "app"), Project(path: "/p/web", name: "web"), Project(path: "/p/api", name: "api")]
    private let now = Date(timeIntervalSince1970: 2_000_000_000)
    private let day = 86_400_000.0

    private func ws(_ items: [JSONValue]) -> [Workspace] { items.compactMap(Workspace.init(json:)) }

    /// Each row's last activity, `daysAgo` before `now`.
    private func ages(_ daysAgo: [String: Double]) -> [String: WorkspaceActivity] {
        daysAgo.mapValues { WorkspaceActivity(json: ["recency": .number(now.timeIntervalSince1970 * 1000 - $0 * day), "streaming": false]) }
    }

    private func prefs(flat: Bool = false, age: Bool = false, order: [String] = []) -> ListPreferences {
        var p = ListPreferences()
        p.flat = flat
        p.ageGrouping = age
        p.projectOrder = order
        return p
    }

    @Test func preferencesReadTheServerConfigWithTheWebDefaults() {
        #expect(ListPreferences(config: nil) == ListPreferences())
        #expect(ListPreferences().ageGrouping)
        let p = ListPreferences(config: ["userPreferences": [
            "ui": ["sidebarFlatMode": true, "sidebarAgeGrouping": false, "sidebarHideSubAgents": true],
            "navigation": ["projectOrder": ["/p/web", "/p/app"]],
        ]])
        #expect(p.flat && !p.ageGrouping && p.hideSubAgents)
        #expect(p.projectOrder == ["/p/web", "/p/app"])
    }

    @Test func flatModeListsEveryProjectAndChatAsPinnedThenRecent() {
        let all = ws([
            workspaceJSON("app-old"),
            workspaceJSON("web-new", project: "/p/web"),
            workspaceJSON("chat", kind: "scratch"),
            workspaceJSON("pin-b", project: "/p/web", pinnedAt: "2026-02-01T00:00:00.000Z"),
            workspaceJSON("pin-a", pinnedAt: "2026-01-01T00:00:00.000Z"),
            workspaceJSON("sub", parent: "app-old"),
        ])
        let s = WorkspaceListLayout.sections(projects: projects, workspaces: all, activity: ages(["app-old": 3, "web-new": 1, "chat": 2]),
                                             preferences: prefs(flat: true), now: now)
        #expect(s.map(\.title) == ["Pinned", "Recent"])
        #expect(s[0].items.map(\.id) == ["pin-a", "pin-b"])
        #expect(s[1].items.map(\.id) == ["web-new", "chat", "app-old"])
    }

    @Test func projectsFollowTheUsersOrderWithNewProjectsFirst() {
        let ordered = WorkspaceListLayout.orderedProjects(projects, order: ["/p/web", "/p/app"])
        #expect(ordered.map(\.path) == ["/p/api", "/p/web", "/p/app"])
        #expect(WorkspaceListLayout.orderedProjects(projects, order: []).map(\.path) == ["/p/api", "/p/app", "/p/web"])
        let all = ws(projects.map { workspaceJSON($0.name, project: $0.path) })
        let s = WorkspaceListLayout.sections(projects: projects, workspaces: all, activity: [:], preferences: prefs(order: ["/p/web", "/p/app"]), now: now)
        #expect(s.map(\.projectPath) == ["/p/api", "/p/web", "/p/app"])
    }

    @Test func ageGroupingFoldsOlderRowsIntoTiersButNeverPinnedOnes() {
        let all = ws([
            workspaceJSON("today"), workspaceJSON("week"), workspaceJSON("month"), workspaceJSON("ancient"),
            workspaceJSON("pinned-old", pinnedAt: "2020-01-01T00:00:00.000Z"),
        ])
        let act = ages(["today": 0.5, "week": 3, "month": 10, "ancient": 90, "pinned-old": 90])
        let s = WorkspaceListLayout.sections(projects: projects, workspaces: all, activity: act, preferences: prefs(age: true), now: now)
        #expect(s[0].items.map(\.id) == ["pinned-old", "today"])
        #expect(s[0].tiers.map(\.days) == [1, 7, 30])
        #expect(s[0].tiers.map { $0.items.map(\.id) } == [["week"], ["month"], ["ancient"]])
        #expect(s[0].allItems.count == 5)

        let off = WorkspaceListLayout.sections(projects: projects, workspaces: all, activity: act, preferences: prefs(), now: now)
        #expect(off[0].tiers.isEmpty)
        #expect(off[0].items.map(\.id) == ["pinned-old", "today", "week", "month", "ancient"])
    }

    @Test func tierHeadersNestUnderOpenTiersAndCountWhatTheyHide() {
        let tiers = [AgeTier(index: 0, items: ws([workspaceJSON("a")])), AgeTier(index: 2, items: ws([workspaceJSON("b"), workspaceJSON("c")]))]
        let closed = WorkspaceListLayout.tierHeaders(tiers) { _ in false }
        #expect(closed.map(\.count) == [3])
        let firstOpen = WorkspaceListLayout.tierHeaders(tiers) { $0.index == 0 }
        #expect(firstOpen.map(\.tier.days) == [1, 30])
        #expect(firstOpen.map(\.count) == [1, 2])
    }
}

struct ProjectBadgeTests {
    @Test func hashedColorsMatchTheWeb() {
        #expect(ProjectColors.hashed("coder") == "#8d8ee0")
        #expect(ProjectColors.hashed("xum") == "#c17cbd")
    }

    @Test func avatarLettersReachTheContrastFloorInBothThemes() {
        for (_, hex) in ProjectColors.palette {
            for mode in [ProjectColors.Mode.dark, .light] {
                let c = ProjectColors.avatar(hex, mode: mode)
                #expect(ProjectColors.contrast(c.foreground, c.background) >= 4.5)
            }
        }
    }

    @Test func badgesNameTheProjectScratchAndSubProjects() {
        let configs: [String: JSONValue] = [
            "/p/app": ["displayName": "App", "color": "Blue", "icon": "rocket"],
            "/p/app/docs": ["parentProjectPath": "/p/app"],
        ]
        let w = { (json: JSONValue) in Workspace(json: json)! }
        #expect(ProjectBadge.of(w(workspaceJSON("x", kind: "scratch")), configs: configs).name == "Scratch")
        let app = ProjectBadge.of(w(workspaceJSON("x")), configs: configs)
        #expect(app == ProjectBadge(name: "App", color: "#5a9bd4", icon: "rocket"))
        #expect(app.monogram == "A")
        var sub = workspaceJSON("x").object!
        sub["subProjectPath"] = "/p/app/docs"
        #expect(ProjectBadge.of(w(.object(sub)), configs: configs) == ProjectBadge(name: "App / docs", color: "#5a9bd4", icon: "rocket"))
        let uncolored = ProjectBadge.of(w(workspaceJSON("x", project: "/p/web")), configs: [:])
        #expect(uncolored.name == "web" && uncolored.color == ProjectColors.hashed("web"))
        #expect(ProjectBadge(name: "1st", color: "#000000").monogram == "1")
        #expect(ProjectBadge(name: "--", color: "#000000").monogram == "#")
    }
}

struct HiddenSubAgentsSummaryTests {
    private func child(_ id: String, parent: String = "root", status: String, run: String? = nil) -> Workspace {
        var o = workspaceJSON(id, parent: parent).object!
        o["taskStatus"] = .string(status)
        if let run { o["workflowTask"] = ["runId": .string(run), "workflowName": "Deploy"] }
        return Workspace(json: .object(o))!
    }

    @Test func parentsSummarizeEveryHiddenDescendant() {
        let all = [Workspace(json: workspaceJSON("root"))!, child("a", status: "running"), child("b", status: "queued"),
                   child("c", parent: "a", status: "running"), child("done", status: "reported")]
        let s = WorkspaceTree.subAgentsSummary(all, activity: [:])
        #expect(s["root"]?.text(ownRunIds: []) == "2 sub-agents active · 1 queued")
        #expect(s["a"]?.text(ownRunIds: []) == "1 sub-agent active")
        #expect(s["done"] == nil)
    }

    @Test func aSingleRunningWorkflowStepNamesTheWorkflowAndStep() {
        let all = [Workspace(json: workspaceJSON("root"))!, child("build", status: "running", run: "r1")]
        let s = WorkspaceTree.subAgentsSummary(all, activity: [:])
        #expect(s["root"]?.text(ownRunIds: ["r1"]) == "Deploy · build")
        // A run of the row's own with no worker yet still counts.
        #expect(s["root"]?.text(ownRunIds: ["r1", "r2"]) == "2 workflows running (1 agent)")
    }
}
