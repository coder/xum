import Foundation
import Testing
@testable import Xum

/// The web sidebar's sub-agent tree rules (workspaceFiltering.ts, sidebarTaskGroups.ts and their tests).
struct WorkspaceTreeTests {
    private func ws(_ id: String, parent: String? = nil, task: String? = nil, exec: String? = nil, reportedAt: String? = nil,
                    run: String? = nil, workflow: String? = nil, bestOf: (group: String, index: Int, total: Int)? = nil,
                    createdAt: String? = nil, creator: String? = nil, source: String? = nil, pinnedAt: String? = nil) -> Workspace {
        guard case .object(var o) = workspaceJSON(id, pinnedAt: pinnedAt, parent: parent, createdAt: createdAt) else { fatalError() }
        if let creator { o["creatorWorkspaceId"] = .string(creator) }
        if let source { o["sourceWorkspaceId"] = .string(source) }
        if let task { o["taskStatus"] = .string(task) }
        if let exec { o["taskExecutionStatus"] = .string(exec) }
        if let reportedAt { o["reportedAt"] = .string(reportedAt) }
        if let run {
            var t: [String: JSONValue] = ["runId": .string(run)]
            if let workflow { t["workflowName"] = .string(workflow) }
            o["workflowTask"] = .object(t)
        }
        if let b = bestOf { o["bestOf"] = ["groupId": .string(b.group), "index": .number(Double(b.index)), "total": .number(Double(b.total))] }
        return Workspace(json: .object(o))!
    }

    private func act(streaming: Bool = false, monitors: Int = 0, recency: Double = 0) -> WorkspaceActivity {
        WorkspaceActivity(json: ["recency": .number(recency), "streaming": .bool(streaming), "activeBashMonitorCount": .number(Double(monitors))])
    }

    private func tree(_ all: [Workspace], _ activity: [String: WorkspaceActivity] = [:]) -> [String: [WorkspaceTreeNode]] {
        WorkspaceTree.build(roots: all.filter { $0.parentWorkspaceId == nil }, all: all, activity: activity)
    }

    /// The list as the store draws it: the layout's root rows, the rows a filter picks from, and the trees.
    private func list(_ all: [Workspace], _ activity: [String: WorkspaceActivity] = [:], hideSubAgents: Bool = false)
        -> (roots: [String], filterable: [String], tree: [String: [WorkspaceTreeNode]]) {
        var prefs = ListPreferences()
        prefs.ageGrouping = false
        prefs.hideSubAgents = hideSubAgents
        let sections = WorkspaceListLayout.sections(projects: [Project(path: "/p/app", name: "app")], workspaces: all,
                                                    activity: activity, preferences: prefs)
        let filterable = sections.flatMap(\.filterItems)
        return (sections.flatMap(\.allItems).map(\.id), filterable.map(\.id),
                WorkspaceTree.build(roots: filterable, all: all, activity: activity, hideSubAgents: hideSubAgents))
    }

    @Test func aCreatedWorkspaceNestsUnderItsCreatorWithItsOwnSubAgents() {
        let all = [ws("p"), ws("c", creator: "p"), ws("cs", parent: "c", task: "running", creator: "c")]
        let l = list(all)
        #expect(l.roots == ["p"])
        // A filter still lists it: it has every alert a top-level workspace has.
        #expect(Set(l.filterable) == ["p", "c"])
        guard case .workspace(let c, let kids)? = l.tree["p"]?.first, l.tree["p"]?.count == 1 else {
            Issue.record("c is p's only child"); return
        }
        #expect(c.id == "c" && kids.map(\.id) == ["cs"])
    }

    @Test func cliRunsNestInTheListButKeepTheirOwnActionsWhenTheSourceDisappears() {
        let run = ws("run", source: "p")
        let nested = ws("nested", source: "run")
        let grouped = list([ws("p"), run, nested])
        #expect(grouped.roots == ["p"])
        #expect(WorkspaceTree.flatten(grouped.tree["p"] ?? [], expanded: [:]).map(\.id) == ["run", "nested"])
        #expect(run.treeParentId == nil && run.isTopLevelWorkspace && run.isPinnable)
        let remaining = list([run, nested])
        #expect(remaining.roots == ["run"])
        #expect(remaining.tree["run"]?.map(\.id) == ["nested"])
    }

    @Test func anIdleCreatedWorkspaceStaysWhereAnIdleSubAgentHides() {
        let all = [ws("p"), ws("c", creator: "p"), ws("done", parent: "p", task: "reported", creator: "p"),
                   ws("run", parent: "p", task: "running", creator: "p")]
        #expect(Set(list(all).tree["p"]?.map(\.id) ?? []) == ["c", "run"])
    }

    @Test func hidingSubAgentsHidesCreatedWorkspacesAndCliRunsUnlessPinned() {
        let all = [ws("p"), ws("sub", parent: "p", task: "running", creator: "p"), ws("c", creator: "p"),
                   ws("run", source: "p"), ws("nested", source: "run"),
                   ws("pin", source: "run", pinnedAt: "2026-12-01T00:00:00Z")]
        let l = list(all, hideSubAgents: true)
        #expect(l.roots == ["p"])
        // The pinned chat hangs off the nearest row the list draws, past the hidden run.
        #expect(l.tree["p"]?.map(\.id) == ["pin"])
        // A filter still lists the hidden ones.
        #expect(Set(l.filterable) == ["p", "c", "run", "nested", "pin"])

        let live = ["nested": act(streaming: true)]
        #expect(WorkspaceTree.subAgentsSummary(all, activity: live)["p"]?.text(ownRunIds: []) == "2 sub-agents active")
        #expect(WorkspaceTree.delegatedActivity(all, activity: live, hideSubAgents: true)["p"]?.activeCount == 2)
        #expect(WorkspaceTree.delegatedActivity(all, activity: live)["p"]?.activeCount == 1)
    }

    @Test func aCreatedWorkspaceOfAnIdleSubAgentHangsOffTheNearestShownRow() {
        let all = [ws("p"), ws("s", parent: "p", task: "reported", creator: "p"), ws("c", creator: "s")]
        let l = list(all)
        #expect(l.roots == ["p"])
        #expect(l.tree["p"]?.map(\.id) == ["c"])
    }

    @Test func aCreatedWorkspaceWhoseCreatorIsGoneOrLoopsIsTopLevel() {
        // workspace/list returns live rows only: an archived or removed creator is not in it.
        let all = [ws("p"), ws("orphan", creator: "gone"), ws("a", creator: "b"), ws("b", creator: "a"),
                   ws("kid", creator: "orphan")]
        let l = list(all)
        #expect(Set(l.roots) == ["p", "orphan", "a", "b"])
        #expect(l.tree["orphan"]?.map(\.id) == ["kid"])
        #expect(l.tree["a"] == nil && l.tree["b"] == nil)
    }

    @Test func aFilterDrawsAMatchingCreatedWorkspaceOnceUnderItsExpandedMatchingCreator() {
        let all = [ws("p"), ws("c", creator: "p"), ws("cc", creator: "c"), ws("q"), ws("d", creator: "q")]
        let byId = Dictionary(all.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let matches = ["p", "c", "cc", "d"].compactMap { byId[$0] }
        let tree = list(all).tree
        // The rows a root draws, as rootRow does: none while the root is collapsed.
        func shown(collapsed: Set<String>) -> [String] {
            WorkspaceTree.withoutDrawnMatches(matches) { rootId in
                collapsed.contains(rootId) ? [] : WorkspaceTree.flatten(tree[rootId] ?? [], expanded: [:]).map(\.id)
            }.map(\.id)
        }
        // p's tree draws c and cc; q does not match, so d keeps its own row.
        #expect(shown(collapsed: []) == ["p", "d"])
        // A collapsed p draws neither: c keeps its row, and its own tree draws cc.
        #expect(shown(collapsed: ["p"]) == ["p", "c", "d"])
    }

    @Test func aSubAgentFromAnOlderServerStillNestsUnderItsParent() {
        let all = [ws("p"), ws("s", parent: "p", task: "running"), ws("idle", parent: "p")]
        let l = list(all)
        #expect(l.roots == ["p"])
        #expect(l.tree["p"]?.map(\.id) == ["s"])
    }

    @Test func onlyQueuedOrWorkingChildrenShow() {
        let all = [ws("p"), ws("run", parent: "p", task: "running"), ws("q", parent: "p", task: "queued"),
                   ws("done", parent: "p", task: "reported"), ws("idle", parent: "p"), ws("live", parent: "p")]
        let ids = Set(tree(all, ["live": act(streaming: true)])["p"]?.map(\.id) ?? [])
        #expect(ids == ["run", "q", "live"])
    }

    @Test func aReportedChildStaysWhileItsBashMonitorIsArmed() {
        let all = [ws("p"), ws("c", parent: "p", task: "reported")]
        #expect(tree(all, ["c": act(monitors: 1)])["p"]?.map(\.id) == ["c"])
        #expect(tree(all, ["c": act(streaming: true)])["p"] == nil)
    }

    @Test func anActiveGrandchildOfAnIdleChildHangsOffTheNearestShownAncestor() {
        let all = [ws("p"), ws("mid", parent: "p", task: "reported"), ws("leaf", parent: "mid", task: "running"),
                   ws("orphan", parent: "gone", task: "running")]
        let t = tree(all)
        #expect(t["p"]?.map(\.id) == ["leaf"])
        #expect(t["orphan"] == nil && t.values.flatMap { $0 }.allSatisfy { $0.id != "orphan" })
    }

    @Test func workflowTasksGroupPerRunWithTheWebsCounts() throws {
        let all = [ws("p"),
                   ws("a", parent: "p", task: "running", run: "r1", workflow: "sse-parser", createdAt: "2026-01-02T00:00:00Z"),
                   ws("b", parent: "p", task: "queued", run: "r1", createdAt: "2026-01-01T00:00:00Z"),
                   ws("c", parent: "p", task: "reported", run: "r1"),
                   ws("d", parent: "p", task: "running", run: "inline-a9af5e5c3d")]
        let nodes = try #require(tree(all)["p"])
        let groups = nodes.compactMap { if case .group(let g) = $0 { g } else { nil } }
        #expect(groups.count == 2)
        let r1 = try #require(groups.first { $0.storageKey == "workflow:p:r1" })
        #expect(r1.header == "Workflow · sse-parser")
        // Spawn order, and the reported task counts but is not drawn.
        #expect(r1.members.map(\.id) == ["b", "a"])
        #expect(r1.statusLine == "1 running · 1 queued · 1 completed · 2/3 visible")
        let other = try #require(groups.first { $0.storageKey == "workflow:p:inline-a9af5e5c3d" })
        #expect(other.header == "Workflow · inline-a9af5…")
    }

    @Test func aMemberWithItsOwnSubAgentsLeavesTheGroup() {
        let all = [ws("p"), ws("a", parent: "p", task: "running", run: "r"), ws("b", parent: "p", task: "running", run: "r"),
                   ws("b1", parent: "b", task: "running")]
        let nodes = tree(all)["p"] ?? []
        #expect(nodes.contains { $0.id == "workflow:p:r" })
        guard let b = nodes.first(where: { $0.id == "b" }), case .workspace(_, let kids) = b else {
            Issue.record("b renders as its own subtree"); return
        }
        #expect(kids.map(\.id) == ["b1"])
    }

    @Test func bestOfNeedsTwoAdjacentMembersAndWinsOverAWorkflowRun() {
        let pair = [ws("p"), ws("x", parent: "p", task: "running", run: "r", bestOf: ("g", 1, 2)),
                    ws("y", parent: "p", task: "running", bestOf: ("g", 0, 2))]
        let nodes = tree(pair)["p"] ?? []
        guard case .group(let g)? = nodes.first, nodes.count == 1 else { Issue.record("one best-of group"); return }
        #expect(g.header == "Best of 2 · y")
        #expect(g.members.map(\.id) == ["y", "x"])
        let lone = [ws("p"), ws("x", parent: "p", task: "running", bestOf: ("g", 0, 2)), ws("y", parent: "p", task: "reported", bestOf: ("g", 1, 2))]
        #expect(tree(lone)["p"]?.map(\.id) == ["x"])
    }

    @Test func createdBestOfCandidatesGroupUnderTheirCreator() {
        // task(kind: "workspace", n: 3) candidates are root rows: a creator and no parent.
        let all = [ws("p"), ws("c2", bestOf: ("g", 2, 3), creator: "p"), ws("c0", bestOf: ("g", 0, 3), creator: "p"),
                   ws("c1", bestOf: ("g", 1, 3), creator: "p")]
        let l = list(all)
        #expect(l.roots == ["p"])
        let nodes = l.tree["p"] ?? []
        guard case .group(let g)? = nodes.first, nodes.count == 1 else { Issue.record("one best-of group"); return }
        #expect(g.storageKey == "task:p:g" && g.parentId == "p")
        #expect(g.header == "Best of 3 · c0")
        #expect(g.members.map(\.id) == ["c0", "c1", "c2"])
    }

    @Test func aSubAgentBestOfGroupKeepsItsParentKeyWithOrWithoutACreator() {
        let all = [ws("p"), ws("x", parent: "p", task: "running", bestOf: ("g", 0, 2)),
                   ws("y", parent: "p", task: "running", bestOf: ("g", 1, 2), creator: "p")]
        let nodes = tree(all)["p"] ?? []
        guard case .group(let g)? = nodes.first, nodes.count == 1 else { Issue.record("one best-of group"); return }
        #expect(g.storageKey == "task:p:g" && g.parentId == "p")
    }

    @Test func aReawakenedMemberCountsAsRunningOverItsOldReport() throws {
        let all = [ws("p"), ws("a", parent: "p", task: "interrupted", exec: "running", reportedAt: "2026-01-01T00:00:00Z", run: "r")]
        guard case .group(let g)? = tree(all)["p"]?.first else { Issue.record("group"); return }
        #expect(g.runningCount == 1 && g.completedCount == 0)
    }

    @Test func rowsStartOpenAndGroupsOpenWhileAMemberWorks() {
        let member = ws("m", parent: "c", task: "running")
        let active = WorkspaceTaskGroup(storageKey: "workflow:p:r", kind: .workflow, title: "r", totalCount: 1, runningCount: 1, members: [member])
        var idle = active
        idle.storageKey = "workflow:p:s"
        idle.runningCount = 0
        idle.completedCount = 1
        let nodes: [WorkspaceTreeNode] = [
            .workspace(ws("c", parent: "p", task: "running"), children: [.workspace(ws("g", parent: "c", task: "running"), children: [])]),
            .group(active), .group(idle),
        ]
        let open = WorkspaceTree.flatten(nodes, expanded: [:])
        #expect(open.map(\.id) == ["c", "g", "workflow:p:r", "m", "workflow:p:s"])
        #expect(open.map(\.depth) == [1, 2, 1, 2, 1])
        // The first child's line runs on past its grandchild; the last row's ends at its middle.
        #expect(open[1].continuing == [true])
        #expect(open.last?.isLast == true && open[0].isLast == false)
        let toggled = WorkspaceTree.flatten(nodes, expanded: ["c": false, "workflow:p:r": false, "workflow:p:s": true])
        #expect(toggled.map(\.id) == ["c", "workflow:p:r", "workflow:p:s", "m"])
    }

    @Test func delegatedActivityCountsAllDescendantsAndWorkflowWork() {
        let all = [ws("p"), ws("a", parent: "p", task: "running"), ws("w", parent: "a", task: "running", run: "r"),
                   ws("q", parent: "p", task: "queued"), ws("done", parent: "p", task: "reported")]
        let d = WorkspaceTree.delegatedActivity(all, activity: [:])
        #expect(d["p"] == DelegatedActivity(activeCount: 2, queuedCount: 1, workflowActiveCount: 1, workflowQueuedCount: 0))
        #expect(d["p"]?.text == "Workflow running · 2 sub-agents active · 1 queued")
        #expect(d["a"]?.text == "Workflow running · 1 sub-agent active")
        #expect(d["done"] == nil)
    }

    @Test func queuedOnlySummariesDistinguishWorkflowAndAgentCounts() {
        let delegated = DelegatedActivity(queuedCount: 2, workflowQueuedCount: 1)
        #expect(delegated.text == "Workflow queued · 2 sub-agents queued")
        #expect(SubAgentsSummary(queuedSubAgentCount: 1).text(ownRunIds: []) == "1 sub-agent queued")
    }

    private func runs(_ ids: [String]) -> WorkspaceActivity {
        WorkspaceActivity(json: ["recency": .number(0), "streaming": .bool(false), "activeWorkflowRunIds": .array(ids.map { .string($0) })])
    }

    @Test func aWorkflowHeaderStaysBetweenStepsWhileItsRunIsActive() throws {
        let worker = ws("w1", parent: "p", task: "running", run: "r", workflow: "sse-parser")
        var retention = WorkflowRetention()
        let before = WorkspaceTree.build(roots: [ws("p")], all: [ws("p"), worker], activity: ["p": runs(["r"])])
        retention.update(before, activity: ["p": runs(["r"])])
        // The step's worker reported and was deleted; the run itself is still active on the parent.
        let between = WorkspaceTree.build(roots: [ws("p")], all: [ws("p")], activity: ["p": runs(["r"])],
                                          retained: retention.headers(activity: ["p": runs(["r"])]))
        guard case .group(let g)? = between["p"]?.first else { Issue.record("header kept"); return }
        #expect(g.header == "Workflow · sse-parser")
        #expect(g.members.isEmpty && g.isRunning)
        #expect(g.statusLine.hasPrefix("Workflow running"))
        retention.update(between, activity: ["p": runs(["r"])])
        // The run ended: the header goes.
        #expect(retention.headers(activity: ["p": runs([])]).isEmpty)
        retention.update([:], activity: ["p": runs([])])
        #expect(retention.headers(activity: ["p": runs(["r"])]).isEmpty)
    }

    @Test func aRunThatNeverHadAWorkingTaskThisSessionKeepsNoHeader() {
        var retention = WorkflowRetention()
        retention.update([:], activity: ["p": runs(["r"])])
        #expect(retention.headers(activity: ["p": runs(["r"])]).isEmpty)
    }

    @Test func aWorkflowGroupActiveEarlierThisSessionStaysOpenByDefault() {
        var g = WorkspaceTaskGroup(storageKey: "workflow:p:r", kind: .workflow, title: "r", totalCount: 1, completedCount: 1,
                                   members: [ws("m", parent: "p")])
        #expect(WorkspaceTree.flatten([.group(g)], expanded: [:]).map(\.id) == ["workflow:p:r"])
        #expect(WorkspaceTree.flatten([.group(g)], expanded: [:], sessionActive: ["workflow:p:r"]).map(\.id) == ["workflow:p:r", "m"])
        #expect(WorkspaceTree.flatten([.group(g)], expanded: ["workflow:p:r": false], sessionActive: ["workflow:p:r"]).count == 1)
        g.kind = .bestOf
        #expect(WorkspaceTree.flatten([.group(g)], expanded: [:], sessionActive: ["workflow:p:r"]).count == 1)
    }

    @Test func retentionRemembersAGroupThatHadAWorkingTask() {
        var retention = WorkflowRetention()
        let tree = WorkspaceTree.build(roots: [ws("p")], all: [ws("p"), ws("w1", parent: "p", task: "queued", run: "r")], activity: [:])
        retention.update(tree, activity: [:])
        #expect(retention.sessionActive == ["workflow:p:r"])
    }
}
