import Foundation

// MARK: - Wire models (src/common/orpc/schemas/timeline.ts)

struct TimelineSource: Hashable, Sendable {
    var system: String
    var key: String?

    init(system: String, key: String? = nil) {
        self.system = system
        self.key = key
    }

    init?(json: JSONValue?) {
        guard let system = json?["system"]?.string, !system.isEmpty else { return nil }
        self.system = system
        self.key = json?["key"]?.string
    }
}

struct TimelineAnchor: Hashable, Sendable {
    var historySequence: Int?
    var messageId: String?
    var toolCallId: String?
    var taskId: String?
    var childWorkspaceId: String?

    init(historySequence: Int? = nil, messageId: String? = nil, toolCallId: String? = nil,
         taskId: String? = nil, childWorkspaceId: String? = nil) {
        self.historySequence = historySequence
        self.messageId = messageId
        self.toolCallId = toolCallId
        self.taskId = taskId
        self.childWorkspaceId = childWorkspaceId
    }

    init?(json: JSONValue?) {
        guard let obj = json?.object else { return nil }
        self.historySequence = obj["historySequence"]?.int
        self.messageId = obj["messageId"]?.string
        self.toolCallId = obj["toolCallId"]?.string
        self.taskId = obj["taskId"]?.string
        self.childWorkspaceId = obj["childWorkspaceId"]?.string
    }

    var hasTranscriptTarget: Bool {
        toolCallId != nil || messageId != nil || historySequence != nil
    }

    /// Fields for `workspace/timeline/preview` (TimelinePreviewInputSchema is strict).
    func requestObject(workspaceId: String) -> JSONValue {
        var obj: [String: JSONValue] = ["workspaceId": .string(workspaceId)]
        if let historySequence { obj["historySequence"] = .number(Double(historySequence)) }
        if let messageId { obj["messageId"] = .string(messageId) }
        if let toolCallId { obj["toolCallId"] = .string(toolCallId) }
        if let taskId { obj["taskId"] = .string(taskId) }
        if let childWorkspaceId { obj["childWorkspaceId"] = .string(childWorkspaceId) }
        return .object(obj)
    }
}

struct PromptCacheBlockData: Hashable, Sendable {
    var role: String
    var type: String
    var length: Int
    var toolName: String?

    init(role: String, type: String, length: Int, toolName: String? = nil) {
        self.role = role
        self.type = type
        self.length = length
        self.toolName = toolName
    }

    init?(json: JSONValue?) {
        guard let role = json?["role"]?.string, !role.isEmpty,
              let type = json?["type"]?.string, !type.isEmpty,
              let length = json?["length"]?.int, length >= 0 else { return nil }
        self.role = role
        self.type = type
        self.length = length
        self.toolName = json?["toolName"]?.string
    }
}

struct PromptCacheChangedOption: Hashable, Sendable {
    var key: String
    var previous: JSONValue?
    var next: JSONValue?

    init(key: String, previous: JSONValue? = nil, next: JSONValue? = nil) {
        self.key = key
        self.previous = previous
        self.next = next
    }

    init?(json: JSONValue?) {
        guard let obj = json?.object, let key = obj["key"]?.string, !key.isEmpty else { return nil }
        self.key = key
        self.previous = obj["previous"]
        self.next = obj["next"]
    }
}

struct PromptCacheBreakData: Hashable, Sendable {
    var section: String
    var boundary: String
    var blockIndex: Int
    var previousBlockCount: Int
    var nextBlockCount: Int
    var previous: PromptCacheBlockData
    var next: PromptCacheBlockData?
    var changedOptions: [PromptCacheChangedOption]?

    init(section: String, boundary: String, blockIndex: Int, previousBlockCount: Int, nextBlockCount: Int,
         previous: PromptCacheBlockData, next: PromptCacheBlockData? = nil, changedOptions: [PromptCacheChangedOption]? = nil) {
        self.section = section
        self.boundary = boundary
        self.blockIndex = blockIndex
        self.previousBlockCount = previousBlockCount
        self.nextBlockCount = nextBlockCount
        self.previous = previous
        self.next = next
        self.changedOptions = changedOptions
    }

    init?(json: JSONValue?) {
        guard let section = json?["section"]?.string, !section.isEmpty,
              let boundary = json?["boundary"]?.string, !boundary.isEmpty,
              let blockIndex = json?["blockIndex"]?.int, blockIndex >= 0,
              let previousBlockCount = json?["previousBlockCount"]?.int, previousBlockCount >= 0,
              let nextBlockCount = json?["nextBlockCount"]?.int, nextBlockCount >= 0,
              let previous = PromptCacheBlockData(json: json?["previous"]) else { return nil }
        self.section = section
        self.boundary = boundary
        self.blockIndex = blockIndex
        self.previousBlockCount = previousBlockCount
        self.nextBlockCount = nextBlockCount
        self.previous = previous
        self.next = PromptCacheBlockData(json: json?["next"])
        if let opts = json?["changedOptions"]?.array {
            self.changedOptions = opts.compactMap(PromptCacheChangedOption.init(json:))
        }
    }
}

struct TimelineEventData: Hashable, Sendable {
    var model: String?
    var mode: String?
    var agentId: String?
    var reason: String?
    var errorKind: String?
    var durationMs: Double?
    var title: String?
    var digest: String?
    var description: String?
    var category: String?
    var usagePercent: Double?
    var newUsagePercent: Double?
    var attempt: Int?
    var delayMs: Double?
    var scheduledAt: Double?
    var runId: String?
    var goalId: String?
    var promptCacheBreak: PromptCacheBreakData?

    init(model: String? = nil, mode: String? = nil, agentId: String? = nil, reason: String? = nil,
         errorKind: String? = nil, durationMs: Double? = nil, title: String? = nil, digest: String? = nil,
         description: String? = nil, category: String? = nil, usagePercent: Double? = nil,
         newUsagePercent: Double? = nil, attempt: Int? = nil, delayMs: Double? = nil, scheduledAt: Double? = nil,
         runId: String? = nil, goalId: String? = nil, promptCacheBreak: PromptCacheBreakData? = nil) {
        self.model = model
        self.mode = mode
        self.agentId = agentId
        self.reason = reason
        self.errorKind = errorKind
        self.durationMs = durationMs
        self.title = title
        self.digest = digest
        self.description = description
        self.category = category
        self.usagePercent = usagePercent
        self.newUsagePercent = newUsagePercent
        self.attempt = attempt
        self.delayMs = delayMs
        self.scheduledAt = scheduledAt
        self.runId = runId
        self.goalId = goalId
        self.promptCacheBreak = promptCacheBreak
    }

    init?(json: JSONValue?) {
        guard let obj = json?.object else { return nil }
        self.model = obj["model"]?.string
        self.mode = obj["mode"]?.string
        self.agentId = obj["agentId"]?.string
        self.reason = obj["reason"]?.string
        self.errorKind = obj["errorKind"]?.string
        self.durationMs = obj["durationMs"]?.double
        self.title = obj["title"]?.string
        self.digest = obj["digest"]?.string
        self.description = obj["description"]?.string
        self.category = obj["category"]?.string
        self.usagePercent = obj["usagePercent"]?.double
        self.newUsagePercent = obj["newUsagePercent"]?.double
        self.attempt = obj["attempt"]?.int
        self.delayMs = obj["delayMs"]?.double
        self.scheduledAt = obj["scheduledAt"]?.double
        self.runId = obj["runId"]?.string
        self.goalId = obj["goalId"]?.string
        self.promptCacheBreak = PromptCacheBreakData(json: obj["promptCacheBreak"])
    }
}

struct TimelineEvent: Identifiable, Hashable, Sendable {
    var id: String
    var seq: Int
    var ts: Double
    var kind: String
    var source: TimelineSource
    var anchor: TimelineAnchor?
    var epoch: Int?
    var status: String?
    var data: TimelineEventData?

    init(id: String, seq: Int, ts: Double, kind: String, source: TimelineSource,
         anchor: TimelineAnchor? = nil, epoch: Int? = nil, status: String? = nil, data: TimelineEventData? = nil) {
        self.id = id
        self.seq = seq
        self.ts = ts
        self.kind = kind
        self.source = source
        self.anchor = anchor
        self.epoch = epoch
        self.status = status
        self.data = data
    }

    init?(json: JSONValue) {
        guard let id = json["id"]?.string, !id.isEmpty,
              let seq = json["seq"]?.int, seq > 0,
              let ts = json["ts"]?.double, ts >= 0,
              let kind = json["kind"]?.string, !kind.isEmpty,
              let source = TimelineSource(json: json["source"]) else { return nil }
        self.id = id
        self.seq = seq
        self.ts = ts
        self.kind = kind
        self.source = source
        self.anchor = TimelineAnchor(json: json["anchor"])
        self.epoch = json["epoch"]?.int
        self.status = json["status"]?.string
        self.data = TimelineEventData(json: json["data"])
    }

    var date: Date { Date(timeIntervalSince1970: ts / 1000) }
}

struct TimelinePreview: Hashable, Sendable {
    var role: String
    var textExcerpt: String

    init(role: String, textExcerpt: String) {
        self.role = role
        self.textExcerpt = textExcerpt
    }

    init?(json: JSONValue) {
        guard let role = json["role"]?.string, let excerpt = json["textExcerpt"]?.string else { return nil }
        self.role = role
        self.textExcerpt = excerpt
    }
}

// MARK: - Categories & presentation (timelinePresentation.ts)

enum TimelineCategory: String, CaseIterable, Hashable, Sendable {
    case prompts, agent, goals, subagents, context, errors

    var label: String {
        switch self {
        case .prompts: "Prompts"
        case .agent: "Agent"
        case .goals: "Goals"
        case .subagents: "Subagents"
        case .context: "Context"
        case .errors: "Errors"
        }
    }
}

enum TimelineFilter: Hashable, Sendable, CaseIterable {
    case all
    case category(TimelineCategory)

    static let allCases: [TimelineFilter] = [.all] + TimelineCategory.allCases.map(TimelineFilter.category)

    var label: String {
        switch self {
        case .all: "All"
        case .category(let c): c.label
        }
    }

    var storageValue: String {
        switch self {
        case .all: "all"
        case .category(let c): c.rawValue
        }
    }

    init(storageValue: String) {
        if let c = TimelineCategory(rawValue: storageValue) {
            self = .category(c)
        } else {
            self = .all
        }
    }
}

struct PromptCacheBreakViewModel: Equatable, Sendable {
    var title: String
    var position: String
    var before: String
    var after: String
    var changedOptions: String?
}

enum TimelinePresentation {
    struct Entry: Equatable, Sendable {
        var label: String
        var icon: String
        var category: TimelineCategory
    }

    static let rowDigestMaxLength = 120
    static let textMaxLength = 600

    static let known: [String: Entry] = [
        "turn.user": Entry(label: "User prompt", icon: "message", category: .prompts),
        "turn.synthetic": Entry(label: "Synthetic prompt", icon: "wand.and.stars", category: .agent),
        "turn.monitor_wake": Entry(label: "Monitor wake", icon: "dot.radiowaves.left.and.right", category: .agent),
        "turn.background_wake": Entry(label: "Background work wake", icon: "tray", category: .subagents),
        "turn.delegated": Entry(label: "Delegated prompt", icon: "arrowshape.turn.up.right", category: .agent),
        "turn.completed": Entry(label: "Turn completed", icon: "checkmark.circle", category: .agent),
        "turn.interrupted": Entry(label: "Turn interrupted", icon: "pause.circle", category: .agent),
        "turn.failed": Entry(label: "Turn failed", icon: "xmark.circle", category: .errors),
        "retry.scheduled": Entry(label: "Retry scheduled", icon: "arrow.counterclockwise", category: .errors),
        "retry.abandoned": Entry(label: "Retry abandoned", icon: "nosign", category: .errors),
        "compaction.triggered": Entry(label: "Compaction started", icon: "square.3.layers.3d", category: .context),
        "compaction.completed": Entry(label: "Compaction completed", icon: "archivebox", category: .context),
        "context.reset": Entry(label: "Context reset", icon: "arrow.clockwise", category: .context),
        "history.cleared": Entry(label: "History cleared", icon: "trash", category: .context),
        "task.created": Entry(label: "Sub-agent started", icon: "checklist", category: .subagents),
        "task.progress": Entry(label: "Sub-agent update", icon: "cpu", category: .subagents),
        "task.reported": Entry(label: "Sub-agent reported", icon: "list.clipboard", category: .subagents),
        "task.failed": Entry(label: "Sub-agent failed", icon: "xmark.circle", category: .subagents),
        "task.interrupted": Entry(label: "Sub-agent interrupted", icon: "pause.circle", category: .subagents),
        "workflow.attached": Entry(label: "Workflow started", icon: "point.3.connected.trianglepath.dotted", category: .subagents),
        "workflow.result": Entry(label: "Workflow finished", icon: "shippingbox", category: .subagents),
        "heartbeat.configured": Entry(label: "Heartbeat configured", icon: "timer", category: .goals),
        "heartbeat.dispatched": Entry(label: "Heartbeat dispatched", icon: "waveform.path.ecg", category: .goals),
        "heartbeat.skipped": Entry(label: "Heartbeat skipped", icon: "waveform", category: .goals),
        "goal.set": Entry(label: "Goal set", icon: "target", category: .goals),
        "goal.completed": Entry(label: "Goal completed", icon: "checkmark.circle", category: .goals),
        "goal.budget_limited": Entry(label: "Goal budget limited", icon: "pause.circle", category: .goals),
        "goal.continuation_dispatched": Entry(label: "Goal continuation dispatched", icon: "paperplane", category: .goals),
        "settings.changed": Entry(label: "Settings changed", icon: "slider.horizontal.3", category: .context),
        "agent.event": Entry(label: "Agent event", icon: "sparkles", category: .agent),
        "agent.plan_proposed": Entry(label: "Plan proposed", icon: "map", category: .agent),
        "agent.notified": Entry(label: "Notification sent", icon: "bell", category: .agent),
        "cache.prefix_break": Entry(label: "Prompt cache prefix break", icon: "link.badge.plus", category: .context),
        "cache.cold_start": Entry(label: "Prompt cache cold start", icon: "snowflake", category: .context),
    ]

    static let machineryKinds: Set<String> = [
        "turn.monitor_wake",
        "turn.background_wake",
        "turn.synthetic",
        "goal.continuation_dispatched",
        "heartbeat.dispatched",
        "heartbeat.skipped",
    ]

    static let boundaryKinds: Set<String> = [
        "compaction.triggered",
        "compaction.completed",
        "context.reset",
        "history.cleared",
    ]

    static let turnEndKind = "turn.completed"

    static let absorbedRuleKinds: Set<String> = [
        turnEndKind,
        "compaction.triggered",
        "compaction.completed",
    ]

    static func isRuleKind(_ kind: String) -> Bool {
        kind == turnEndKind || boundaryKinds.contains(kind)
    }

    static func isMachineryKind(_ kind: String) -> Bool {
        machineryKinds.contains(kind)
    }

    static func agentCategoryIcon(_ category: String?) -> String? {
        switch category {
        case "milestone": "flag"
        case "decision": "scalemass"
        case "blocker": "exclamationmark.octagon"
        case "handoff": "arrow.left.arrow.right"
        case "picked_up": "shippingbox"
        default: nil
        }
    }

    private static let monitorWakeHeadings: [String] = [
        "A background bash monitor matched output.",
        "Xum restarted and background bash monitors were lost.",
        "Background bash monitor updates (including monitors lost to a Xum restart).",
        "A monitored background bash process finished.",
        "A background bash monitor failed at runtime.",
        "Background bash monitor updates (including runtime monitor failures).",
    ]

    private static let workflowResultOpening = "The workflow below has finished."

    private static let backgroundWakeOpenings: [String] = [
        "Background sub-agent task(s) have completed.",
        "Background sub-agent task(s) failed terminally and will not produce reports.",
        "Background workspace turn(s) have reached a terminal state:",
        "You have active background ",
    ]

    /// `classifyMachineTurnPromptKind` from `src/common/utils/machineTurnPrompts.ts`.
    static func classifyMachineTurnPromptKind(_ text: String) -> String? {
        let normalized = text.drop(while: \.isWhitespace)
        if monitorWakeHeadings.contains(where: { normalized.hasPrefix($0) }) { return "turn.monitor_wake" }
        if normalized.hasPrefix(workflowResultOpening) { return "workflow.result" }
        if backgroundWakeOpenings.contains(where: { normalized.hasPrefix($0) }) { return "turn.background_wake" }
        return nil
    }

    static func effectiveKind(_ event: TimelineEvent) -> String {
        guard event.kind == "turn.synthetic" else { return event.kind }
        return classifyMachineTurnPromptKind(event.data?.digest ?? "") ?? event.kind
    }

    static func presentation(for kind: String) -> Entry {
        if let entry = known[kind] { return entry }
        let words = kind.replacingOccurrences(of: "[._-]+", with: " ", options: .regularExpression)
        return Entry(label: capitalizeFirst(words), icon: "ellipsis.circle", category: .context)
    }

    static func title(for event: TimelineEvent) -> String {
        if let desc = promptCacheBreakView(for: event)?.title ?? event.data?.description {
            return desc
        }
        return presentation(for: effectiveKind(event)).label
    }

    static func detail(for event: TimelineEvent) -> String? {
        guard let data = event.data else { return nil }
        var parts: [String] = []
        if let title = data.title, !title.isEmpty {
            parts.append(title)
        } else if let digest = data.digest, !digest.isEmpty {
            parts.append(digest)
        }
        let modelMode = [data.model, data.mode].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        if !modelMode.isEmpty { parts.append(modelMode) }
        if let reason = data.reason, !reason.isEmpty { parts.append(reason) }
        if let durationMs = data.durationMs { parts.append(formatDurationPrecise(durationMs)) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// Matches `formatDuration(ms, "precise")` in `src/common/utils/formatDuration.ts`.
    static func formatDurationPrecise(_ ms: Double) -> String {
        guard ms.isFinite else { return "—" }
        if ms < 1000 { return "\(Int(ms.rounded(.toNearestOrAwayFromZero)))ms" }
        if ms < 10_000 {
            let tenths = (ms / 100).rounded(.toNearestOrAwayFromZero) / 10
            return String(format: "%.1fs", tenths)
        }
        if ms < 60_000 { return "\(Int((ms / 1000).rounded(.toNearestOrAwayFromZero)))s" }
        let mins = Int(floor(ms / 60_000))
        let secs = Int((ms.truncatingRemainder(dividingBy: 60_000) / 1000).rounded(.toNearestOrAwayFromZero))
        return "\(mins)m \(secs)s"
    }

    static func categories(for event: TimelineEvent) -> [TimelineCategory] {
        let category = presentation(for: effectiveKind(event)).category
        return event.status == "failed" && category != .errors ? [category, .errors] : [category]
    }

    static func promptCacheBreakView(for event: TimelineEvent) -> PromptCacheBreakViewModel? {
        guard let b = event.data?.promptCacheBreak else { return nil }
        let matched = "\(b.blockIndex.formatted()) of \(b.previousBlockCount.formatted()) blocks matched"
        let changed: String? = {
            guard let opts = b.changedOptions, !opts.isEmpty else { return nil }
            return opts.map { opt -> String in
                if opt.previous == nil && opt.next == nil { return opt.key }
                return "\(opt.key) \(formatOptionValue(opt.previous)) -> \(formatOptionValue(opt.next))"
            }.joined(separator: ", ")
        }()
        return PromptCacheBreakViewModel(
            title: "Prompt cache broke in \(b.section)",
            position: "\(capitalizeFirst(b.boundary)) boundary · \(matched)",
            before: describeCacheBlock(b.previous),
            after: describeCacheBlock(b.next),
            changedOptions: changed
        )
    }

    private static func describeCacheBlock(_ block: PromptCacheBlockData?) -> String {
        guard let block else { return "Request ended here" }
        return [block.role, block.type, block.toolName, "\(block.length.formatted()) chars"]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
    }

    private static func formatOptionValue(_ value: JSONValue?) -> String {
        guard let value else { return "null" }
        switch value {
        case .null: return "null"
        case .bool(let b): return b ? "true" : "false"
        case .number(let n): return n.rounded() == n ? String(Int(n)) : String(n)
        case .string(let s): return s
        case .array, .object: return value.prettyString
        }
    }

    static func capitalizeFirst(_ s: String) -> String {
        guard let first = s.first else { return s }
        return first.uppercased() + s.dropFirst()
    }

    static func formatTime(_ ts: Double) -> String {
        Date(timeIntervalSince1970: ts / 1000).formatted(date: .omitted, time: .shortened)
    }

    static func dayLabel(for ts: Double, now: Date = Date(), calendar: Calendar = .current) -> String {
        let date = Date(timeIntervalSince1970: ts / 1000)
        let startOfToday = calendar.startOfDay(for: now)
        let startOfDate = calendar.startOfDay(for: date)
        let days = calendar.dateComponents([.day], from: startOfDate, to: startOfToday).day ?? 0
        if days == 0 { return "Today" }
        if days == 1 { return "Yesterday" }
        return date.formatted(.dateTime.month(.abbreviated).day().year())
    }

    /// Preview dedupe helpers matching `stripTruncationSuffix` and `excerptCovers` in TimelinePanel.tsx.
    /// Uses UTF-16 code unit counts to match JavaScript's `String.prototype.length` / `slice`.
    static func excerptCovers(_ excerpt: String, _ text: String?) -> Bool {
        guard let text, !text.isEmpty else { return false }
        let utf16Len = text.utf16.count
        let truncated = text.hasSuffix("...") && (utf16Len == rowDigestMaxLength || utf16Len == textMaxLength)
        let prefix = truncated ? String(text.dropLast(3)) : text
        return excerpt.hasPrefix(prefix)
    }
}

// MARK: - Feed merging, deduplication, grouping, collapsing (WorkspaceStore.ts & TimelinePanel.tsx)

struct TimelineDayGroup: Identifiable, Equatable, Sendable {
    var key: String
    var label: String
    var events: [TimelineEvent]
    var id: String { key }
}

struct TimelineCollapsedRun: Identifiable, Equatable, Sendable {
    var key: String
    var kind: String
    var events: [TimelineEvent]
    var id: String { key }

    var countedEvents: [TimelineEvent] {
        events.filter { !TimelinePresentation.isRuleKind(TimelinePresentation.effectiveKind($0)) }
    }

    var countedCount: Int { countedEvents.count }

    var label: String {
        let kinds = Set(countedEvents.map(TimelinePresentation.effectiveKind))
        return kinds.count > 1 ? "automatic" : TimelinePresentation.presentation(for: kind).label
    }
}

enum TimelineDayItem: Identifiable, Equatable, Sendable {
    case event(TimelineEvent)
    case collapsed(TimelineCollapsedRun)

    var id: String {
        switch self {
        case .event(let e): e.id
        case .collapsed(let r): r.key
        }
    }
}

enum TimelineFeed {
    private static let taskLifecycleKinds: Set<String> = [
        "task.created", "task.progress", "task.reported", "task.failed", "task.interrupted",
    ]

    /// `mergeTimelineEvents` from WorkspaceStore.ts: newest-first by `seq`, deduplicating by `id`.
    static func merge(preferred: [TimelineEvent], fallback: [TimelineEvent]) -> [TimelineEvent] {
        if preferred.isEmpty { return fallback }
        let orderedPreferred = isStrictlyDescending(preferred) ? preferred : preferred.sorted { $0.seq > $1.seq }
        if fallback.isEmpty { return orderedPreferred }

        if let preferredOldest = orderedPreferred.last, let fallbackNewest = fallback.first,
           preferredOldest.seq > fallbackNewest.seq {
            return orderedPreferred + fallback
        }
        if let fallbackOldest = fallback.last, let preferredNewest = orderedPreferred.first,
           fallbackOldest.seq > preferredNewest.seq {
            return fallback + orderedPreferred
        }

        let preferredIds = Set(orderedPreferred.map(\.id))
        return (orderedPreferred + fallback.filter { !preferredIds.contains($0.id) }).sorted { $0.seq > $1.seq }
    }

    private static func isStrictlyDescending(_ events: [TimelineEvent]) -> Bool {
        guard events.count > 1 else { return true }
        for i in 1..<events.count where events[i - 1].seq <= events[i].seq { return false }
        return true
    }

    private static func isSubagentFallbackTitle(_ title: String) -> Bool {
        title.range(of: #"^Subagent \(.+\) (?:update|report)$"#, options: .regularExpression) != nil
    }

    /// Matches JS `truncateTimelineRowDigest` (`src/common/orpc/schemas/timeline.ts`):
    /// normalizes whitespace, measures length in UTF-16 code units, and slices at `maxLength - 3`
    /// UTF-16 code units (converting via NSString so a slice boundary inside a surrogate pair
    /// matches JavaScript's exact UTF-16 `slice`, and falls back safely to Swift String).
    private static func truncateRowDigest(_ value: String) -> String {
        let normalized = value.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let ns = normalized as NSString
        guard ns.length > TimelinePresentation.rowDigestMaxLength else { return normalized }
        return ns.substring(to: TimelinePresentation.rowDigestMaxLength - 3) + "..."
    }

    private static func taskRowContentKey(_ event: TimelineEvent) -> String {
        let rawTitle = event.data?.title
        let canonicalTitle: String = {
            guard let t = rawTitle, !isSubagentFallbackTitle(t) else { return "" }
            return t
        }()
        let canonicalDigest = event.data?.digest.map(truncateRowDigest) ?? ""
        return "\(canonicalTitle)\u{0000}\(canonicalDigest)"
    }

    /// `dropSupersededTaskRows` from TimelinePanel.tsx.
    static func dropSupersededTaskRows(_ newestFirst: [TimelineEvent]) -> [TimelineEvent] {
        var startAnchors: [String: TimelineAnchor] = [:]
        for event in newestFirst {
            if let anchor = event.anchor, let taskId = anchor.taskId,
               TimelinePresentation.effectiveKind(event) == "task.created",
               anchor.hasTranscriptTarget {
                startAnchors[taskId] = anchor
            }
        }

        var supersededTaskIds: Set<String> = []
        var newerRowKeys: Set<String> = []
        var result: [TimelineEvent] = []
        for event in newestFirst {
            guard let taskId = event.anchor?.taskId else {
                result.append(event)
                continue
            }
            let kind = TimelinePresentation.effectiveKind(event)
            if kind == "task.created" && supersededTaskIds.contains(taskId) { continue }
            let contentKey = "\(taskId):\(taskRowContentKey(event))"
            if kind == "task.progress" && newerRowKeys.contains(contentKey) { continue }
            if taskLifecycleKinds.contains(kind) {
                supersededTaskIds.insert(taskId)
                newerRowKeys.insert(contentKey)
                if kind != "task.created", let start = startAnchors[taskId], event.anchor?.hasTranscriptTarget != true {
                    var patched = event
                    var anchor = event.anchor ?? TimelineAnchor()
                    if let seq = start.historySequence { anchor.historySequence = seq }
                    if let mid = start.messageId { anchor.messageId = mid }
                    if let tcid = start.toolCallId { anchor.toolCallId = tcid }
                    patched.anchor = anchor
                    result.append(patched)
                    continue
                }
            }
            result.append(event)
        }
        return result
    }

    static func groupEventsByDay(_ newestFirst: [TimelineEvent], now: Date = Date(), calendar: Calendar = .current) -> [TimelineDayGroup] {
        var keys: [String] = []
        var groups: [String: TimelineDayGroup] = [:]
        for event in newestFirst {
            let comps = calendar.dateComponents([.year, .month, .day], from: event.date)
            let key = "\(comps.year ?? 0)-\(comps.month ?? 0)-\(comps.day ?? 0)"
            if groups[key] != nil {
                groups[key]?.events.append(event)
            } else {
                keys.append(key)
                groups[key] = TimelineDayGroup(key: key, label: TimelinePresentation.dayLabel(for: event.ts, now: now, calendar: calendar), events: [event])
            }
        }
        return keys.compactMap { groups[$0] }
    }

    private static func isRedundantAbandonedRetry(_ event: TimelineEvent, next: TimelineEvent?) -> Bool {
        TimelinePresentation.effectiveKind(event) == "retry.abandoned"
            && event.data?.reason == "aborted"
            && next.map { TimelinePresentation.effectiveKind($0) == "turn.interrupted" } == true
    }

    private static func dominantMachineryKind(_ run: [TimelineEvent]) -> String {
        var counts: [String: Int] = [:]
        var dominant = TimelinePresentation.effectiveKind(run[0])
        for event in run {
            let kind = TimelinePresentation.effectiveKind(event)
            guard TimelinePresentation.isMachineryKind(kind) else { continue }
            let count = (counts[kind] ?? 0) + 1
            counts[kind] = count
            if count > (counts[dominant] ?? 0) { dominant = kind }
        }
        return dominant
    }

    /// `collapseConsecutiveEvents` from TimelinePanel.tsx.
    static func collapseConsecutiveEvents(_ newestFirst: [TimelineEvent]) -> [TimelineDayItem] {
        let chronological = Array(newestFirst.reversed())
        var events: [TimelineEvent] = []
        for (i, event) in chronological.enumerated() {
            let next = i + 1 < chronological.count ? chronological[i + 1] : nil
            if !isRedundantAbandonedRetry(event, next: next) {
                events.append(event)
            }
        }

        var items: [TimelineDayItem] = []
        var index = 0
        while index < events.count {
            let event = events[index]
            let kind = TimelinePresentation.effectiveKind(event)

            if TimelinePresentation.isMachineryKind(kind) {
                var run = [event]
                var machineryCount = 1
                var end = index + 1
                while end < events.count {
                    let nextKind = TimelinePresentation.effectiveKind(events[end])
                    if TimelinePresentation.isMachineryKind(nextKind) {
                        machineryCount += 1
                    } else if !TimelinePresentation.absorbedRuleKinds.contains(nextKind) {
                        break
                    }
                    run.append(events[end])
                    end += 1
                }
                if machineryCount >= 2 {
                    items.append(.collapsed(TimelineCollapsedRun(
                        key: "\(event.id):machinery",
                        kind: dominantMachineryKind(run),
                        events: run.reversed()
                    )))
                } else {
                    items.append(contentsOf: run.map(TimelineDayItem.event))
                }
                index = end
                continue
            }

            if TimelinePresentation.isRuleKind(kind) {
                items.append(.event(event))
                index += 1
                continue
            }

            var end = index + 1
            while end < events.count && TimelinePresentation.effectiveKind(events[end]) == kind {
                end += 1
            }
            let run = Array(events[index..<end])
            if run.count >= 3 {
                items.append(.collapsed(TimelineCollapsedRun(
                    key: "\(event.id):\(kind)",
                    kind: kind,
                    events: run.reversed()
                )))
            } else {
                items.append(contentsOf: run.map(TimelineDayItem.event))
            }
            index = end
        }

        return items.reversed()
    }
}
