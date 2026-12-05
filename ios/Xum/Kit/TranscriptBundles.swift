import Foundation

/// `appearance.transcriptDensity` (storage.ts TRANSCRIPT_DENSITIES). It changes only bundling.
enum TranscriptDensity: String, Hashable, Sendable {
    case normal, hyper

    init(preference: String?) {
        self = preference.flatMap(TranscriptDensity.init(rawValue:)) ?? .normal
    }
}

/// A steps card's rows, with each run of two or more `task_await` polls as one bundle
/// (computeOperationalBundleInfos with taskAwaitPollsOnly).
enum StepSegment: Identifiable, Equatable {
    case tool(ToolCall)
    case polls(TaskAwaitPolls)

    var id: String {
        switch self {
        case .tool(let t): t.id
        case .polls(let p): "polls-" + (p.tools.first?.id ?? "")
        }
    }

    static func of(_ tools: [ToolCall]) -> [StepSegment] {
        var out: [StepSegment] = []
        var run: [ToolCall] = []
        func flush() {
            if run.count >= 2 { out.append(.polls(TaskAwaitPolls(tools: run))) } else { out += run.map(StepSegment.tool) }
            run = []
        }
        for t in tools {
            if t.name == "task_await" { run.append(t) } else { flush(); out.append(.tool(t)) }
        }
        flush()
        return out
    }
}

/// summarizeOperationalBundle for a run of task_await calls.
struct TaskAwaitPolls: Equatable {
    enum Tone: Equatable { case danger, interrupted }

    let tools: [ToolCall]

    var isActive: Bool { tools.contains { $0.state == .running } }

    var tone: Tone? {
        if tools.contains(where: Self.failed) { return .danger }
        if tools.contains(where: Self.interrupted) { return .interrupted }
        return nil
    }

    /// A poll that failed or was interrupted stays open: it cannot be collapsed.
    var alwaysExpanded: Bool { tone != nil }

    var title: String {
        switch tone {
        case .danger: return "Task wait needs attention"
        case .interrupted: return "Task wait interrupted"
        case nil: return isActive ? "Waiting for tasks · \(tools.count) checks" : "Checked task status \(tools.count) times"
        }
    }

    var details: String? { tone == nil ? nil : "\(tools.count) checks" }

    private static func results(_ t: ToolCall) -> [JSONValue] {
        (unwrap(t.output)?["results"]?.array ?? []).filter { $0.object != nil }
    }

    private static func unwrap(_ v: JSONValue?) -> JSONValue? {
        if v?["type"]?.string == "json", let inner = v?["value"] { return inner }
        return v
    }

    private static func interruptedEntry(_ e: JSONValue) -> Bool {
        let status = e["status"]?.string
        if status == "interrupted" { return true }
        return status == "error" && e["error"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "interrupted"
    }

    private static func failed(_ t: ToolCall) -> Bool {
        if t.state == .failed || unwrap(t.output)?["success"]?.bool == false { return true }
        return results(t).contains { e in
            !interruptedEntry(e) && ["error", "invalid_scope", "not_found"].contains(e["status"]?.string ?? "")
        }
    }

    private static func interrupted(_ t: ToolCall) -> Bool {
        t.state == .interrupted || results(t).contains(where: interruptedEntry)
    }
}

/// Hyper density's work bundle for one assistant message (computeWorkBundleInfos): its
/// reasoning, tools and interim text up to the final reply fold into one "Worked for X" row.
struct WorkBundle: Equatable {
    /// One element of the message body; anything not text (reasoning, a steps card, a plan,
    /// answered questions) is work.
    struct Element: Equatable {
        let id: String
        let isText: Bool
    }

    enum State: Equatable {
        case active
        /// `finalIndex` is the reply that stays visible; the elements before it fold.
        case settled(finalIndex: Int)
    }

    let state: State
    let startedAt: Date?
    let duration: TimeInterval?

    /// The web settles a bundle as soon as a reply follows the work; here the bundle stays
    /// open until the message stops streaming, so the transcript does not fold mid-stream.
    static func of(_ elements: [Element], message m: ChatMessage) -> WorkBundle? {
        guard let firstWork = elements.firstIndex(where: { !$0.isText }) else { return nil }
        let start = m.startTimes.min()
        let active = m.isStreaming || m.tools.contains { $0.state == .running }
        if !active, !m.isPartial,
           let final = elements.lastIndex(where: \.isText), final > firstWork {
            var duration: TimeInterval?
            if let start, let end = m.textStartedAt[elements[final].id], end > start { duration = end.timeIntervalSince(start) }
            return WorkBundle(state: .settled(finalIndex: final), startedAt: start, duration: duration)
        }
        return active ? WorkBundle(state: .active, startedAt: start, duration: nil) : nil
    }

    var isActive: Bool { state == .active }

    /// An active bundle starts open, and so does one that folds the plan the agent stopped on
    /// (TranscriptBundles.tsx tailProposePlanWorkBundleKey).
    func defaultExpanded(_ elements: [Element], tailPlanToolId: String?) -> Bool {
        guard case .settled(let final) = state else { return true }
        return tailPlanToolId.map { id in elements[..<final].contains { $0.id == id } } ?? false
    }

    /// The elements shown under the header: all when open; folded, the final reply and what
    /// followed it (an active bundle folds everything).
    func shown(_ count: Int, expanded: Bool) -> Range<Int> {
        if expanded { return 0..<count }
        if case .settled(let final) = state { return final..<count }
        return count..<count
    }

    /// WorkBundleMessage's label; an active bundle's time is counted to `now`.
    func label(now: Date) -> String {
        if isActive {
            guard let startedAt else { return "Working..." }
            return "Working for \(Self.precise(max(0, now.timeIntervalSince(startedAt))))..."
        }
        return duration.map { "Worked for \(Self.precise($0))" } ?? "Worked"
    }

    /// formatDuration(ms, "precise").
    static func precise(_ seconds: TimeInterval) -> String {
        let ms = seconds * 1000
        if ms < 1000 { return "\(Int(ms.rounded()))ms" }
        if ms < 10_000 { return String(format: "%.1fs", ms / 1000) }
        if ms < 60_000 { return "\(Int((ms / 1000).rounded()))s" }
        let mins = Int(ms / 60_000)
        let secs = Int((ms.truncatingRemainder(dividingBy: 60_000) / 1000).rounded())
        return "\(mins)m \(secs)s"
    }
}

extension ChatMessage {
    /// When the message and each part began, where known: the bundle's clock starts at the
    /// first (replayed reasoning keeps no start time of its own).
    fileprivate var startTimes: [Date] {
        tools.compactMap(\.startedAt) + Array(textStartedAt.values) + [timestamp, reasoningStartedAt].compactMap { $0 }
    }
}
