import Foundation

extension Attention {
    /// Questions, plans and approvals mean the agent stopped for the user; error rows are
    /// failures, not waits.
    var isWaiting: Bool {
        switch self {
        case .question, .planReady, .approval: true
        case .error: false
        }
    }
}

/// The Workspaces filter (docs/03 §1). Its counts and the Inbox badge read the same store values.
enum WorkspaceFilter: CaseIterable, Hashable {
    case all, active, waitingOnYou

    func label(active: Int, waiting: Int) -> String {
        switch self {
        case .all: "All"
        case .active: "Active · \(active)"
        case .waitingOnYou: "Waiting on you · \(waiting)"
        }
    }

    func shortLabel(active: Int, waiting: Int) -> String {
        self == .waitingOnYou ? "Waiting · \(waiting)" : label(active: active, waiting: waiting)
    }

    var emptyText: String {
        switch self {
        case .all: ""
        case .active: "Nothing is active."
        case .waitingOnYou: "Nothing is waiting on you."
        }
    }

    func matches(_ w: Workspace, activeSection: (String) -> ActiveSection?, attention: [String: Attention]) -> Bool {
        switch self {
        case .all: true
        case .active: activeSection(w.id) != nil
        case .waitingOnYou: attention[w.id]?.isWaiting == true
        }
    }
}

/// The Active filter's sections: a workspace lands in the first that applies, so it is counted
/// and shown exactly once (issue #8625: the old Running filter's rename).
enum ActiveSection: String, CaseIterable, Identifiable {
    case running, watching, scheduled

    var id: String { rawValue }

    var title: String {
        switch self {
        case .running: "Running"
        case .watching: "Watching"
        case .scheduled: "Scheduled"
        }
    }

    /// Running is the row's spinner (its turn, a workflow run or a working sub-agent), Watching is
    /// a live background bash (an armed monitor or an exit wake), Scheduled is the workspace's own
    /// heartbeat alone. nil: none of the three, so the workspace is not active.
    static func of(_ w: Workspace, activity: WorkspaceActivity?, delegated: DelegatedActivity) -> ActiveSection? {
        if WorkspaceActivity.isRowActive(activity, delegated: delegated) { return .running }
        if (activity?.activeBashMonitorCount ?? 0) > 0 || (activity?.activeBashExitWakeCount ?? 0) > 0 { return .watching }
        return w.heartbeatEnabled ? .scheduled : nil
    }
}

/// A plan file's first heading and its number of steps.
struct PlanSummary: Equatable {
    var title: String?
    var steps: Int

    /// Steps are the top-level numbered items; a plan written as sections counts its `##` headings.
    init(_ markdown: String) {
        var title: String?
        var ordered = 0
        var sections = 0
        for line in markdown.split(separator: "\n", omittingEmptySubsequences: false) {
            if title == nil, line.hasPrefix("# ") { title = line.dropFirst(2).trimmingCharacters(in: .whitespaces) }
            if line.hasPrefix("## ") { sections += 1 }
            if line.range(of: #"^\d+[.)]\s"#, options: .regularExpression) != nil { ordered += 1 }
        }
        self.title = title.flatMap { $0.isEmpty ? nil : $0 }
        steps = ordered > 0 ? ordered : sections
    }
}

/// The archive confirmation's text (src/browser/utils/archiveConfirmation.ts).
struct ArchiveConfirmText: Equatable {
    var title: String
    var message: String
    var confirmLabel: String

    static let maxItems = 10

    /// The first ten items, then how many more there are.
    private static func joinTruncated(_ items: [String]) -> String {
        let shown = items.prefix(maxItems).joined(separator: ", ")
        return items.count > maxItems ? shown + " (+\(items.count - maxItems) more)" : shown
    }

    init(displayTitle: String, lossy: JSONValue?, isStreaming: Bool, runningSubagents: [String] = []) {
        let subagents = lossy?["subagents"]?.array ?? []
        let paths = (lossy?["paths"]?.array ?? []).compactMap(\.string)
            + subagents.flatMap { s in (s["paths"]?.array ?? []).compactMap(\.string).map { "\(s["title"]?.string ?? ""): \($0)" } }
        let lossyPaths = lossy == nil ? [] : paths
        if lossy != nil {
            title = "Archive workspace with untracked files?"
        } else if isStreaming {
            title = "Archive \"\(displayTitle)\" while streaming?"
        } else {
            title = "Archive \"\(displayTitle)\" and its running sub-agents?"
        }
        var description: [String] = []
        if isStreaming { description.append("This workspace is currently streaming a response.") }
        if !runningSubagents.isEmpty {
            let subject = runningSubagents.count == 1 ? "1 sub-agent is" : "\(runningSubagents.count) sub-agents are"
            description.append("\(subject) still running: \(Self.joinTruncated(runningSubagents)).")
        }
        if !lossyPaths.isEmpty {
            description.append(subagents.isEmpty
                ? "Archive snapshots cannot preserve untracked files in this workspace."
                : "Archive snapshots cannot preserve untracked files in this workspace or its sub-agents.")
        }
        var warning: [String] = []
        if isStreaming { warning.append("Archiving will interrupt the active stream.") }
        if !runningSubagents.isEmpty { warning.append("Archiving stops them, then archives them with this workspace.") }
        if !lossyPaths.isEmpty {
            warning.append("The following files/directories will be permanently deleted and cannot be recovered: \(Self.joinTruncated(lossyPaths))")
        }
        message = ([description.joined(separator: " ")] + warning).filter { !$0.isEmpty }.joined(separator: "\n\n")
        confirmLabel = lossy != nil ? "Archive and delete files" : "Archive"
    }
}
