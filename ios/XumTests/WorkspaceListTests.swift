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

    @Test func pinTimestampsRoundTripTheSortingMillisecond() {
        let ms = 1_797_094_200_123.0
        let stamp = XumTimestamp.string(Date(timeIntervalSince1970: ms / 1000))
        #expect(stamp == "2026-12-12T16:50:00.123Z")
        #expect(Workspace.ms(stamp) == ms)
        #expect(Workspace.ms("2026-12-12T16:50:00Z") == ms - 123)
        #expect(Workspace.ms("invalid") == 0)
    }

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
            [workspaceJSON("new", createdAt: XumTimestamp.string(Date())),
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

    @Test func preflightAsksForLossyUntrackedFilesAndRunningSubagents() async throws {
        let server = CallRecorder()
        let running: JSONValue = [["workspaceId": "s1", "title": "Verifier"]]
        let lossy: JSONValue = ["kind": "confirm-lossy-untracked-files", "paths": ["a.txt"]]
        server.replies["workspace/preflightArchive"] = ["success": true, "data": lossy.setting("runningSubagents", running)]
        #expect(try await server.actions.preflightArchive("w1") == .init(lossy: lossy, runningSubagents: ["Verifier"]))
        server.replies["workspace/preflightArchive"] = ["success": true, "data": ["kind": "ready", "runningSubagents": running]]
        #expect(try await server.actions.preflightArchive("w1") == .init(lossy: nil, runningSubagents: ["Verifier"]))
        server.replies["workspace/preflightArchive"] = ["success": true, "data": ["kind": "ready"]]
        #expect(try await server.actions.preflightArchive("w1") == .ready)
        #expect(server.bodies("workspace/preflightArchive") == [["workspaceId": "w1"], ["workspaceId": "w1"], ["workspaceId": "w1"]])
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

    @Test func archiveConfirmationNamesTheRunningSubagents() {
        let t = ArchiveConfirmText(displayTitle: "Fix", lossy: nil, isStreaming: false, runningSubagents: (1...12).map { "agent \($0)" })
        #expect(t.title.contains("Fix") && !t.title.contains("streaming"))
        #expect(t.message.contains("agent 10 (+2 more)"))
        #expect(!t.message.contains("agent 11"))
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
            [.togglePinned], [.rename, .generateTitle], [.configureMCP, .configureHeartbeat], [.markRead, .copyName], [.fork, .archive, .delete],
        ])
        #expect(WorkspaceAction.groups(plain, surface: .list, unread: false)[3] == [.markUnread, .copyName])
        // The open chat has no read state, but keeps the list's order; its settings group alone
        // adds the goal item, since Workspace info lives only in the chat.
        #expect(WorkspaceAction.groups(plain, surface: .chat) == [
            [.togglePinned], [.rename, .generateTitle], [.configureMCP, .configureHeartbeat, .configureGoal], [.copyName], [.fork, .archive, .delete],
        ])
        // The list rows cannot open Workspace info, so the goal item stays out of their menus.
        #expect(!WorkspaceAction.groups(plain, surface: .list, unread: false).joined().contains(.configureGoal))
        #expect(WorkspaceAction.groups(ws("s", kind: "scratch"), surface: .chat).last == [.archive, .delete])
        // A sub-agent cannot be pinned: its menu starts at the title group.
        #expect(WorkspaceAction.groups(ws("c", parent: "w"), surface: .chat).first == [.rename, .generateTitle])
        // Sub-agents never fire heartbeats but keep their own MCP overrides, as on the web; their
        // Goal section is a read-only "No goal is set" note, so no goal item either.
        #expect(WorkspaceAction.groups(ws("c", parent: "w"), surface: .chat)[1] == [.configureMCP])
        #expect(WorkspaceAction.groups(plain, surface: .info) == [[.copyName, .fork], [.archive]])
        #expect(WorkspaceAction.groups(ws("s", kind: "scratch"), surface: .info) == [[.copyName], [.archive]])
    }

    /// The web's SideChatPanel is only a chat pane: a side chat's checkout and lifecycle belong to
    /// its main chat, so Fork, Archive, Delete or settings there would detach or remove it.
    @Test func aSideChatHasNoWorkspaceActions() {
        let json = workspaceJSON("side1", parent: "w").object!.merging(["sideChatParentWorkspaceId": "w"]) { a, _ in a }
        let side = Workspace(json: .object(json))!
        for surface in [WorkspaceAction.Surface.list, .chat, .info] {
            #expect(WorkspaceAction.groups(side, surface: surface).isEmpty)
        }
    }

    // MARK: Filter and inbox

    @Test func filtersMatchActiveAndWaitingRowsOnly() {
        let w = ws("w")
        let streaming = ["w": activity(recency: 1, streaming: true)]
        let section = { (id: String) in streaming[id]?.streaming == true ? ActiveSection.running : nil }
        #expect(WorkspaceFilter.active.matches(w, activeSection: section, attention: [:]))
        #expect(!WorkspaceFilter.active.matches(w, activeSection: { _ in nil }, attention: [:]))
        #expect(WorkspaceFilter.waitingOnYou.matches(w, activeSection: { _ in nil }, attention: ["w": .question("?")]))
        #expect(!WorkspaceFilter.waitingOnYou.matches(w, activeSection: { _ in nil }, attention: ["w": .error("boom")]))
        #expect(WorkspaceFilter.all.matches(w, activeSection: { _ in nil }, attention: [:]))
    }

    // MARK: Active filter sections

    private func store(_ ws: [JSONValue]) -> WorkspaceListStore {
        let s = WorkspaceListStore(client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                                   defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!)
        ws.compactMap(Workspace.init(json:)).forEach(s.upsert)
        return s
    }

    private func live(_ id: String, _ fields: [String: JSONValue]) -> JSONValue {
        ["type": "activity", "workspaceId": .string(id), "activity": .object(fields)]
    }

    @Test func everyActiveWorkspaceLandsInExactlyOneSectionInTheFirstThatApplies() async throws {
        let s = store([workspaceJSON("run"), workspaceJSON("wf"), workspaceJSON("p"), workspaceJSON("c", parent: "p"),
                       workspaceJSON("mon"), workspaceJSON("wake"), workspaceJSON("hb", heartbeat: true),
                       workspaceJSON("both", heartbeat: true), workspaceJSON("idle")])
        await s.applyActivity(live("run", ["recency": 10, "streaming": true]))
        await s.applyActivity(live("wf", ["recency": 9, "activeWorkflowRunIds": ["r"]]))
        await s.applyActivity(live("c", ["recency": 8, "streaming": true]))
        await s.applyActivity(live("mon", ["recency": 7, "activeBashMonitorCount": 1]))
        await s.applyActivity(live("wake", ["recency": 6, "activeBashExitWakeCount": 1]))
        await s.applyActivity(live("both", ["recency": 5, "activeBashMonitorCount": 1]))
        s.syncRows()

        #expect(s.activeSection("run") == .running)
        #expect(s.activeSection("wf") == .running)
        // A parent whose sub-agent works is running, even with nothing of its own.
        #expect(s.activeSection("p") == .running)
        #expect(s.activeSection("mon") == .watching)
        #expect(s.activeSection("wake") == .watching)
        // First match wins: an armed monitor outranks the workspace's own heartbeat.
        #expect(s.activeSection("both") == .watching)
        #expect(s.activeSection("hb") == .scheduled)
        #expect(s.activeSection("idle") == nil)
        #expect(s.isActiveWorkspace("idle") == false)

        let active = ActiveSection.allCases.flatMap { s.activeRows($0).map(\.id) }
        #expect(active.count == Set(active).count)
        #expect(active.contains("p") && active.contains("c") == false)
        #expect(s.activeCount == 7)
        #expect(s.summary.active == 7)
    }

    @Test func aSubAgentFinishingMovesItsHeartbeatParentFromRunningToScheduled() async throws {
        let s = store([workspaceJSON("p", heartbeat: true), workspaceJSON("c", parent: "p")])
        await s.applyActivity(live("c", ["recency": 1, "streaming": true]))
        s.syncRows()
        #expect(s.activeSection("p") == .running)

        // The section map is the Active layout's input: its change alone must re-render it.
        final class Box: @unchecked Sendable { nonisolated(unsafe) var fired = false }
        let box = Box()
        withObservationTracking { _ = s.activeSectionById } onChange: { box.fired = true }
        await s.applyActivity(live("c", ["recency": 2, "streaming": false]))
        s.syncRows()
        #expect(s.activeSection("p") == .scheduled)
        #expect(s.summary.active == 1)
        #expect(box.fired)
    }

    @Test func theActiveSectionsPutPinnedRowsFirstThenFollowTheAllListsOrder() async throws {
        let s = store([workspaceJSON("pinnedOld", pinnedAt: "2030-01-01T00:00:00.000Z"),
                       workspaceJSON("newMon"), workspaceJSON("oldMon"),
                       workspaceJSON("hbOld", heartbeat: true), workspaceJSON("hbNew", pinnedAt: "2030-01-02T00:00:00.000Z", heartbeat: true)])
        await s.applyActivity(live("pinnedOld", ["recency": 1, "activeBashMonitorCount": 1]))
        await s.applyActivity(live("newMon", ["recency": 100, "activeBashMonitorCount": 1]))
        await s.applyActivity(live("oldMon", ["recency": 2, "activeBashMonitorCount": 1]))
        await s.applyActivity(live("hbOld", ["recency": 3]))
        await s.applyActivity(live("hbNew", ["recency": 50]))
        s.syncRows()

        #expect(s.activeRows(.watching).map(\.id) == ["pinnedOld", "newMon", "oldMon"])
        #expect(s.activeRows(.scheduled).map(\.id) == ["hbNew", "hbOld"])
        #expect(s.activeRows(.running).isEmpty)
    }

    @Test func theActiveFilterShowsEveryRowsProjectWhateverTheGroupingIs() throws {
        let s = store([workspaceJSON("w", project: "/p/app")])
        let w = try #require(s.workspace("w"))
        #expect(s.badge(w) == nil)
        #expect(s.activeBadge(w) != nil)
        s.preferences.flat = true
        #expect(s.badge(w) != nil)
        #expect(s.activeBadge(w) != nil)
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

    @Test func userProjectsKeepSubProjectsButNotSystemOrScratch() {
        let projects = ["/a", "/sys", "/child", "_scratch"].map { Project(path: $0, name: $0) }
        let configs: [String: JSONValue] = ["/a": [:], "/sys": ["projectKind": "system"], "/child": ["parentProjectPath": "/a"]]
        #expect(WorkspaceListStore.user(projects, configs: configs).map(\.path) == ["/a", "/child"])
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

    @Test func disabledReasonPrefersUnsupportedThenUnavailable() {
        let availability: JSONValue = ["worktree": ["available": false, "reason": "Not a git repo"], "ssh": ["available": false]]
        #expect(IsolationChoice(runOn: .coder, isolation: .none).disabledReason(availability: availability) == "Not yet supported on Coder projects")
        #expect(IsolationChoice.default.disabledReason(availability: availability) == "Not a git repo")
        // Coder runs over SSH, so its availability is SSH's.
        #expect(IsolationChoice(runOn: .coder, isolation: .worktree).disabledReason(availability: availability) == "Unavailable")
        #expect(IsolationChoice(runOn: .local, isolation: .none).disabledReason(availability: availability) == nil)
        // SSH's availability is the local repository a worktree syncs from; SSH + None needs none.
        #expect(IsolationChoice(runOn: .ssh, isolation: .worktree).disabledReason(availability: availability) == "Unavailable")
        #expect(IsolationChoice(runOn: .ssh, isolation: .none).disabledReason(availability: availability) == nil)
    }

    /// #8401: every pair the server can run is creatable from the phone.
    @Test func everySupportedPairTheServerRunsCanBePicked() {
        for runOn in RunOn.allCases {
            for isolation in Isolation.allCases {
                let c = IsolationChoice(runOn: runOn, isolation: isolation)
                #expect(c.disabledReason(availability: nil) == c.unsupportedReason, "\(c)")
            }
        }
        let docker: JSONValue = ["defaultIsolation": ["project": "local", "workspace": "docker"]]
        #expect(IsolationChoice.projectDefault(docker) == IsolationChoice(runOn: .local, isolation: .docker))
        let ssh: JSONValue = ["defaultIsolation": ["project": "ssh", "workspace": "none"]]
        #expect(IsolationChoice.projectDefault(ssh) == IsolationChoice(runOn: .ssh, isolation: .none))
    }

    @Test func projectDefaultFallsBackToWhatTheServerCanRun() {
        let none = IsolationChoice(runOn: .local, isolation: .none)
        #expect(IsolationChoice.projectDefault(["defaultIsolation": ["project": "local", "workspace": "none"]]) == none)
        #expect(IsolationChoice.projectDefault(nil, availability: ["worktree": ["available": false]]) == none)
        let docker: JSONValue = ["defaultIsolation": ["project": "local", "workspace": "docker"]]
        #expect(IsolationChoice.projectDefault(docker, availability: ["docker": ["available": false, "reason": "Docker daemon not running"]]) == .default)
    }

    /// runtime.ts buildRuntimeConfig: what workspace.create gets for each pair.
    @Test func runtimeConfigMatchesTheWebCreationRequest() {
        var o = RuntimeOptions()
        o.sshHost = " dev@box "
        o.sshProjectDir = " ~/src/app "
        o.dockerImage = " node:20 "
        o.dockerShareCredentials = true
        o.coder = RuntimeSettings.CoderConfig(existingWorkspace: false, workspaceName: "old", template: "k8s", templateOrg: "eng", preset: "big")
        func config(_ r: RunOn, _ i: Isolation) -> JSONValue? { IsolationChoice(runOn: r, isolation: i).runtimeConfig(o, devcontainerPath: " .devcontainer/a.json ") }
        #expect(config(.local, .none) == ["type": "local"])
        #expect(config(.local, .worktree) == nil)
        #expect(config(.local, .docker) == ["type": "docker", "image": "node:20", "shareCredentials": true])
        #expect(config(.local, .devcontainer) == ["type": "devcontainer", "configPath": ".devcontainer/a.json", "shareCredentials": false])
        #expect(config(.ssh, .worktree) == ["type": "ssh", "host": "dev@box", "srcBaseDir": "~/mux"])
        #expect(config(.ssh, .none) == ["type": "ssh", "host": "dev@box", "srcBaseDir": "~/mux", "workspaceIsolation": "none", "projectDir": "~/src/app"])
        #expect(config(.coder, .worktree) == ["type": "ssh", "host": "coder://", "srcBaseDir": "~/mux",
                                               "coder": ["existingWorkspace": false, "template": "k8s", "templateOrg": "eng", "preset": "big"]])
        o.coder.existingWorkspace = true
        #expect(config(.coder, .worktree)?["coder"] == ["existingWorkspace": true, "workspaceName": "old"])
    }

    /// ChatInput/utils.ts validateCreationRuntime and devcontainerSelection.ts.
    @Test func sendWaitsForWhatThePickedRuntimeNeeds() {
        let none = DevcontainerPick(path: nil, configs: [])
        func missing(_ r: RunOn, _ i: Isolation, _ o: RuntimeOptions, presets: Int? = 0, dc: DevcontainerPick? = nil) -> Bool {
            IsolationChoice(runOn: r, isolation: i).missingOption(o, devcontainer: dc ?? none, coderPresetCount: presets) != nil
        }
        var o = RuntimeOptions()
        #expect(!missing(.local, .worktree, o) && !missing(.local, .none, o))
        #expect(missing(.local, .docker, o) && missing(.ssh, .worktree, o) && missing(.local, .devcontainer, o))
        o.sshHost = "box"
        #expect(!missing(.ssh, .worktree, o) && missing(.ssh, .none, o))
        o.coder.template = "k8s"
        #expect(!missing(.coder, .worktree, o, presets: 1) && missing(.coder, .worktree, o, presets: 2))
        #expect(missing(.coder, .worktree, o, presets: nil))
        o.coder.existingWorkspace = true
        #expect(missing(.coder, .worktree, o))

        let loaded: JSONValue = ["devcontainer": ["available": true, "configs": [["path": "a.json", "label": "A"], ["path": "b.json", "label": "B"]]]]
        #expect(DevcontainerPick.resolve(selected: "b.json", availability: loaded, failed: false).path == "b.json")
        #expect(DevcontainerPick.resolve(selected: "gone.json", availability: loaded, failed: false).path == "a.json")
        #expect(DevcontainerPick.resolve(selected: "", availability: nil, failed: false).path == nil)
        #expect(DevcontainerPick.resolve(selected: "", availability: nil, failed: true).path == DevcontainerPick.defaultPath)
        #expect(DevcontainerPick.resolve(selected: "x", availability: ["devcontainer": ["available": true, "configs": []]], failed: false).path == nil)
    }

    /// runtimeOptionDefaults.ts: the project's remembered options seed the form, and creating
    /// remembers only what changed, never an empty field or the Coder host as the SSH host.
    @Test func optionsAreRememberedPerProject() throws {
        let prefs: JSONValue = ["workspaceCreation": ["byProject": ["/p": ["lastRuntimeConfig": [
            "ssh": ["host": "coder://", "projectDir": "~/app"], "docker": ["image": "node:20", "shareCredentials": true]]]]]]
        var o = RuntimeOptions(remembered: RuntimeSettings.lastRuntimeConfig(prefs, "/p"))
        #expect(o.sshHost == "" && o.sshProjectDir == "~/app" && o.dockerImage == "node:20" && o.dockerShareCredentials)
        #expect(o.rememberPatch(prefs, projectPath: "/p", choice: IsolationChoice(runOn: .local, isolation: .docker), devcontainerPath: nil) == nil)
        o.dockerImage = ""
        o.sshHost = "box"
        #expect(o.rememberPatch(prefs, projectPath: "/p", choice: IsolationChoice(runOn: .local, isolation: .docker), devcontainerPath: nil) == nil)
        let ssh = try #require(o.rememberPatch(prefs, projectPath: "/p", choice: IsolationChoice(runOn: .ssh, isolation: .worktree), devcontainerPath: nil))
        #expect(RuntimeSettings.lastRuntimeConfig(ssh, "/p") == ["ssh": ["host": "box", "coderEnabled": false]])
    }

    /// useCoderWorkspace: a template is picked once listed, and its presets settle the preset.
    @Test func coderPicksATemplateAndPreset() {
        let templates: [JSONValue] = [["name": "k8s", "organizationName": "eng"], ["name": "vm"]]
        let picked = CoderLists.pickTemplate(RuntimeSettings.CoderConfig(template: "gone", preset: "p"), templates: templates)
        #expect(picked.template == "k8s" && picked.templateOrg == "eng" && picked.preset == nil)
        let kept = RuntimeSettings.CoderConfig(template: "vm")
        #expect(CoderLists.pickTemplate(kept, templates: templates) == kept)
        let presets: [JSONValue] = [["name": "small"], ["name": "big", "isDefault": true]]
        #expect(CoderLists.pickPreset(kept, presets: presets).preset == "big")
        #expect(CoderLists.pickPreset(RuntimeSettings.CoderConfig(template: "vm", preset: "small"), presets: presets).preset == "small")
        #expect(CoderLists.pickPreset(kept, presets: [["name": "only"]]).preset == "only")
        #expect(CoderLists.pickPreset(RuntimeSettings.CoderConfig(template: "vm", preset: "x"), presets: []).preset == nil)
    }

    /// sshHostMatches.ts suggestSshHosts.
    @Test func sshHostSuggestionsKeepTheTypedUser() {
        let hosts = ["prod-db", "dev-box", "box", "boxer", "devbox-2", "sandbox"]
        #expect(NewChatRuntimeFields.suggestSshHosts(hosts, typed: "me@box") == ["me@boxer", "me@dev-box", "me@devbox-2", "me@sandbox"])
        #expect(NewChatRuntimeFields.suggestSshHosts(hosts, typed: "").count == 4)
    }

    /// useWorkspaceName.ts buildFallbackWorkspaceIdentity.
    @Test func aWorkspaceNamedWithoutTheModelIsNamedAfterTheMessage() {
        #expect(AppModel.fallbackWorkspaceName("/Fix the SSH login, please!") == "fix-the-ssh-login-please")
        #expect(AppModel.fallbackWorkspaceName("???") == "workspace")
        #expect(AppModel.fallbackWorkspaceName(String(repeating: "ab ", count: 30)).count <= 48)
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

/// Answers `workspace/getRuntimeStatuses` from `statuses` and every executeBash with the
/// `diff` line, recording what ran: the list's diff badges must not wake stopped runtimes.
@MainActor
private final class DiffStatsServer {
    var statuses: [String: String]
    var diff = "3 0"
    /// Runs while getRuntimeStatuses is answered, before its response returns: a test can apply
    /// a metadata event mid-probe to reach the race the gate must cover.
    var onProbe: (() -> Void)?
    private(set) var calls: [(procedure: String, body: JSONValue?)] = []

    init(statuses: [String: String]) { self.statuses = statuses }

    func reply(_ req: URLRequest) async throws -> (Data, URLResponse) {
        let procedure = String((req.url?.path() ?? "").split(separator: "/api/").last ?? "")
        let body = JSONValue.parse(req.httpBody ?? Data()) ?? .null
        calls.append((procedure, body))
        let json: String
        switch procedure {
        case "workspace/getRuntimeStatuses":
            onProbe?()
            let ids = (body["workspaceIds"]?.array ?? []).compactMap(\.string)
            let statusesJSON = JSONValue.object(["success": .bool(true), "data": .object(ids.reduce(into: [:]) { $0[$1] = .string(statuses[$1] ?? "unknown") })])
            json = String(decoding: (try? JSONEncoder().encode(statusesJSON)) ?? Data("{}".utf8), as: UTF8.self)
        case "workspace/executeBash":
            json = String(decoding: (try? JSONEncoder().encode(JSONValue.object([
                "success": .bool(true),
                "data": .object(["success": .bool(true), "output": .string(diff)]),
            ]))) ?? Data("{}".utf8), as: UTF8.self)
        default:
            json = String(decoding: (try? JSONEncoder().encode(JSONValue.object(["success": .bool(true), "data": .array([])]))) ?? Data("{}".utf8), as: UTF8.self)
        }
        return (Data(json.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }

    func bodies(_ procedure: String) -> [JSONValue] { calls.filter { $0.procedure == procedure }.compactMap(\.body) }
    func executeBashIds() -> [String] {
        bodies("workspace/executeBash").compactMap { $0["workspaceId"]?.string }
    }
}

@MainActor
struct WorkspaceListDiffStatsTests {
    private func devcontainerJSON(_ id: String) -> JSONValue {
        .object(workspaceJSON(id).object!.merging(["runtimeConfig": ["type": "devcontainer"]]) { a, _ in a })
    }

    private func store(_ server: DiffStatsServer, _ ws: [JSONValue]) -> WorkspaceListStore {
        let client = APIClient(baseURL: URL(string: "http://127.0.0.1:9/")!, credential: nil, transport: HTTPTransport { try await server.reply($0) })
        let s = WorkspaceListStore(client: client, defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!)
        ws.compactMap(Workspace.init(json:)).forEach(s.upsert)
        return s
    }

    /// Issue #8499: the list's passive diff badges run executeBash (ensureReady) and can wake a
    /// stopped runtime. Like the web's canRunPassiveRuntimeCommand, a devcontainer that is not
    /// running gets no command and keeps its last badge.
    @Test func aStoppedDevcontainerGetsNoExecuteBashOnListOpen() async throws {
        let server = DiffStatsServer(statuses: ["dc1": "stopped"])
        let s = store(server, [devcontainerJSON("dc1"), workspaceJSON("local1")])
        await s.refreshDiffStats()
        #expect(server.executeBashIds() == ["local1"])
        #expect(server.bodies("workspace/getRuntimeStatuses") == [["workspaceIds": ["dc1"]]])
        #expect(s.diffStats["dc1"] == nil)
        #expect(s.diffStats["local1"].map { [$0.added, $0.removed] } == [3, 0])
    }

    @Test func aRunningDevcontainerGetsItsBadgeLikeAnyWorkspace() async throws {
        let server = DiffStatsServer(statuses: ["dc1": "running"])
        let s = store(server, [devcontainerJSON("dc1")])
        await s.refreshDiffStats()
        #expect(server.executeBashIds() == ["dc1"])
        #expect(s.diffStats["dc1"].map { [$0.added, $0.removed] } == [3, 0])
    }

    /// Gating means no fresh snapshot, not that the last known badge became invalid.
    @Test func aGatedDevcontainerKeepsItsLastBadge() async throws {
        let server = DiffStatsServer(statuses: ["dc1": "running"])
        let s = store(server, [devcontainerJSON("dc1")])
        await s.refreshDiffStats()
        server.statuses["dc1"] = "stopped"
        server.diff = "9 1"
        await s.refreshDiffStats()
        #expect(s.diffStats["dc1"].map { [$0.added, $0.removed] } == [3, 0])
        // Once the runtime runs again, the next refresh picks the badge back up.
        server.statuses["dc1"] = "running"
        await s.refreshDiffStats()
        #expect(s.diffStats["dc1"].map { [$0.added, $0.removed] } == [9, 1])
    }

    /// Launching or resuming a task starts a stopped devcontainer (the web RuntimeStatusStore's
    /// signal): the metadata event alone re-probes the runtime and the badge, no list refresh.
    @Test func aTaskStatusChangeReprobesAGatedDevcontainerWithoutARefresh() async throws {
        let server = DiffStatsServer(statuses: ["dc1": "stopped"])
        let s = store(server, [devcontainerJSON("dc1")])
        await s.refreshDiffStats()
        #expect(s.diffStats["dc1"] == nil)
        server.statuses["dc1"] = "running"
        server.diff = "7 2"
        s.applyMetadata(.object([
            "workspaceId": .string("dc1"),
            "metadata": .object(devcontainerJSON("dc1").object!.merging(["taskStatus": "running"]) { _, new in new }),
        ]))
        for _ in 0..<1000 where s.diffStats["dc1"] == nil { await Task.yield() }
        #expect(s.diffStats["dc1"].map { [$0.added, $0.removed] } == [7, 2])
    }

    /// Issue #8512: launching the list refreshes twice at once (the list's start and the server
    /// turning connected). The refreshes share one runtime probe and one round of diff commands.
    @Test func overlappingRefreshesShareOneProbeAndOneRoundOfCommands() async throws {
        let server = DiffStatsServer(statuses: ["dc1": "running"])
        let s = store(server, [devcontainerJSON("dc1"), workspaceJSON("local1")])
        async let first: Void = s.refreshDiffStats()
        async let second: Void = s.refreshDiffStats()
        _ = await (first, second)
        #expect(server.bodies("workspace/getRuntimeStatuses").count == 1)
        #expect(server.executeBashIds().sorted() == ["dc1", "local1"])
        // A refresh after that one ended probes again.
        await s.refreshDiffStats()
        #expect(server.bodies("workspace/getRuntimeStatuses").count == 2)
    }

    /// A task status change during a probe may have started the runtime after the probe read it:
    /// the re-probe it asks for runs once that probe ends, not folded into it.
    @Test func aTaskStatusChangeDuringAProbeProbesAgainAfterIt() async throws {
        let server = DiffStatsServer(statuses: ["dc1": "stopped"])
        let s = store(server, [devcontainerJSON("dc1")])
        server.onProbe = {
            // This probe still answers stopped; the runtime runs by the next one.
            server.onProbe = { server.statuses["dc1"] = "running" }
            s.applyMetadata(.object([
                "workspaceId": .string("dc1"),
                "metadata": .object(devcontainerJSON("dc1").object!.merging(["taskStatus": "running"]) { _, new in new }),
            ]))
        }
        await s.refreshDiffStats()
        for _ in 0..<1000 where s.diffStats["dc1"] == nil { await Task.yield() }
        #expect(server.bodies("workspace/getRuntimeStatuses").count == 2)
        #expect(s.diffStats["dc1"].map { [$0.added, $0.removed] } == [3, 0])
    }

    /// A devcontainer that joins the list while the runtime probe is in flight was never probed:
    /// it must get no executeBash until a later refresh answers its status (no wake on suspicion).
    @Test func aDevcontainerAddedDuringTheProbeGetsNoUnprobedExecuteBash() async throws {
        let server = DiffStatsServer(statuses: ["dc1": "running"])
        let s = store(server, [devcontainerJSON("dc1")])
        server.onProbe = { s.applyMetadata(.object(["workspaceId": .string("late"), "metadata": devcontainerJSON("late")])) }
        await s.refreshDiffStats()
        #expect(server.executeBashIds() == ["dc1"])
        #expect(s.diffStats["late"] == nil)
    }
}
