import Foundation

/// One `workspace.stats.subscribe` snapshot (WorkspaceStatsSnapshotSchema in
/// src/common/orpc/schemas/workspaceStats.ts): the running stream, the last finished one and the
/// session totals with their per-model split.
struct WorkspaceStats: Hashable, Sendable {
    struct Active: Hashable, Sendable {
        var model: String
        var elapsedMs: Double
        var ttftMs: Double?
        var toolExecutionMs: Double
        var modelTimeMs: Double
        var streamingMs: Double
        var outputTokens: Double
        var reasoningTokens: Double
        var liveTPS: Double
        var invalid: Bool
        var anomalies: [String]
    }

    struct Completed: Hashable, Sendable {
        var model: String
        var totalDurationMs: Double
        var ttftMs: Double?
        var toolExecutionMs: Double
        var modelTimeMs: Double?
        var streamingMs: Double
        var outputTokens: Double
        var reasoningTokens: Double
        var invalid: Bool
        var anomalies: [String]
    }

    /// The session's totals, or one model's (and agent's) share of them.
    struct Totals: Hashable, Sendable {
        var totalDurationMs: Double = 0
        var totalToolExecutionMs: Double = 0
        var totalStreamingMs: Double = 0
        var totalTtftMs: Double = 0
        var ttftCount: Double = 0
        var responseCount: Int = 0
        var totalOutputTokens: Double = 0
        var totalReasoningTokens: Double = 0

        init() {}

        init(json j: JSONValue) {
            totalDurationMs = j["totalDurationMs"]?.double ?? 0
            totalToolExecutionMs = j["totalToolExecutionMs"]?.double ?? 0
            totalStreamingMs = j["totalStreamingMs"]?.double ?? 0
            totalTtftMs = j["totalTtftMs"]?.double ?? 0
            ttftCount = j["ttftCount"]?.double ?? 0
            responseCount = j["responseCount"]?.int ?? 0
            totalOutputTokens = j["totalOutputTokens"]?.double ?? 0
            totalReasoningTokens = j["totalReasoningTokens"]?.double ?? 0
        }

        mutating func add(_ o: Totals) {
            totalDurationMs += o.totalDurationMs
            totalToolExecutionMs += o.totalToolExecutionMs
            totalStreamingMs += o.totalStreamingMs
            totalTtftMs += o.totalTtftMs
            ttftCount += o.ttftCount
            responseCount += o.responseCount
            totalOutputTokens += o.totalOutputTokens
            totalReasoningTokens += o.totalReasoningTokens
        }
    }

    struct ModelEntry: Hashable, Sendable {
        var key: String
        var model: String
        var mode: String?
        var agentId: String?
        var totals: Totals
    }

    struct Session: Hashable, Sendable {
        var totals: Totals
        var byModel: [ModelEntry]
    }

    var active: Active?
    var lastRequest: Completed?
    var session: Session?

    init(json j: JSONValue) {
        if let a = j["active"], !a.isNull {
            active = Active(model: a["model"]?.string ?? "", elapsedMs: a["elapsedMs"]?.double ?? 0, ttftMs: a["ttftMs"]?.double,
                            toolExecutionMs: a["toolExecutionMs"]?.double ?? 0, modelTimeMs: a["modelTimeMs"]?.double ?? 0,
                            streamingMs: a["streamingMs"]?.double ?? 0, outputTokens: a["outputTokens"]?.double ?? 0,
                            reasoningTokens: a["reasoningTokens"]?.double ?? 0, liveTPS: a["liveTPS"]?.double ?? 0,
                            invalid: a["invalid"]?.bool == true, anomalies: (a["anomalies"]?.array ?? []).compactMap(\.string))
        }
        if let r = j["lastRequest"], !r.isNull {
            lastRequest = Completed(model: r["model"]?.string ?? "", totalDurationMs: r["totalDurationMs"]?.double ?? 0,
                                    ttftMs: r["ttftMs"]?.double, toolExecutionMs: r["toolExecutionMs"]?.double ?? 0,
                                    modelTimeMs: r["modelTimeMs"]?.double, streamingMs: r["streamingMs"]?.double ?? 0,
                                    outputTokens: r["outputTokens"]?.double ?? 0, reasoningTokens: r["reasoningTokens"]?.double ?? 0,
                                    invalid: r["invalid"]?.bool == true, anomalies: (r["anomalies"]?.array ?? []).compactMap(\.string))
        }
        if let s = j["session"], !s.isNull {
            let entries = (s["byModel"]?.object ?? [:]).map { key, e in
                ModelEntry(key: key, model: e["model"]?.string ?? key, mode: e["mode"]?.string, agentId: e["agentId"]?.string,
                           totals: Totals(json: e))
            }
            session = Session(totals: Totals(json: s), byModel: entries.sorted { $0.key < $1.key })
        }
    }

    /// useStatsData's hasAnyData: what decides between the panels and their empty states.
    var hasAnyData: Bool { active != nil || lastRequest != nil || (session?.totals.responseCount ?? 0) > 0 }
}

/// The web's `statsTabViewMode` (UsageViewMode).
enum StatsViewMode: String, CaseIterable, Sendable {
    case session
    case lastRequest = "last-request"

    var label: String { self == .session ? "Session" : "Last Request" }
}

/// What TimingPanel (src/browser/features/RightSidebar/StatsTab.tsx) shows for one view.
struct TimingSummary: Equatable, Sendable {
    enum Kind: Sendable { case ttft, model, tools }

    struct Part: Equatable, Sendable {
        var kind: Kind
        var label: String
        var durationMs: Double?
        /// The running stream has no first token yet.
        var waiting: Bool
        var percent: Int
    }

    var totalMs: Double
    var isActive: Bool
    /// The bar's widths, in percent of the total.
    var ttftPercent: Int
    var modelPercent: Int
    var toolsPercent: Int
    var parts: [Part]
    /// Shown only when above zero.
    var averageTPS: Double?
    /// The session line (responses, output and thinking tokens); nil outside the session view or
    /// before a response.
    var responses: Int?
    var outputTokens: Double
    var reasoningTokens: Double
    /// The last request's timing anomalies when the backend flagged it invalid.
    var anomalies: [String]?

    /// nil when the web shows "No timing data yet."
    init?(_ stats: WorkspaceStats?, mode: StatsViewMode) {
        guard let stats, stats.hasAnyData else { return nil }
        let active = stats.active, session = stats.session?.totals, last = stats.lastRequest
        let sessionMode = mode == .session

        let sessionTotal = (session?.totalDurationMs ?? 0) + (active?.elapsedMs ?? 0)
        let sessionTools = (session?.totalToolExecutionMs ?? 0) + (active?.toolExecutionMs ?? 0)
        let sessionModel = max(0, sessionTotal - sessionTools)
        let sessionStreaming = (session?.totalStreamingMs ?? 0) + (active?.streamingMs ?? 0)
        let sessionAvgTtft = StatsMath.averageTtft(session?.totalTtftMs ?? 0, session?.ttftCount ?? 0)
        let sessionTtftForBar = (session?.totalTtftMs ?? 0) + (active?.ttftMs ?? 0)

        let lastTotal = active?.elapsedMs ?? last?.totalDurationMs ?? 0
        let lastTools = active?.toolExecutionMs ?? last?.toolExecutionMs ?? 0
        let lastModel = active?.modelTimeMs ?? last?.modelTimeMs ?? max(0, lastTotal - lastTools)
        let lastStreaming = active?.streamingMs ?? last?.streamingMs ?? 0
        let lastTtft = active != nil ? active?.ttftMs : last?.ttftMs

        totalMs = sessionMode ? sessionTotal : lastTotal
        let tools = sessionMode ? sessionTools : lastTools
        let modelTime = sessionMode ? sessionModel : lastModel
        let streaming = sessionMode ? sessionStreaming : lastStreaming
        let ttft = sessionMode ? sessionAvgTtft : lastTtft
        let ttftForBar = sessionMode ? sessionTtftForBar : (lastTtft ?? 0)
        isActive = active != nil
        let waiting = !sessionMode && active != nil && active?.ttftMs == nil

        let p = StatsMath.timingPercentages(total: totalMs, ttft: ttftForBar, model: streaming, tools: tools)
        (ttftPercent, modelPercent, toolsPercent) = p

        outputTokens = sessionMode ? session?.totalOutputTokens ?? 0 : active?.outputTokens ?? last?.outputTokens ?? 0
        reasoningTokens = sessionMode ? session?.totalReasoningTokens ?? 0 : active?.reasoningTokens ?? last?.reasoningTokens ?? 0
        let tps = StatsMath.averageTPS(streamingMs: streaming, modelTimeMs: modelTime, tokens: outputTokens + reasoningTokens,
                                       liveTPS: sessionMode ? nil : active?.liveTPS)
        averageTPS = tps.flatMap { $0 > 0 ? $0 : nil }

        var parts: [Part] = []
        if ttft != nil || waiting {
            parts.append(Part(kind: .ttft, label: sessionMode ? "Avg. Time to First Token" : "Time to First Token",
                              durationMs: ttft, waiting: waiting, percent: p.ttft))
        }
        parts.append(Part(kind: .model, label: "Model Time", durationMs: streaming, waiting: false, percent: p.model))
        if tools > 0 { parts.append(Part(kind: .tools, label: "Tool Execution", durationMs: tools, waiting: false, percent: p.tools)) }
        self.parts = parts

        responses = sessionMode ? session.flatMap { $0.responseCount > 0 ? $0.responseCount : nil } : nil
        let lastInvalid: [String]? = if let active { active.invalid ? active.anomalies : nil } else { last?.invalid == true ? last?.anomalies : nil }
        anomalies = sessionMode ? nil : lastInvalid
    }
}

/// One row of ModelBreakdownPanel.
struct ModelStatsRow: Equatable, Identifiable, Sendable {
    var id: String
    var model: String
    /// The agent (else the mode) of a split row.
    var split: String?
    var totalMs: Double
    var responses: Int
    var averageTtftMs: Double?
    /// Shown only when above zero.
    var tokensPerSecond: Double?

    /// formatModelBreakdownLabel, with the model's display name.
    var label: String { split.map { "\(ModelName.display(model)) (\($0))" } ?? ModelName.display(model) }
}

enum ModelStats {
    /// Whether any entry has an agent or mode, which offers the split switch.
    static func hasSplit(_ session: WorkspaceStats.Session) -> Bool {
        session.byModel.contains { $0.agentId != nil || $0.mode != nil }
    }

    /// The rows, longest first: one per model, or one per model and agent when split.
    static func rows(_ session: WorkspaceStats.Session, split: Bool) -> [ModelStatsRow] {
        var entries: [(key: String, model: String, split: String?, totals: WorkspaceStats.Totals)]
        if split && hasSplit(session) {
            entries = session.byModel.map { ($0.key, $0.model, $0.agentId ?? $0.mode, $0.totals) }
        } else {
            entries = []
            for e in session.byModel {
                if let i = entries.firstIndex(where: { $0.model == e.model }) { entries[i].totals.add(e.totals) } else {
                    entries.append((e.model, e.model, nil, e.totals))
                }
            }
        }
        return entries.map { e in
            let t = e.totals
            let tps = StatsMath.averageTPS(streamingMs: t.totalStreamingMs, modelTimeMs: max(0, t.totalDurationMs - t.totalToolExecutionMs),
                                           tokens: t.totalOutputTokens + t.totalReasoningTokens, liveTPS: nil)
            return ModelStatsRow(id: e.key, model: e.model, split: e.split, totalMs: t.totalDurationMs, responses: t.responseCount,
                                 averageTtftMs: StatsMath.averageTtft(t.totalTtftMs, t.ttftCount), tokensPerSecond: tps.flatMap { $0 > 0 ? $0 : nil })
        }
        .sorted { $0.totalMs == $1.totalMs ? $0.id < $1.id : $0.totalMs > $1.totalMs }
    }
}

/// Ports of the web helpers the Stats panels use, so both show the same numbers.
enum StatsMath {
    /// StreamingTPSCalculator's MAX_REASONABLE_TPS.
    static let maxReasonableTPS = 500.0

    static func averageTtft(_ totalMs: Double, _ count: Double) -> Double? { count > 0 ? totalMs / count : nil }

    /// calculateAverageTPS: the live rate while streaming, else tokens over streaming time, else
    /// over model time when streaming time is missing or gives an impossible rate.
    static func averageTPS(streamingMs: Double, modelTimeMs: Double, tokens: Double, liveTPS: Double?) -> Double? {
        if let liveTPS { return liveTPS }
        if streamingMs > 0 && tokens > 0 {
            let tps = tokens / (streamingMs / 1000)
            if tps <= maxReasonableTPS { return tps }
        }
        if modelTimeMs > 0 && tokens > 0 { return tokens / (modelTimeMs / 1000) }
        return nil
    }

    /// computeTimingPercentages: whole percents of the total that add up to the rounded sum, the
    /// rounding going to the largest remainders.
    static func timingPercentages(total: Double, ttft: Double, model: Double, tools: Double) -> (ttft: Int, model: Int, tools: Int) {
        func sanitize(_ v: Double) -> Double { v.isFinite ? max(0, v) : 0 }
        let total = sanitize(total)
        guard total > 0 else { return (0, 0, 0) }
        let raw = [sanitize(ttft), sanitize(model), sanitize(tools)].map { $0 / total * 100 }
        let target = max(0, min(100, Int(jsRound(raw.reduce(0, +)))))
        var values = raw.map { Int($0.rounded(.down)) }
        let remainders = raw.indices.map { raw[$0] - Double(values[$0]) }
        let remaining = target - values.reduce(0, +)
        if remaining > 0 {
            let order = raw.indices.sorted { remainders[$0] != remainders[$1] ? remainders[$0] > remainders[$1] : $0 < $1 }
            for i in 0..<remaining { values[order[i % order.count]] += 1 }
        } else if remaining < 0 {
            let order = raw.indices.sorted { remainders[$0] != remainders[$1] ? remainders[$0] < remainders[$1] : $0 < $1 }
            var left = -remaining
            for i in order where left > 0 && values[i] > 0 {
                values[i] -= 1
                left -= 1
            }
            if left > 0, let largest = order.last { values[largest] = max(0, values[largest] - left) }
        }
        values = values.map { max(0, min(100, $0)) }
        let sum = values.reduce(0, +)
        if sum != target { values[2] = max(0, min(100, values[2] + target - sum)) }
        return (values[0], values[1], values[2])
    }

    /// formatDuration(ms, "precise"): 42ms, 3.2s, 15s, 2m 30s.
    static func duration(_ ms: Double) -> String {
        guard ms.isFinite else { return "—" }
        if ms < 1000 { return "\(Int(jsRound(ms)))ms" }
        if ms < 10_000 { return "\(fixed1(ms / 1000))s" }
        if ms < 60_000 { return "\(Int(jsRound(ms / 1000)))s" }
        let mins = Int((ms / 60_000).rounded(.down))
        let secs = Int(jsRound(ms.truncatingRemainder(dividingBy: 60_000) / 1000))
        return "\(mins)m \(secs)s"
    }

    /// The panel's formatTokens: 950, 1.2k, 93.0k.
    static func tokens(_ n: Double) -> String { n < 1000 ? "\(Int(n))" : "\(fixed1(n / 1000))k" }

    /// toFixed(0) of a rate.
    static func rate(_ tps: Double) -> String { "\(Int(jsRound(tps)))" }

    /// Math.round: halves go up.
    private static func jsRound(_ v: Double) -> Double { (v + 0.5).rounded(.down) }

    /// toFixed(1): a tie goes to the larger value.
    private static func fixed1(_ v: Double) -> String {
        let tenths = (v * 10).rounded(.toNearestOrAwayFromZero)
        return String(format: "%.1f", tenths / 10)
    }
}
