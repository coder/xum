import Foundation

/// A best-of group or a workflow run's tasks under one parent
/// (src/browser/components/ProjectSidebar/sidebarTaskGroups.ts SidebarTaskGroupModel).
struct WorkspaceTaskGroup: Hashable, Sendable {
    enum Kind: Hashable, Sendable { case bestOf, workflow }

    /// The web's persisted-expansion key: `task:<parent>:<groupId>` or `workflow:<parent>:<runId>`.
    var storageKey: String
    var kind: Kind
    /// The raw parent (a best-of group's creator, a workflow run's `parentWorkspaceId`) and group id.
    var parentId = ""
    var groupId = ""
    var title: String
    var totalCount: Int
    var completedCount = 0
    var runningCount = 0
    var queuedCount = 0
    var interruptedCount = 0
    /// Members shown under the header, in display order.
    var members: [Workspace]
    /// A workflow header kept between steps while its run is active and no task is (SidebarTaskGroupModel
    /// runActiveWithoutMembers): not a member count.
    var runActiveWithoutMembers = false
    /// While a member is queued or working the group starts expanded (D6).
    var hasActiveMember: Bool { runningCount > 0 || queuedCount > 0 }

    /// formatSidebarTaskGroupHeader.
    var header: String { kind == .workflow ? "Workflow · \(title)" : "Best of \(totalCount) · \(title)" }

    /// TaskGroupListItem's status line.
    var statusLine: String {
        var parts: [String] = []
        if runActiveWithoutMembers { parts.append("Workflow running") }
        if runningCount > 0 { parts.append("\(runningCount) running") }
        if queuedCount > 0 { parts.append("\(queuedCount) queued") }
        if completedCount > 0 { parts.append("\(completedCount) completed") }
        if interruptedCount > 0 { parts.append("\(interruptedCount) interrupted") }
        if members.count != totalCount { parts.append("\(members.count)/\(totalCount) visible") }
        return parts.isEmpty ? "\(totalCount) \(kind == .workflow ? "tasks" : "candidates")" : parts.joined(separator: " · ")
    }

    /// Running wins over interrupted (getAggregateVisualState).
    var isRunning: Bool { runActiveWithoutMembers || runningCount > 0 }
    var isInterrupted: Bool { runningCount == 0 && interruptedCount > 0 }
}

/// One row under a root in the Workspaces list: an active sub-agent or a created workspace (with its
/// own subtree), or a group.
indirect enum WorkspaceTreeNode: Hashable, Sendable, Identifiable {
    case workspace(Workspace, children: [WorkspaceTreeNode])
    case group(WorkspaceTaskGroup)

    var id: String {
        switch self {
        case .workspace(let w, _): w.id
        case .group(let g): g.storageKey
        }
    }
}

/// A flattened row with its depth, for the list (see `WorkspaceTree.flatten`).
struct WorkspaceTreeRow: Hashable, Sendable, Identifiable {
    enum Content: Hashable, Sendable {
        case workspace(Workspace)
        case group(WorkspaceTaskGroup)
    }

    var content: Content
    /// 1 for a root's direct children.
    var depth: Int
    /// nil when the row has nothing to expand.
    var isExpanded: Bool?
    /// The last row of its sibling run: its tree line ends at the row's middle.
    var isLast: Bool
    /// For each ancestor level above this row (outermost first): its line runs on past this row.
    var continuing: [Bool] = []

    var id: String {
        switch content {
        case .workspace(let w): w.id
        case .group(let g): g.storageKey
        }
    }
}

/// The web sidebar's sub-agent tree (src/browser/utils/ui/workspaceFiltering.ts and
/// src/browser/components/ProjectSidebar/sidebarTaskGroups.ts), from metadata and activity only.
enum WorkspaceTree {
    /// Children of each root that has any, in display order.
    /// `retained`: workflow headers to keep under their parent when its run has no task left to show
    /// (see `WorkflowRetention`). `hideSubAgents` (`ui.sidebarHideSubAgents`) leaves only the
    /// created workspaces.
    static func build(roots: [Workspace], all: [Workspace], activity: [String: WorkspaceActivity],
                      retained: [WorkspaceTaskGroup] = [], hideSubAgents: Bool = false) -> [String: [WorkspaceTreeNode]] {
        let rows = all.filter { !$0.isSideChat && !$0.isArchived }
        let byId = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var childIds: Set<String> = []
        for w in rows { if let p = w.treeParentId { childIds.insert(p) } }
        let nested = creatorRoots(all)

        // filterVisibleAgentRows: a sub-agent shows only while it is queued or working. A created
        // workspace is a full workspace, so it always shows under its creator.
        let visible = rows.filter {
            nested[$0.id] != nil || (!hideSubAgents && $0.parentWorkspaceId != nil && isShown($0, activity[$0.id]))
        }
        let visibleIds = Set(visible.map(\.id))
        let rootIds = Set(roots.map(\.id))

        // computeAgentRowRenderMeta: an active descendant of an inactive sub-agent hangs off the
        // nearest visible ancestor. A chain that never reaches a listed row is dropped
        // (flattenWorkspaceTree drops orphans).
        var kids: [String: [Workspace]] = [:]
        for w in visible {
            var parent = w.treeParentId
            var seen: Set<String> = [w.id]
            while let p = parent, !visibleIds.contains(p), !rootIds.contains(p) {
                guard seen.insert(p).inserted, let up = byId[p] else { parent = nil; break }
                parent = up.treeParentId
            }
            if let p = parent { kids[p, default: []].append(w) }
        }

        var allMembers: [String: [Workspace]] = [:]
        for w in rows {
            if let key = groupKey(w, hasChildren: childIds.contains(w.id)) { allMembers[key, default: []].append(w) }
        }

        func nodes(_ parentId: String, _ path: Set<String>) -> [WorkspaceTreeNode] {
            let siblings = WorkspaceListStore.sortByRecency(kids[parentId] ?? [], activity)
            let groups = taskGroups(siblings, childIds: childIds, allMembers: allMembers, activity: activity)
            var out: [WorkspaceTreeNode] = []
            var placed: Set<String> = []
            // ProjectSidebar.tsx: a retained header follows its parent row, unless its run has a group again.
            for g in retained where g.parentId == parentId && !groups.byKey.keys.contains(g.storageKey) {
                out.append(.group(g))
                placed.insert(g.storageKey)
            }
            for w in siblings {
                if let key = groups.keyByMember[w.id], let g = groups.byKey[key] {
                    if placed.insert(key).inserted { out.append(.group(g)) }
                    continue
                }
                guard !path.contains(w.id) else { continue }
                out.append(.workspace(w, children: nodes(w.id, path.union([w.id]))))
            }
            return out
        }

        var out: [String: [WorkspaceTreeNode]] = [:]
        for r in roots {
            let n = nodes(r.id, [r.id])
            if !n.isEmpty { out[r.id] = n }
        }
        return out
    }

    /// A filtered list's rows: a created workspace that a matching row draws below it right now
    /// (`drawnUnder`: the ids of the rows its expanded tree shows) is left out, so it shows once.
    /// A collapsed tree draws nothing, so its matches keep their own rows.
    static func withoutDrawnMatches(_ matches: [Workspace], drawnUnder: (String) -> [String]) -> [Workspace] {
        let drawn = Set(matches.flatMap { drawnUnder($0.id) })
        return matches.filter { !drawn.contains($0.id) }
    }

    /// Where each created workspace (a creator and no `parentWorkspaceId`) is drawn: the id of the
    /// top-level row whose tree holds it. It nests under the first created or user-made workspace up
    /// its creator chain, through hidden sub-agents. It is top level, with no entry, when that chain
    /// leaves the list first (an archived or removed creator) or loops back to it.
    static func creatorRoots(_ all: [Workspace]) -> [String: String] {
        let rows = all.filter { !$0.isSideChat && !$0.isArchived }
        let byId = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var top: [String: String] = [:]
        func resolve(_ w: Workspace) -> String {
            if let t = top[w.id] { return t }
            var anchor: Workspace?
            var cyclic = false
            var seen: Set<String> = [w.id]
            var next = w.treeParentId
            while let id = next {
                guard seen.insert(id).inserted else { cyclic = id == w.id; break }
                guard let up = byId[id] else { break }
                if anchor == nil, up.parentWorkspaceId == nil { anchor = up }
                next = up.treeParentId
            }
            // The anchor's chain is the rest of this one, without `w`, so the recursion ends.
            let t = cyclic ? w.id : anchor.map(resolve) ?? w.id
            top[w.id] = t
            return t
        }
        var out: [String: String] = [:]
        for w in rows where w.parentWorkspaceId == nil {
            let t = resolve(w)
            if t != w.id { out[w.id] = t }
        }
        return out
    }

    /// The rows to draw under a root: a collapsed row hides its subtree. A workspace row starts
    /// expanded, since the web sidebar always shows active sub-agents; a group starts expanded
    /// while a member works (ProjectSidebar.tsx renderTaskGroupRows).
    /// `sessionActive`: workflow groups that had a working member since the app started stay open
    /// by default after it finishes (D6).
    static func flatten(_ nodes: [WorkspaceTreeNode], expanded: [String: Bool], sessionActive: Set<String> = [],
                        continuing: [Bool] = []) -> [WorkspaceTreeRow] {
        var out: [WorkspaceTreeRow] = []
        let depth = continuing.count + 1
        for (i, node) in nodes.enumerated() {
            let last = i == nodes.count - 1
            switch node {
            case .workspace(let w, let children):
                let open = children.isEmpty ? nil : (expanded[w.id] ?? true)
                out.append(WorkspaceTreeRow(content: .workspace(w), depth: depth, isExpanded: open, isLast: last, continuing: continuing))
                if open == true { out += flatten(children, expanded: expanded, sessionActive: sessionActive, continuing: continuing + [!last]) }
            case .group(let g):
                let byDefault = g.hasActiveMember || (g.kind == .workflow && sessionActive.contains(g.storageKey))
                let open = g.members.isEmpty ? nil : (expanded[g.storageKey] ?? byDefault)
                out.append(WorkspaceTreeRow(content: .group(g), depth: depth, isExpanded: open, isLast: last, continuing: continuing))
                if open == true {
                    for (j, m) in g.members.enumerated() {
                        out.append(WorkspaceTreeRow(content: .workspace(m), depth: depth + 1, isExpanded: nil,
                                                    isLast: j == g.members.count - 1, continuing: continuing + [!last]))
                    }
                }
            }
        }
        return out
    }

    // MARK: - Rules

    static func isShown(_ w: Workspace, _ a: WorkspaceActivity?) -> Bool {
        isQueued(w) || isActive(w, a)
    }

    fileprivate static func taskStatus(_ w: Workspace) -> String? { w.raw["taskStatus"]?.string }
    fileprivate static func executionStatus(_ w: Workspace) -> String? { w.raw["taskExecutionStatus"]?.string }

    static func isQueued(_ w: Workspace) -> Bool { executionStatus(w) == "queued" || taskStatus(w) == "queued" }

    /// How an inactive group member ended (sidebarTaskGroups.ts memberSettlement). A created
    /// workspace has no `taskStatus` or report, so its latest turn's execution mirror says it.
    static func settlement(_ w: Workspace) -> String? {
        if w.parentWorkspaceId == nil {
            switch executionStatus(w) {
            case "completed": return "completed"
            case "interrupted", "error": return "interrupted"
            default: return nil
            }
        }
        if hasCompletedReport(w) { return "completed" }
        return taskStatus(w) == "interrupted" ? "interrupted" : nil
    }

    /// agentTaskCompletion.ts hasCompletedAgentReport.
    static func hasCompletedReport(_ w: Workspace) -> Bool {
        let s = taskStatus(w)
        return s == "reported" || (s == "interrupted" && !(w.raw["reportedAt"]?.string ?? "").isEmpty)
    }

    /// isWorkspaceDelegatedActivityActive.
    static func isActive(_ w: Workspace, _ a: WorkspaceActivity?) -> Bool {
        let exec = executionStatus(w), task = taskStatus(w)
        if exec == "starting" || exec == "running" || task == "starting" || task == "running" || task == "awaiting_report" { return true }
        // A report ends the agent turn, not its armed background monitors or the bash-only jobs
        // whose exit wakes it.
        if (a?.activeBashMonitorCount ?? 0) > 0 || (a?.activeBashExitWakeCount ?? 0) > 0 { return true }
        if hasCompletedReport(w) { return false }
        return a?.isLiveActive == true
    }

    /// getGroupDescriptor: leaf members only; best-of wins over a workflow run. Best-of candidates
    /// group under their creator, since created ones have no parent; workflow tasks are sub-agents.
    static func groupKey(_ w: Workspace, hasChildren: Bool) -> String? {
        guard !hasChildren else { return nil }
        let bestOf = w.raw["bestOf"]
        if let id = bestOf?["groupId"]?.string, !id.isEmpty, let creator = w.treeParentId {
            guard (bestOf?["total"]?.double ?? 1) >= 2 else { return nil }
            return "task:\(creator):\(id)"
        }
        guard let parent = w.parentWorkspaceId else { return nil }
        if let run = w.raw["workflowTask"]?["runId"]?.string, !run.isEmpty { return "workflow:\(parent):\(run)" }
        return nil
    }

    /// shortenWorkflowRunId: runs spawned before workflowName existed.
    static func shortRunId(_ id: String) -> String { id.count > 12 ? String(id.prefix(12)) + "…" : id }

    /// computeSidebarTaskGroups over one sibling run (already sorted for display).
    private static func taskGroups(_ siblings: [Workspace], childIds: Set<String>, allMembers: [String: [Workspace]],
                                   activity: [String: WorkspaceActivity]) -> (byKey: [String: WorkspaceTaskGroup], keyByMember: [String: String]) {
        var visibleByKey: [String: [Workspace]] = [:]
        var order: [String] = []
        for w in siblings {
            guard let key = groupKey(w, hasChildren: childIds.contains(w.id)) else { continue }
            if visibleByKey[key] == nil { order.append(key) }
            visibleByKey[key, default: []].append(w)
        }
        let index = Dictionary(siblings.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
        var byKey: [String: WorkspaceTaskGroup] = [:]
        var keyByMember: [String: String] = [:]
        for key in order {
            let visible = visibleByKey[key] ?? []
            let all = allMembers[key] ?? visible
            let isWorkflow = key.hasPrefix("workflow:")
            if !isWorkflow {
                // Best-of members spawn together and sort next to each other; other rows in between break the group.
                let idx = visible.compactMap { index[$0.id] }
                guard visible.count >= 2, all.count >= 2, let lo = idx.min(), let hi = idx.max(), hi - lo + 1 == visible.count else { continue }
            }
            var g: WorkspaceTaskGroup
            if isWorkflow {
                let name = all.lazy.compactMap { $0.raw["workflowTask"]?["workflowName"]?.string }.first
                let run = visible[0].raw["workflowTask"]?["runId"]?.string ?? ""
                let members = visible.sorted { a, b in
                    let (ca, cb) = (a.raw["createdAt"]?.string ?? "", b.raw["createdAt"]?.string ?? "")
                    return ca != cb ? ca < cb : a.id < b.id
                }
                g = WorkspaceTaskGroup(storageKey: key, kind: .workflow, parentId: visible[0].parentWorkspaceId ?? "", groupId: run,
                                       title: name ?? shortRunId(run), totalCount: all.count, members: members)
            } else {
                func bestOfIndex(_ w: Workspace) -> Double { w.raw["bestOf"]?["index"]?.double ?? .greatestFiniteMagnitude }
                func byIndex(_ a: Workspace, _ b: Workspace) -> Bool { bestOfIndex(a) != bestOfIndex(b) ? bestOfIndex(a) < bestOfIndex(b) : a.id < b.id }
                let sortedAll = all.sorted(by: byIndex)
                let total = max(Int(sortedAll.first?.raw["bestOf"]?["total"]?.double ?? Double(all.count)), all.count)
                g = WorkspaceTaskGroup(storageKey: key, kind: .bestOf, parentId: visible[0].treeParentId ?? "",
                                       groupId: visible[0].raw["bestOf"]?["groupId"]?.string ?? "", title: sortedAll.first?.displayName ?? "Task group",
                                       totalCount: total, members: visible.sorted(by: byIndex))
            }
            for m in all {
                // A reawakened child keeps its old report while it runs again: live state wins.
                if isActive(m, activity[m.id]) { g.runningCount += 1 }
                else if isQueued(m) { g.queuedCount += 1 }
                else if let settled = settlement(m) {
                    if settled == "completed" { g.completedCount += 1 } else { g.interruptedCount += 1 }
                }
            }
            byKey[key] = g
            for m in visible { keyByMember[m.id] = key }
        }
        return (byKey, keyByMember)
    }
}

/// Active and queued descendants of a row (workspaceFiltering.ts WorkspaceDelegatedActivity).
struct DelegatedActivity: Hashable, Sendable {
    var activeCount = 0
    var queuedCount = 0
    var workflowActiveCount = 0
    var workflowQueuedCount = 0

    /// AgentListItem.tsx formatDelegatedActivityText.
    var text: String? {
        func agents(_ n: Int, _ label: String) -> String { "\(n) sub-agent\(n == 1 ? "" : "s") \(label)" }
        var parts: [String] = []
        if activeCount > 0 {
            if workflowActiveCount > 0 { parts.append("Workflow running") }
            parts.append(agents(activeCount, "active"))
            if queuedCount > 0 { parts.append("\(queuedCount) queued") }
        } else if queuedCount > 0 {
            if workflowQueuedCount > 0 { parts.append("Workflow queued") }
            parts.append(agents(queuedCount, "queued"))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

extension WorkspaceTree {
    /// computeDelegatedActivityByWorkspaceId: each row counts all of its descendants, not itself.
    static func delegatedActivity(_ all: [Workspace], activity: [String: WorkspaceActivity]) -> [String: DelegatedActivity] {
        let rows = all.filter { !$0.isSideChat }
        let ids = Set(rows.map(\.id))
        var kids: [String: [Workspace]] = [:]
        for w in rows { if let p = w.parentWorkspaceId, ids.contains(p) { kids[p, default: []].append(w) } }
        var out: [String: DelegatedActivity] = [:]
        var visited: Set<String> = []

        func traverse(_ w: Workspace, _ workflowOwned: Bool, _ path: Set<String>) -> DelegatedActivity {
            if path.contains(w.id) { return DelegatedActivity() }
            if visited.contains(w.id) { return out[w.id] ?? DelegatedActivity() }
            let own = workflowOwned || w.raw["workflowTask"].map { !$0.isNull } == true
            var d = DelegatedActivity()
            for c in kids[w.id] ?? [] {
                let childOwned = own || c.raw["workflowTask"].map { !$0.isNull } == true
                if isActive(c, activity[c.id]) {
                    d.activeCount += 1
                    if childOwned { d.workflowActiveCount += 1 }
                } else if executionStatus(c) == "queued" || (!hasCompletedReport(c) && taskStatus(c) == "queued") {
                    d.queuedCount += 1
                    if childOwned { d.workflowQueuedCount += 1 }
                }
                let sub = traverse(c, childOwned, path.union([w.id]))
                d.activeCount += sub.activeCount
                d.queuedCount += sub.queuedCount
                d.workflowActiveCount += sub.workflowActiveCount
                d.workflowQueuedCount += sub.workflowQueuedCount
            }
            visited.insert(w.id)
            if d.activeCount > 0 || d.queuedCount > 0 { out[w.id] = d }
            return d
        }
        for w in rows where w.parentWorkspaceId.map({ !ids.contains($0) }) ?? true {
            _ = traverse(w, w.raw["workflowTask"].map { !$0.isNull } == true, [])
        }
        return out
    }
}

/// The web sidebar's per-session workflow memory (ProjectSidebar.tsx `retainedWorkflowTaskGroupsRef` and
/// `sessionActiveTaskGroupKeysRef`): a workflow group that had a working task keeps its header while its run
/// stays active between steps (finished workers are deleted), and stays expanded by default.
struct WorkflowRetention: Equatable, Sendable {
    private(set) var groups: [String: WorkspaceTaskGroup] = [:]
    private(set) var sessionActive: Set<String> = []

    /// The headers to pass to `WorkspaceTree.build`: retained runs that are still active on their parent.
    func headers(activity: [String: WorkspaceActivity]) -> [WorkspaceTaskGroup] {
        groups.values.filter { Self.runActive($0, activity) }.sorted { $0.storageKey < $1.storageKey }.map { g in
            var h = g
            h.members = []
            h.runningCount = 0
            h.queuedCount = 0
            h.runActiveWithoutMembers = true
            return h
        }
    }

    /// Records the groups `build` produced; drops a retained run that has no group and is no longer active.
    mutating func update(_ tree: [String: [WorkspaceTreeNode]], activity: [String: WorkspaceActivity]) {
        var present: Set<String> = []
        func visit(_ nodes: [WorkspaceTreeNode]) {
            for n in nodes {
                switch n {
                case .workspace(_, let children): visit(children)
                case .group(let g):
                    guard g.kind == .workflow, !g.runActiveWithoutMembers else { continue }
                    present.insert(g.storageKey)
                    if g.hasActiveMember { sessionActive.insert(g.storageKey) }
                    if g.hasActiveMember || sessionActive.contains(g.storageKey) { groups[g.storageKey] = g }
                }
            }
        }
        tree.values.forEach(visit)
        for (key, g) in groups where !present.contains(key) && !Self.runActive(g, activity) {
            groups[key] = nil
            sessionActive.remove(key)
        }
    }

    private static func runActive(_ g: WorkspaceTaskGroup, _ activity: [String: WorkspaceActivity]) -> Bool {
        activity[g.parentId]?.activeWorkflowRunIds.contains(g.groupId) == true
    }
}

/// The census of a row's hidden descendants when sub-agent rows are hidden
/// (workspaceFiltering.ts WorkspaceSubAgentsSummary).
struct SubAgentsSummary: Hashable, Sendable {
    var runningSubAgentCount = 0
    var queuedSubAgentCount = 0
    var runningWorkflowRunCount = 0
    var queuedWorkflowRunCount = 0
    var runningWorkflowAgentCount = 0
    var queuedWorkflowAgentCount = 0
    var workflowRunIds: Set<String> = []
    var workflowName: String?
    var runningWorkflowStepTitle: String?

    /// AgentListItem.tsx formatHiddenSubAgentsPresentation: the row's line while its sub-agents
    /// are hidden. `ownRunIds` are the row's own active workflow runs, which may have no worker.
    func text(ownRunIds: [String]) -> String? {
        let gap = ownRunIds.filter { !workflowRunIds.contains($0) }
        let runningRuns = runningWorkflowRunCount + gap.count
        func agents(_ n: Int, _ label: String) -> String { "\(n) sub-agent\(n == 1 ? "" : "s") \(label)" }
        var workflowText: String?
        if runningRuns > 0 || queuedWorkflowRunCount > 0 {
            let running = runningRuns > 0
            let verb = running ? "running" : "queued"
            let runCount = running ? runningRuns : queuedWorkflowRunCount
            // Gap runs have no worker to name them; iOS keeps no run names past their workers.
            let name = running && runningWorkflowRunCount == 0 ? nil : workflowName
            if running, runCount == 1, runningWorkflowAgentCount == 1, let step = runningWorkflowStepTitle {
                let queued = queuedWorkflowAgentCount > 0 ? " · \(queuedWorkflowAgentCount) queued" : ""
                workflowText = "\(name ?? "Workflow") · \(step)\(queued)"
            } else {
                let base = runCount == 1 ? "\(name ?? "Workflow") \(verb)" : "\(runCount) workflows \(verb)"
                let n = running ? runningWorkflowAgentCount : queuedWorkflowAgentCount
                let agentSuffix = n > 0 ? " (\(n) agent\(n == 1 ? "" : "s"))" : ""
                let queued = running && queuedWorkflowAgentCount > 0 ? " · \(queuedWorkflowAgentCount) queued" : ""
                workflowText = base + agentSuffix + queued
            }
        }
        var subText: String?
        if runningSubAgentCount > 0 {
            subText = agents(runningSubAgentCount, "active") + (queuedSubAgentCount > 0 ? " · \(queuedSubAgentCount) queued" : "")
        } else if queuedSubAgentCount > 0 {
            subText = agents(queuedSubAgentCount, "queued")
        }
        switch (workflowText, subText) {
        case let (w?, s?): return runningSubAgentCount > 0 && runningRuns == 0 ? "\(s) · \(w)" : "\(w) · \(s)"
        case let (w, s): return w ?? s
        }
    }
}

extension WorkspaceTree {
    /// computeSubAgentsSummaryByWorkspaceId: every row with descendants or workflow runs below it.
    static func subAgentsSummary(_ all: [Workspace], activity: [String: WorkspaceActivity]) -> [String: SubAgentsSummary] {
        let rows = all.filter { !$0.isSideChat }
        let ids = Set(rows.map(\.id))
        var kids: [String: [Workspace]] = [:]
        for w in rows { if let p = w.parentWorkspaceId, ids.contains(p) { kids[p, default: []].append(w) } }
        struct Run { var running = false; var name: String?; var step: String? }
        struct Census { var subAgents = 0, running = 0, queued = 0, wfRunning = 0, wfQueued = 0; var runs: [String: Run] = [:] }
        var out: [String: SubAgentsSummary] = [:]

        func runId(_ w: Workspace) -> String? { w.raw["workflowTask"]?["runId"]?.string }
        func merge(_ c: inout Census, _ id: String, _ r: Run) {
            var run = c.runs[id] ?? Run()
            run.running = run.running || r.running
            run.name = run.name ?? r.name
            run.step = run.step ?? r.step
            c.runs[id] = run
        }
        func traverse(_ w: Workspace, _ ancestorRun: String?, _ path: Set<String>) -> Census {
            var c = Census()
            guard !path.contains(w.id) else { return c }
            for child in kids[w.id] ?? [] {
                let childRun = runId(child) ?? ancestorRun
                let running = isActive(child, activity[child.id])
                let queued = !running && (executionStatus(child) == "queued" || (!hasCompletedReport(child) && taskStatus(child) == "queued"))
                if childRun == nil {
                    c.subAgents += 1
                    if running { c.running += 1 } else if queued { c.queued += 1 }
                } else if let childRun, running || queued {
                    if running { c.wfRunning += 1 } else { c.wfQueued += 1 }
                    merge(&c, childRun, Run(running: running, name: child.raw["workflowTask"]?["workflowName"]?.string,
                                            step: running ? child.displayName : nil))
                }
                let sub = traverse(child, childRun, path.union([w.id]))
                c.subAgents += sub.subAgents
                c.running += sub.running
                c.queued += sub.queued
                c.wfRunning += sub.wfRunning
                c.wfQueued += sub.wfQueued
                for (id, r) in sub.runs { merge(&c, id, r) }
                // A run the child owns with no worker (between steps) is still in progress.
                for id in activity[child.id]?.activeWorkflowRunIds ?? [] where c.runs[id] == nil { c.runs[id] = Run(running: true) }
            }
            if c.subAgents > 0 || !c.runs.isEmpty {
                var s = SubAgentsSummary(runningSubAgentCount: c.running, queuedSubAgentCount: c.queued,
                                         runningWorkflowAgentCount: c.wfRunning, queuedWorkflowAgentCount: c.wfQueued,
                                         workflowRunIds: Set(c.runs.keys))
                var runningName: String?, queuedName: String?
                for (_, r) in c.runs.sorted(by: { $0.key < $1.key }) {
                    if r.running {
                        s.runningWorkflowRunCount += 1
                        runningName = runningName ?? r.name
                        s.runningWorkflowStepTitle = s.runningWorkflowStepTitle ?? r.step
                    } else {
                        s.queuedWorkflowRunCount += 1
                        queuedName = queuedName ?? r.name
                    }
                }
                s.workflowName = s.runningWorkflowRunCount > 0 ? runningName : queuedName
                out[w.id] = s
            }
            return c
        }
        for w in rows where w.parentWorkspaceId.map({ !ids.contains($0) }) ?? true {
            _ = traverse(w, runId(w), [])
        }
        return out
    }
}
