import Foundation
import Testing
@testable import Xum

@MainActor
struct WorkspaceListTests {
    private func ws(_ id: String, kind: String? = nil, parent: String? = nil, createdAt: String? = nil) -> Workspace {
        Workspace(json: workspaceJSON(id, parent: parent, kind: kind, createdAt: createdAt))!
    }

    private func activity(recency: Double, streaming: Bool = false) -> WorkspaceActivity {
        WorkspaceActivity(json: ["recency": .number(recency), "streaming": .bool(streaming)])
    }

    // MARK: Pins and sections

    @Test func aPinnedRowIsMarkedExceptOnTheFlatListsAvatarRows() {
        let pinned = Workspace(json: workspaceJSON("p", pinnedAt: "2026-12-01T00:00:00.000Z"))!
        let row = WorkspaceRow(workspace: pinned, activity: nil, attention: nil, selected: false)
        #expect(row.showsPin)
        #expect(row.accessibilityText.hasSuffix(", Pinned"))
        #expect(!WorkspaceRow(workspace: ws("u"), activity: nil, attention: nil, selected: false).showsPin)
        let badge = ProjectBadge(name: "app", color: "#808080")
        #expect(!WorkspaceRow(workspace: pinned, activity: nil, attention: nil, selected: false, badge: badge).showsPin)
    }

    @Test func aCollapsedSectionDrawsOnlyItsHeaderAndStaysCollapsedForItsServer() throws {
        let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
        func list(_ serverID: String) -> WorkspaceListStore {
            let s = WorkspaceListStore(client: APIClient(baseURL: URL(string: "http://10.0.0.1:3000")!, token: "t"), serverID: serverID, defaults: defaults)
            [workspaceJSON("new", createdAt: ISO8601DateFormatter.xum.string(from: Date())),
             workspaceJSON("old", createdAt: "2020-01-01T00:00:00.000Z"),
             workspaceJSON("other", project: "/p/other", createdAt: "2020-01-01T00:00:00.000Z")]
                .compactMap(Workspace.init(json:)).forEach(s.upsert)
            return s
        }
        let s = list("s1")
        let app = try #require(s.sections.first { $0.projectPath == "/p/app" })
        let other = try #require(s.sections.first { $0.projectPath == "/p/other" })
        #expect(s.visibleItems(app).map(\.id) == ["new"])
        #expect(s.tierHeaders(app).count == 1)

        s.toggleExpanded(WorkspaceListStore.tierKey(app.id, 2), showing: false)
        s.toggleExpanded(WorkspaceListStore.sectionKey(app.id), showing: s.isSectionExpanded(app.id))
        #expect(!s.isSectionExpanded(app.id))
        #expect(s.visibleItems(app).isEmpty)
        #expect(s.tierHeaders(app).isEmpty)
        #expect(s.isSectionExpanded(other.id))
        #expect(s.tierHeaders(other).count == 1)

        // A relaunch builds a new store: the collapse and the open tier under it are remembered.
        let relaunched = list("s1")
        #expect(!relaunched.isSectionExpanded(app.id))
        #expect(relaunched.tierHeaders(app).isEmpty)
        relaunched.toggleExpanded(WorkspaceListStore.sectionKey(app.id), showing: false)
        #expect(relaunched.visibleItems(app).map(\.id) == ["new"])
        #expect(relaunched.tierHeaders(app).map(\.open) == [true])
        #expect(list("s2").isSectionExpanded(app.id))
    }

    // MARK: Delete

    @Test func removeSendsOptionsOnlyWhenSomethingIsAcknowledged() async throws {
        let server = CallRecorder()
        server.replies["workspace/remove"] = ["success": true]
        _ = try await server.actions.remove("w1")
        _ = try await server.actions.remove("w1", .init(force: true, acknowledgedDescendantIds: ["s1"], acknowledgedUnknownProcessRecords: ["/r/1"]))
        #expect(server.bodies("workspace/remove") == [
            ["workspaceId": "w1"],
            ["workspaceId": "w1", "options": ["force": true, "acknowledgedDescendantIds": ["s1"], "acknowledgedUnknownProcessRecords": ["/r/1"]]],
        ])
    }

    @Test func aRefusedRemoveCarriesItsDescendantsAndProcesses() async throws {
        let server = CallRecorder()
        server.replies["workspace/remove"] = [
            "success": false, "error": "has sub-agents",
            "descendants": [["workspaceId": "s1", "title": "Sub", "active": true], ["title": "no id"]],
            "backgroundProcesses": [["recordPath": "/r/1", "state": "unknown", "reason": "gone"]],
            "warnings": [["description": "careful"]],
        ]
        let r = try await server.actions.remove("w1")
        #expect(!r.success)
        #expect(r.error == "has sub-agents")
        #expect(r.descendants == [.init(workspaceId: "s1", title: "Sub", active: true)])
        #expect(r.unknownProcesses.map(\.recordPath) == ["/r/1"])
        #expect(r.warnings == ["careful"])
    }

    @Test func unknownProcessesCannotBeAcknowledgedWhileOneIsRunning() {
        let r = WorkspaceActions.RemoveResult(json: ["backgroundProcesses": [
            ["recordPath": "/a", "state": "unknown"], ["recordPath": "/b", "state": "running"],
        ]])
        #expect(r.unknownProcesses.isEmpty)
    }

    // MARK: Archive

    @Test func preflightAsksOnlyForLossyUntrackedFiles() async throws {
        let server = CallRecorder()
        let lossy: JSONValue = ["kind": "confirm-lossy-untracked-files", "paths": ["a.txt"]]
        server.replies["workspace/preflightArchive"] = ["success": true, "data": lossy]
        #expect(try await server.actions.preflightArchive("w1") == .lossy(lossy))
        server.replies["workspace/preflightArchive"] = ["success": true, "data": ["kind": "ready"]]
        #expect(try await server.actions.preflightArchive("w1") == .ready)
        #expect(server.bodies("workspace/preflightArchive") == [["workspaceId": "w1"], ["workspaceId": "w1"]])
    }

    @Test func archiveConfirmationCombinesStreamingAndLossyWarnings() {
        let lossy: JSONValue = ["paths": ["a.txt"], "subagents": [["title": "Sub", "paths": ["b.txt"]]]]
        let both = ArchiveConfirmText(displayTitle: "Fix", lossy: lossy, isStreaming: true)
        #expect(both.confirmLabel != ArchiveConfirmText(displayTitle: "Fix", lossy: nil, isStreaming: true).confirmLabel)
        let paragraphs = both.message.components(separatedBy: "\n\n")
        #expect(paragraphs.count == 3)
        #expect(paragraphs.last?.hasSuffix("a.txt, Sub: b.txt") == true)

        let streamingOnly = ArchiveConfirmText(displayTitle: "Fix", lossy: nil, isStreaming: true)
        #expect(streamingOnly.title.contains("Fix"))
        #expect(streamingOnly.message.components(separatedBy: "\n\n").count == 2)
        #expect(!streamingOnly.message.contains("permanently"))
    }

    @Test func archiveConfirmationListsTenPathsAndCountsTheRest() {
        let paths = (1...12).map { JSONValue.string("f\($0)") }
        let t = ArchiveConfirmText(displayTitle: "x", lossy: ["paths": .array(paths)], isStreaming: false)
        #expect(t.message.hasSuffix("f10 (+2 more)"))
        #expect(!t.message.contains("f11"))
    }

    // MARK: Menus

    @Test func menuGroupsFollowTheWorkspaceKindAndSurface() {
        let plain = ws("w")
        #expect(WorkspaceAction.groups(plain, surface: .list, unread: true) == [
            [.togglePinned], [.rename, .generateTitle], [.configureHeartbeat], [.markRead, .copyName], [.fork, .archive, .delete],
        ])
        #expect(WorkspaceAction.groups(plain, surface: .list, unread: false)[3] == [.markUnread, .copyName])
        // The open chat has no read state, but keeps the list's order.
        #expect(WorkspaceAction.groups(plain, surface: .chat) == [
            [.togglePinned], [.rename, .generateTitle], [.configureHeartbeat], [.copyName], [.fork, .archive, .delete],
        ])
        #expect(WorkspaceAction.groups(ws("s", kind: "scratch"), surface: .chat).last == [.archive, .delete])
        // A sub-agent cannot be pinned: its menu starts at the title group.
        #expect(WorkspaceAction.groups(ws("c", parent: "w"), surface: .chat).first == [.rename, .generateTitle])
        #expect(WorkspaceAction.groups(plain, surface: .info) == [[.copyName, .fork], [.archive]])
        #expect(WorkspaceAction.groups(ws("s", kind: "scratch"), surface: .info) == [[.copyName], [.archive]])
    }

    // MARK: Filter and inbox

    @Test func filtersMatchStreamingAndWaitingRowsOnly() {
        let w = ws("w")
        let streaming = ["w": activity(recency: 1, streaming: true)]
        #expect(WorkspaceFilter.running.matches(w, isActive: { streaming[$0]?.streaming == true }, attention: [:]))
        #expect(!WorkspaceFilter.running.matches(w, isActive: { _ in false }, attention: [:]))
        #expect(WorkspaceFilter.waitingOnYou.matches(w, isActive: { _ in false }, attention: ["w": .question("?")]))
        #expect(!WorkspaceFilter.waitingOnYou.matches(w, isActive: { _ in false }, attention: ["w": .error("boom")]))
        #expect(WorkspaceFilter.all.matches(w, isActive: { _ in false }, attention: [:]))
    }

    @Test func inboxSortsRowsIntoWaitingStoppedAndFinished() {
        let rows = ["q", "e", "done", "busy", "read"].map { ws($0) }
        var act = Dictionary(uniqueKeysWithValues: rows.enumerated().map { ($1.id, activity(recency: Double($0))) })
        act["busy"] = activity(recency: 10, streaming: true)
        let s = WorkspaceListStore.inboxSections(rows, attention: ["q": .planReady("p"), "e": .error("x")],
                                                 activity: act, isUnread: { $0 != "read" })
        #expect(s.waiting.map(\.id) == ["q"])
        #expect(s.stopped.map(\.id) == ["e"])
        // A streaming row is not finished yet, and a read one has nothing new.
        #expect(s.finished.map(\.id) == ["done"])
    }

    @Test func creatableProjectsSkipSystemSubAndScratchProjects() {
        let projects = ["/a", "/sys", "/child", "_scratch", "/unknown"].map { Project(path: $0, name: $0) }
        let configs: [String: JSONValue] = ["/a": [:], "/sys": ["projectKind": "system"], "/child": ["parentProjectPath": "/a"]]
        #expect(WorkspaceListStore.creatable(projects, configs: configs).map(\.path) == ["/a", "/unknown"])
    }

    // MARK: Plans

    @Test func planSummaryCountsNumberedStepsElseSections() {
        let numbered = PlanSummary("# Ship it\n\n1. One\n2) Two\n   3. nested\n## Notes")
        #expect(numbered.title == "Ship it" && numbered.steps == 2)
        let sections = PlanSummary("intro\n## A\n## B\n## C")
        #expect(sections.title == nil && sections.steps == 3)
        #expect(PlanSummary("#   \n").title == nil)
    }

    // MARK: New chat

    @Test func isolationChoicesMapToTheWebsRuntimeIds() {
        #expect(IsolationChoice(runOn: .ssh, isolation: .worktree).runtimeId == "ssh")
        #expect(IsolationChoice(runOn: .coder, isolation: .worktree).runtimeId == "coder")
        #expect(IsolationChoice(runOn: .ssh, isolation: .docker).unsupportedReason != nil)
        #expect(!IsolationChoice(runOn: .ssh, isolation: .none).needsTrunk)
        #expect(IsolationChoice(runOn: .local, isolation: .docker).needsTrunk)
    }

    @Test func disabledReasonPrefersUnsupportedThenUnavailableThenNotOnPhone() {
        let availability: JSONValue = ["worktree": ["available": false, "reason": "Not a git repo"], "ssh": ["available": false]]
        #expect(IsolationChoice(runOn: .coder, isolation: .none).disabledReason(availability: availability) == "Not yet supported on Coder projects")
        #expect(IsolationChoice.default.disabledReason(availability: availability) == "Not a git repo")
        // Coder runs over SSH, so its availability is SSH's.
        #expect(IsolationChoice(runOn: .coder, isolation: .worktree).disabledReason(availability: availability) == "Unavailable")
        #expect(IsolationChoice(runOn: .local, isolation: .docker).disabledReason(availability: nil) == IsolationChoice.notOnPhone)
        #expect(IsolationChoice(runOn: .local, isolation: .none).disabledReason(availability: availability) == nil)
    }

    @Test func projectDefaultFallsBackToWhatThePhoneCanCreate() {
        let none = IsolationChoice(runOn: .local, isolation: .none)
        #expect(IsolationChoice.projectDefault(["defaultIsolation": ["project": "local", "workspace": "none"]]) == none)
        #expect(IsolationChoice.projectDefault(["defaultIsolation": ["project": "local", "workspace": "docker"]]) == .default)
        #expect(IsolationChoice.projectDefault(nil, availability: ["worktree": ["available": false]]) == none)
    }

    /// creationDraftProject.ts projectDefaultIsolation: the project's default, else the global
    /// Settings default, resolved against the project's or the global enabled isolations.
    @Test func projectDefaultFollowsTheGlobalSettingsDefault() {
        let none = IsolationChoice(runOn: .local, isolation: .none)
        let global: JSONValue = ["defaultIsolation": ["project": "local", "workspace": "none"]]
        #expect(IsolationChoice.projectDefault([:], global: global) == none)
        #expect(IsolationChoice.projectDefault(nil, global: global) == none)
        // An override without its own default still inherits the global one.
        #expect(IsolationChoice.projectDefault(["runtimeOverridesEnabled": true], global: global) == none)
        #expect(IsolationChoice.projectDefault(["defaultIsolation": ["project": "local", "workspace": "worktree"]], global: global) == .default)
        // A disabled default resolves to an enabled pair: Worktree off leaves None.
        #expect(IsolationChoice.projectDefault(nil, global: ["runtimeEnablement": ["worktree": false]]) == none)
        #expect(IsolationChoice.projectDefault(["runtimeEnablement": ["worktree": false]], global: [:]) == none)
        // Project enablement replaces the global one when the project overrides.
        #expect(IsolationChoice.projectDefault(["runtimeOverridesEnabled": true],
                                               global: ["runtimeEnablement": ["worktree": false]]) == .default)
        // SSH off moves an SSH default back to a Local pair; the phone then limits that.
        #expect(IsolationChoice.projectDefault(nil, global: ["defaultIsolation": ["project": "ssh", "workspace": "none"],
                                                             "runtimeEnablement": ["ssh": false]]) == none)
        #expect(IsolationChoice.settingsDefault(project: nil, global: ["defaultIsolation": ["project": "coder", "workspace": "none"]])
                == IsolationChoice(runOn: .coder, isolation: .worktree))
    }

    @Test func recommendedTrunkComesFirst() {
        #expect(NewChatView.orderedBranches(["branches": ["a", "main", "b"], "recommendedTrunk": "main"]) == ["main", "a", "b"])
        #expect(NewChatView.orderedBranches(["branches": [["name": "a"]], "recommendedTrunk": "gone"]) == ["a"])
    }
}
