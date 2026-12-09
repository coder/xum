import Foundation

// The composer's activity line (the web's ChatActivityLine): one chip per kind of activity, each
// opening its list. The rules below port the web components named on each type.

/// The chips in line order (chatActivityPanels.ts CHAT_ACTIVITY_ORDER); overflow hides from the end.
enum ActivityChipKind: Int, CaseIterable, Hashable, Identifiable, Sendable {
    case todo, subAgents, bashes, watchers, instructions
    var id: Int { rawValue }
}

// MARK: - TODO (PinnedTodoList)

enum TodoLine {
    /// The list the line shows: the newest `todo_write`'s list, until a user turn starts after a
    /// finished one (WorkspaceStore clears a finished list when the next turn starts).
    static func shown(_ latest: [TodoItem], userSpokeSince: Bool) -> [TodoItem] {
        userSpokeSince && latest.allSatisfy { $0.status == "completed" } ? [] : latest
    }

    /// The first in-progress item, else the first pending one.
    static func current(_ todos: [TodoItem]) -> TodoItem? {
        todos.first { $0.status == "in_progress" } ?? todos.first { $0.status == "pending" }
    }

    /// "2/5 done · 1 in progress · 2 pending" (the panel's meta).
    static func meta(_ todos: [TodoItem]) -> String {
        let done = todos.filter { $0.status == "completed" }.count
        let running = todos.filter { $0.status == "in_progress" }.count
        let pending = todos.filter { $0.status == "pending" }.count
        var parts: [String] = []
        if running > 0 { parts.append("\(running) in progress") }
        if pending > 0 { parts.append("\(pending) pending") }
        if parts.isEmpty, done > 0 { parts.append("\(done) completed") }
        return (["\(done)/\(todos.count) done"] + parts).joined(separator: " · ")
    }
}

// MARK: - Sub-agents (SubAgentTasksDecoration)

struct SubAgentTray: Equatable {
    struct Agent: Equatable, Identifiable {
        var workspace: Workspace
        var depth: Int
        var id: String { workspace.id }
    }

    struct WorkflowGroup: Equatable, Identifiable {
        var runId: String
        var workflowName: String?
        var workers: [Agent]
        var id: String { runId }
        var title: String { "Workflow · \(workflowName ?? WorkspaceTree.shortRunId(runId))" }
    }

    /// User-owned descendants, in workspace order.
    var subAgents: [Agent] = []
    /// Workflow-owned descendants per run, in first-encounter order; runs that are live with no
    /// worker yet (between sequential steps) get a header-only group.
    var workflowGroups: [WorkflowGroup] = []
    var activity: [String: WorkspaceActivity] = [:]

    var isEmpty: Bool { subAgents.isEmpty && workflowGroups.isEmpty }

    /// collectDescendantAgents + the activity half of mergeActiveWorkflowGroups.
    init(workspaces: [Workspace], parentId: String, activity: [String: WorkspaceActivity]) {
        self.activity = activity
        var children: [String: [Workspace]] = [:]
        for w in workspaces {
            guard let p = w.parentWorkspaceId, !w.isArchived, !w.isSideChat else { continue }
            children[p, default: []].append(w)
        }
        var groupIndex: [String: Int] = [:]
        var visited: Set<String> = [parentId]
        var stack: [(w: Workspace, depth: Int, run: String?)] =
            (children[parentId] ?? []).map { ($0, 1, Self.runId($0)) }.reversed()
        while let next = stack.popLast() {
            guard visited.insert(next.w.id).inserted else { continue }
            if let run = next.run {
                let i = groupIndex[run] ?? {
                    workflowGroups.append(WorkflowGroup(runId: run, workers: []))
                    groupIndex[run] = workflowGroups.count - 1
                    return workflowGroups.count - 1
                }()
                if workflowGroups[i].workflowName == nil { workflowGroups[i].workflowName = next.w.raw["workflowTask"]?["workflowName"]?.string }
                workflowGroups[i].workers.append(Agent(workspace: next.w, depth: next.depth))
            } else {
                subAgents.append(Agent(workspace: next.w, depth: next.depth))
            }
            for child in (children[next.w.id] ?? []).reversed() {
                stack.append((child, next.depth + 1, Self.runId(child) ?? next.run))
            }
        }
        visited.remove(parentId)
        // Runs the parent's or a descendant's activity lists stay visible between workers.
        var live: [String] = []
        for id in [parentId] + visited.sorted() {
            for run in activity[id]?.activeWorkflowRunIds ?? [] where !live.contains(run) { live.append(run) }
        }
        for run in live where groupIndex[run] == nil {
            workflowGroups.append(WorkflowGroup(runId: run, workers: []))
        }
    }

    private static func runId(_ w: Workspace) -> String? {
        w.raw["workflowTask"]?["runId"]?.string.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// isSubAgentActive: the sidebar's delegated-activity rule, and queued work counts too.
    func isActive(_ w: Workspace) -> Bool {
        WorkspaceTree.isQueued(w) || WorkspaceTree.isActive(w, activity[w.id])
    }

    func status(_ w: Workspace) -> SubAgentStatus {
        SubAgentStatus(w, monitoring: (activity[w.id]?.activeBashMonitorCount ?? 0) > 0)
    }

    var activeCount: Int { subAgents.filter { isActive($0.workspace) }.count }

    /// The chip's count: sub-agents, else workflow runs.
    var count: Int { subAgents.isEmpty ? workflowGroups.count : subAgents.count }

    /// The live dot: a sub-agent, a workflow worker, or a run between steps is still going.
    var isLive: Bool {
        activeCount > 0 || workflowGroups.contains { $0.workers.isEmpty || $0.workers.contains { isActive($0.workspace) } }
    }

    var namesWorkflows: Bool { subAgents.isEmpty }
    var panelTitle: String { namesWorkflows ? "Workflows" : "Sub-agents" }
    var tabTitle: String { namesWorkflows ? "Workflows" : "Agents" }

    /// formatWorkflowSummary.
    var workflowSummary: String? {
        guard !workflowGroups.isEmpty else { return nil }
        let workers = workflowGroups.flatMap(\.workers)
        let active = workers.filter { isActive($0.workspace) }.count
        let label = workflowGroups.count == 1
            ? "Workflow" + (workflowGroups[0].workflowName.map { " \($0)" } ?? "")
            : "\(workflowGroups.count) workflows"
        let detail = active > 0 ? "\(active) active" : workers.isEmpty ? "running" : "\(workers.count) agent\(workers.count == 1 ? "" : "s")"
        return "\(label) · \(detail)"
    }

    /// describeSubAgentsChip's label (the chip's accessible name).
    var chipLabel: String {
        var parts: [String] = []
        if !subAgents.isEmpty {
            let active = activeCount > 0 ? ", \(activeCount) active" : ""
            parts.append("\(subAgents.count) sub-agent\(subAgents.count == 1 ? "" : "s")\(active)")
        }
        if let s = workflowSummary { parts.append(s) }
        return parts.joined(separator: ", ")
    }

    /// formatSubAgentsPanelMeta.
    var panelMeta: String {
        var parts: [String] = []
        if !subAgents.isEmpty { parts.append(activeCount > 0 ? "\(activeCount) active" : "inactive") }
        if let s = workflowSummary { parts.append(s) }
        return parts.joined(separator: " · ")
    }
}

/// getSubAgentStatusPresentation.
enum SubAgentStatus: Equatable {
    case queued, starting, running, finishing, completed, interrupted, failed, inactive, monitoring

    init(_ w: Workspace, monitoring: Bool) {
        let settled: SubAgentStatus
        if let exec = w.raw["taskExecutionStatus"]?.string {
            switch exec {
            case "queued": settled = .queued
            case "starting", "running": settled = .running
            case "completed": settled = .completed
            case "interrupted": settled = .interrupted
            case "error": settled = .failed
            default: settled = Self.fromTask(w)
            }
        } else {
            settled = Self.fromTask(w)
        }
        // A settled row whose monitor is armed agrees with the active count.
        self = monitoring && (settled == .completed || settled == .inactive) ? .monitoring : settled
    }

    private static func fromTask(_ w: Workspace) -> SubAgentStatus {
        switch w.raw["taskStatus"]?.string {
        case "queued": .queued
        case "starting": .starting
        case "running": .running
        case "awaiting_report": .finishing
        case "reported": .completed
        case "interrupted": .interrupted
        default: .inactive
        }
    }

    var label: String {
        switch self {
        case .queued: "Queued"
        case .starting: "Starting"
        case .running: "Running"
        case .finishing: "Finishing"
        case .completed: "Completed"
        case .interrupted: "Interrupted"
        case .failed: "Failed"
        case .inactive: "Inactive"
        case .monitoring: "Monitoring"
        }
    }

    var spins: Bool { self == .starting || self == .running || self == .finishing }
}

// MARK: - Background bashes (BackgroundProcessesBanner)

struct BackgroundProcess: Hashable, Identifiable, Sendable {
    struct Monitor: Hashable, Sendable {
        var filter: String
        /// The monitor wakes on lines that do not match `filter`.
        var exclude = false
        var totalMatches: Int
        var stopped: Bool
        /// "match", "monitor-lost" or "settled": the agent is about to be woken.
        var pendingWakeKind: String?
    }

    var id: String
    var pid: Int
    var script: String
    var displayName: String?
    /// No manager entry behind the row (a durable pending wake): it has no output to read.
    var synthesized: Bool
    /// Epoch ms.
    var startTime: Double
    /// "running", "exited", "killed" or "failed".
    var status: String
    var monitor: Monitor?

    init?(json: JSONValue) {
        guard let id = json["id"]?.string else { return nil }
        self.id = id
        pid = Int(json["pid"]?.double ?? 0)
        script = json["script"]?.string ?? ""
        displayName = json["displayName"]?.string
        synthesized = json["synthesized"]?.bool ?? false
        startTime = json["startTime"]?.double ?? 0
        status = json["status"]?.string ?? "running"
        monitor = json["monitor"].flatMap { m in
            m.object == nil ? nil : Monitor(filter: m["filter"]?.string ?? "", exclude: m["filter_exclude"]?.bool ?? false,
                                           totalMatches: Int(m["totalMatches"]?.double ?? 0),
                                           stopped: m["stopped"]?.bool ?? false, pendingWakeKind: m["pendingWakeKind"]?.string)
        }
    }

    var isRunning: Bool { status == "running" }

    /// processRowTitle: the script's first non-blank line, else the agent's name for it.
    var title: String {
        script.split(separator: "\n", omittingEmptySubsequences: false)
            .first { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
            .map { $0.trimmingCharacters(in: .whitespaces) } ?? displayName ?? id
    }

    /// formatProcessDetail: "CI watch · watching /READY/ · 0 matches · pid 48211".
    var detail: String {
        var parts: [String] = []
        if let d = displayName, !d.isEmpty, d != title { parts.append(d) }
        if let m = monitor {
            parts.append("watching /\(m.filter)/")
            parts.append("\(m.totalMatches) match\(m.totalMatches == 1 ? "" : "es")")
            if m.stopped { parts.append("stopped") }
        }
        if pid > 0 { parts.append("pid \(pid)") }
        return parts.joined(separator: " · ")
    }

    /// The exited row's own line: why it is still listed.
    var wakeText: String? {
        switch monitor?.pendingWakeKind {
        case nil: nil
        case "match": "Match found, waking the agent…"
        case "settled": "Process settled, waking the agent…"
        default: "Monitor lost, waking the agent…"
        }
    }
}

enum BackgroundBashes {
    /// Running rows, plus exited ones whose wake is still pending (a matched one-shot watcher
    /// would otherwise vanish and look like a lost wake).
    static func visible(_ all: [BackgroundProcess]) -> [BackgroundProcess] {
        all.filter { $0.isRunning || $0.monitor?.pendingWakeKind != nil }
    }

    static func chipLabel(_ count: Int) -> String { "\(count) background \(count == 1 ? "bash" : "bashes")" }

    /// formatBashesPanelMeta.
    static func panelMeta(_ visible: [BackgroundProcess]) -> String {
        let running = visible.filter(\.isRunning).count
        let waking = visible.count - running
        return waking > 0 ? "\(running) running · \(waking) waking the agent" : "\(visible.count) running"
    }

    /// formatElapsed: "42s", "3m 07s", "2h 05m".
    static func elapsed(ms: Double) -> String {
        let s = max(0, Int(ms / 1000))
        if s < 60 { return "\(s)s" }
        let m = s / 60
        if m < 60 { return String(format: "%dm %02ds", m, s % 60) }
        return String(format: "%dh %02dm", m / 60, m % 60)
    }
}

/// The output viewer's buffer (BackgroundBashOutputDialog): a 64 KB tail first, then appended
/// chunks, keeping at most ~1 MB.
struct BashOutputBuffer: Equatable {
    static let firstTailBytes = 64_000
    static let maxBytes = 1_000_000

    var text = ""
    var nextOffset: Int?
    var status = "running"
    /// The server cut the start (the first read is a tail).
    var truncatedStart = false
    /// This buffer dropped old output to stay under the cap.
    var capped = false

    /// The next `getOutput` input beyond the workspace and process.
    var request: [String: JSONValue] {
        if let nextOffset { return ["fromOffset": .number(Double(nextOffset))] }
        return ["tailBytes": .number(Double(Self.firstTailBytes))]
    }

    var isDone: Bool { nextOffset != nil && status != "running" }

    mutating func apply(_ data: JSONValue) {
        if nextOffset == nil { truncatedStart = data["truncatedStart"]?.bool ?? false }
        text += data["output"]?.string ?? ""
        if text.utf8.count > Self.maxBytes {
            var bytes = Array(text.utf8.suffix(Self.maxBytes))
            // Start on a whole character.
            while let b = bytes.first, b & 0xC0 == 0x80 { bytes.removeFirst() }
            text = String(decoding: bytes, as: UTF8.self)
            capped = true
        }
        nextOffset = data["nextOffset"]?.double.map(Int.init) ?? nextOffset ?? 0
        status = data["status"]?.string ?? status
    }
}

// MARK: - Watchers (WatchersList)

/// One durable watcher (WatcherListItem): a bash monitor Xum keeps alive through a restart.
struct Watcher: Hashable, Identifiable, Sendable {
    /// What `workspace.watchers.stop` takes.
    var name: String
    /// Nil for a kept-alive watcher; else the seconds between scheduled runs.
    var everySecs: Double?
    var paused: Bool
    /// "archive" or "wake-cap" while paused.
    var pausedBy: String?
    var running: Bool
    /// Failed runs in a row; above zero the watcher backs off.
    var failures: Int
    var lastExitAt: Date?
    var wakes: Int
    var wakesLast24h: Int
    var expiresAt: Date?
    /// Start of the current run; nil while no run is live (paused, or between restarts).
    var runStartedAt: Date?

    var id: String { name }

    init?(json: JSONValue) {
        guard let name = json["name"]?.string else { return nil }
        self.name = name
        everySecs = json["everySecs"]?.double
        paused = json["state"]?.string == "paused"
        pausedBy = json["pausedBy"]?.string
        running = json["running"]?.bool ?? false
        failures = Int(json["failures"]?.double ?? 0)
        lastExitAt = Self.date(json["lastExitAt"])
        wakes = Int(json["wakes"]?.double ?? 0)
        wakesLast24h = Int(json["wakesLast24h"]?.double ?? 0)
        expiresAt = Self.date(json["expiresAt"])
        runStartedAt = Self.date(json["runStartedAt"])
    }

    private static func date(_ v: JSONValue?) -> Date? {
        v?.string.flatMap { ISO8601DateFormatter.xum.date(from: $0) ?? ISO8601DateFormatter.xumWhole.date(from: $0) }
    }

    var badge: WatcherBadge {
        if paused { return .paused }
        if failures > 0 { return .backoff }
        return running ? .running : .waiting
    }

    /// formatWatcherDetail: "every 10m · last run 4m ago · 3 wakes · no expiry".
    func detail(now: Date) -> String {
        var parts: [String] = []
        switch pausedBy {
        case "archive": parts.append("paused while archived")
        case "wake-cap": parts.append("paused at the daily wake limit")
        default: break
        }
        if let everySecs {
            parts.append("every \(Watchers.span(ms: everySecs * 1000))")
            if let lastExitAt { parts.append("last run \(Watchers.ago(lastExitAt, now: now))") }
        } else {
            parts.append("kept alive")
            if let runStartedAt { parts.append("started \(Watchers.ago(runStartedAt, now: now))") }
        }
        if failures > 0 { parts.append("failed \(Watchers.plural(failures, "time"))") }
        let wakeCount = Watchers.plural(wakes, "wake")
        parts.append(wakesLast24h > 0 && wakesLast24h < wakes ? "\(wakeCount) (\(wakesLast24h) in 24h)" : wakeCount)
        parts.append(expiresAt.map { "expires in \(Watchers.span(ms: max(0, $0.timeIntervalSince(now) * 1000)))" } ?? "no expiry")
        return parts.joined(separator: " · ")
    }
}

/// watcherBadge: paused wins, then a backoff, then a live run.
enum WatcherBadge: Equatable, Sendable {
    case paused, backoff, running, waiting

    var label: String {
        switch self {
        case .paused: "Paused"
        case .backoff: "Backoff"
        case .running: "Running"
        case .waiting: "Waiting"
        }
    }
}

enum Watchers {
    static let panelMeta = "Xum keeps these alive through a restart."

    static func chipLabel(_ count: Int) -> String { plural(count, "watcher") }

    static func plural(_ count: Int, _ noun: String) -> String { "\(count) \(noun)\(count == 1 ? "" : "s")" }

    /// formatSpan: whole days from a day up, else formatDuration's coarse style (10m, 2h).
    static func span(ms: Double) -> String {
        let day = 86_400_000.0
        if ms >= day { return "\(Int((ms / day).rounded()))d" }
        if ms < 1000 { return "\(Int(ms.rounded()))ms" }
        if ms < 60_000 { return "\(Int((ms / 1000).rounded()))s" }
        if ms < 3_600_000 { return "\(Int((ms / 60_000).rounded()))m" }
        return "\(Int((ms / 3_600_000).rounded()))h"
    }

    /// formatRelativeTimeCompact: "5s ago", "2m ago", "3h ago", "1d ago".
    static func ago(_ date: Date, now: Date) -> String {
        let s = Int(now.timeIntervalSince(date).rounded(.down))
        if s < 0 { return "now" }
        if s < 60 { return "\(s)s ago" }
        if s < 3600 { return "\(s / 60)m ago" }
        if s < 86400 { return "\(s / 3600)h ago" }
        return "\(s / 86400)d ago"
    }
}

// MARK: - Chat Instructions (ChatInstructionsChatDecoration)

struct ChatInstructions: Equatable, Sendable {
    var content: String
    var enabled: Bool

    init(content: String, enabled: Bool) {
        self.content = content
        self.enabled = enabled
    }

    init(json: JSONValue) {
        content = json["content"]?.string ?? ""
        enabled = json["enabled"]?.bool ?? false
    }

    /// isChatInstructionsActive: the chip shows only for enabled, non-blank instructions.
    var isActive: Bool { enabled && !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var firstLine: String {
        let line = content.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", omittingEmptySubsequences: false).first ?? ""
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty ? "(blank first line)" : trimmed
    }
}

// MARK: - Overflow (ChatActivityOverflowChip)

enum ActivityOverflow {
    /// Candidate lines from all chips down to the fewest, each with the chips that fold into
    /// "+N": the view shows the first that fits. Bordered chips hide from the end of the line;
    /// the plain TODO chip stays and truncates instead, as on the web.
    static func candidates(_ chips: [ActivityChipKind]) -> [(shown: [ActivityChipKind], hidden: [ActivityChipKind])] {
        let fixed = chips.filter { $0 == .todo }, foldable = chips.filter { $0 != .todo }
        return (0...foldable.count).reversed().map { (fixed + foldable.prefix($0), Array(foldable.dropFirst($0))) }
    }
}
