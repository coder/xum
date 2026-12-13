import Foundation
import Observation

enum AnalyticsTimingMetric: String, Sendable {
    case ttft, duration, tps
}

/// Per-route fetch state; a failed refresh of the same filters keeps the shown data
/// (the web's stale-while-revalidate, useAnalytics.ts AsyncState).
/// One route's outcome: the decoded-ready raw answer, or the error the client threw.
private struct Answer {
    var raw: JSONValue?
    var error: APIError?

    init(raw: JSONValue? = nil, error: APIError? = nil) {
        self.raw = raw
        self.error = error
    }
}

enum Load<T: Equatable>: Equatable {
    case loading
    case loaded(T)
    case failed(String)

    var value: T? {
        if case .loaded(let value) = self { return value }
        return nil
    }

    var failedMessage: String? {
        if case .failed(let message) = self { return message }
        return nil
    }

    var isLoading: Bool {
        if case .loading = self { return true }
        return false
    }
}

/// The analytics dashboard's store: fires every analytics route with the web's exact payloads
/// (useAnalytics.ts), decodes each answer into its section, and keeps one section's failure from
/// touching the others. A failed reload shows the error in place of the data (the web's
/// SummaryCards/SpendChart render `error` instead), except a lost connection, which keeps what is
/// on screen. The web computes every range in UTC and only the spend chart follows the selected
/// zone (AnalyticsDashboard.tsx).
@MainActor @Observable
final class AnalyticsStore {
    struct ProjectOption: Equatable, Sendable {
        var path: String
        var label: String
    }

    private let client: APIClient
    /// Injected clock, called once per load so a dashboard left open recomputes its ranges on
    /// every refresh instead of keeping the init-time date; production passes the wall clock.
    private let now: () -> Date

    var timeRange: AnalyticsTimeRange = .days30
    var projectPath: String?
    var utcTimeMode = false
    var timingMetric: AnalyticsTimingMetric = .duration

    private(set) var summary: Load<AnalyticsSummary> = .loading
    private(set) var spend: Load<[SpendOverTimeRow]> = .loading
    private(set) var spendByProject: Load<[SpendByProjectRow]> = .loading
    private(set) var spendByModel: Load<[SpendByModelRow]> = .loading
    private(set) var tokensByModel: Load<[TokensByModelRow]> = .loading
    private(set) var timing: Load<TimingDistribution> = .loading
    private(set) var agentCost: Load<[AgentCostRow]> = .loading
    private(set) var cacheHits: Load<[ProviderCacheHitRow]> = .loading
    private(set) var delegation: Load<DelegationSummary> = .loading
    private(set) var projects: [ProjectOption] = []

    /// Only a changed filter resets the sections to loading; a reload of the same filters keeps
    /// what is on screen (dataKey staleness in useAnalytics.ts). The timing metric is tracked
    /// separately: only the timing hook takes the metric (useAnalyticsTimingDistribution).
    private var lastFilterKey: String?
    private var lastMetric: AnalyticsTimingMetric?
    private var loadRun = 0

    init(client: APIClient, now: @escaping () -> Date = Date.init) {
        self.client = client
        self.now = now
    }

    func load() async {
        loadRun += 1
        let run = loadRun
        let now = now()
        let filterKey = "\(timeRange.rawValue)|\(projectPath ?? "")|\(utcTimeMode)"
        let filterChanged = filterKey != lastFilterKey
        let metricChanged = !filterChanged && timingMetric != lastMetric
        lastFilterKey = filterKey
        lastMetric = timingMetric
        if filterChanged {
            summary = .loading
            spend = .loading
            spendByProject = .loading
            spendByModel = .loading
            tokensByModel = .loading
            timing = .loading
            agentCost = .loading
            cacheHits = .loading
            delegation = .loading
        } else if metricChanged {
            timing = .loading
        }

        // Every range except the spend chart's is computed in UTC (AnalyticsDashboard.tsx).
        let utcRange = AnalyticsDateRange.compute(timeRange, timeZone: "UTC", now: now)
        let zone = utcTimeMode ? "UTC" : TimeZone.current.identifier
        let spendRange = AnalyticsDateRange.compute(timeRange, timeZone: zone, now: now)
        let from = Self.wire(utcRange.from)
        let to = Self.wire(utcRange.to)
        let project = projectPath.map(JSONValue.string) ?? .null

        if metricChanged {
            async let timingAnswer = fetch("analytics/getTimingDistribution", [
                "metric": .string(timingMetric.rawValue),
                "projectPath": project,
                "from": from,
                "to": to,
            ])
            set(\.timing, await timingAnswer, TimingDistribution.decode, "Failed to load timing distribution:", run)
            return
        }

        async let summaryAnswer = fetch("analytics/getSummary",
                                        ["projectPath": project, "from": from, "to": to])
        async let spendAnswer = fetch("analytics/getSpendOverTime", [
            "projectPath": project,
            "granularity": .string(spendRange.granularity.rawValue),
            "from": Self.wire(spendRange.from),
            "to": Self.wire(spendRange.to),
            "timeZone": .string(zone),
            "filterTimeZone": .string(spendRange.filterTimeZone),
        ])
        // The project spend route never filters by project (useAnalyticsSpendByProject).
        async let spendByProjectAnswer = fetch("analytics/getSpendByProject", ["from": from, "to": to])
        async let spendByModelAnswer = fetch("analytics/getSpendByModel",
                                             ["projectPath": project, "from": from, "to": to])
        async let tokensByModelAnswer = fetch("analytics/getTokensByModel",
                                              ["projectPath": project, "from": from, "to": to])
        async let timingAnswer = fetch("analytics/getTimingDistribution", [
            "metric": .string(timingMetric.rawValue),
            "projectPath": project,
            "from": from,
            "to": to,
        ])
        async let agentCostAnswer = fetch("analytics/getAgentCostBreakdown",
                                          ["projectPath": project, "from": from, "to": to])
        async let cacheHitsAnswer = fetch("analytics/getCacheHitRatioByProvider",
                                          ["projectPath": project, "from": from, "to": to])
        async let delegationAnswer = fetch("analytics/getDelegationSummary",
                                           ["projectPath": project, "from": from, "to": to])
        async let projectsAnswer = fetch("projects/list", nil)

        set(\.summary, await summaryAnswer, AnalyticsSummary.decode, "Failed to load analytics summary:", run)
        set(\.spend, await spendAnswer, SpendOverTimeRow.decodeList, "Failed to load chart data:", run)
        set(\.spendByProject, await spendByProjectAnswer, SpendByProjectRow.decodeList, "Failed to load project spend:", run)
        set(\.spendByModel, await spendByModelAnswer, SpendByModelRow.decodeList, "Failed to load model spend:", run)
        set(\.tokensByModel, await tokensByModelAnswer, TokensByModelRow.decodeList, "Failed to load token breakdown:", run)
        set(\.timing, await timingAnswer, TimingDistribution.decode, "Failed to load timing distribution:", run)
        set(\.agentCost, await agentCostAnswer, AgentCostRow.decodeList, "Failed to load agent breakdown:", run)
        set(\.cacheHits, await cacheHitsAnswer, ProviderCacheHitRow.decodeList, "Failed to load provider cache hit ratios:", run)
        set(\.delegation, await delegationAnswer, DelegationSummary.decode, "Failed to load delegation data:", run)
        if run == loadRun, !Task.isCancelled, let listed = await projectsAnswer.raw {
            projects = Self.projects(from: listed)
        }
    }

    private func fetch(_ procedure: String, _ body: JSONValue?) async -> Answer {
        do {
            return Answer(raw: try await client.call(procedure, body))
        } catch {
            return Answer(error: error as? APIError ?? .transport(error.localizedDescription))
        }
    }

    /// User projects for the picker: system projects drop out, labels are the last path segment,
    /// sorted like the web select (AnalyticsDashboard.tsx).
    private static func projects(from listed: JSONValue) -> [ProjectOption] {
        (listed.array ?? []).compactMap { row -> ProjectOption? in
            guard let path = row[0]?.string, row[1]?["projectKind"]?.string != "system" else { return nil }
            return ProjectOption(path: path, label: AnalyticsFormat.projectDisplayName(path))
        }
        .sorted { $0.label < $1.label }
    }

    /// ISO wire format for date bounds (z.coerce.date inputs).
    private static func wire(_ date: Date?) -> JSONValue {
        guard let date else { return .null }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyy-MM-dd'T'HH:mm:ss'Z'"
        return .string(formatter.string(from: date))
    }

    /// Success replaces the section. A failure shows the error in place of the data (the web renders
    /// `error` instead of the chart, SummaryCards.tsx), except a lost connection: APIClient wraps
    /// every URLSession failure as `.transport` and fires `onTransportFailure` (the app's offline
    /// state), the iOS stand-in for the web's connection-link loss (useAnalytics
    /// isConnectionLostError). What is on screen then stays until a later refresh; a section with
    /// nothing shown yet takes the failure copy so it is not stuck loading. A stale run or a
    /// cancelled reload never writes.
    private func set<T: Equatable>(_ keyPath: ReferenceWritableKeyPath<AnalyticsStore, Load<T>>,
                                   _ answer: Answer, _ decode: (JSONValue?) -> T?, _ prefix: String, _ run: Int) {
        guard run == loadRun, !Task.isCancelled else { return }
        if let raw = answer.raw, let value = decode(raw) {
            self[keyPath: keyPath] = .loaded(value)
            return
        }
        if let error = answer.error {
            if case .transport = error, self[keyPath: keyPath].value != nil { return }
            let reason = Self.message(error)
            self[keyPath: keyPath] = .failed("\(prefix) \(reason)")
            return
        }
        self[keyPath: keyPath] = .failed("\(prefix) the server sent an unexpected payload.")
    }

    /// The server's or the transport's own words where there are any (APIError.errorDescription:
    /// a 4xx/5xx body's `message`, a transport's text), falling back to a stable copy.
    private static func message(_ error: APIError) -> String {
        error.errorDescription ?? "the request failed."
    }
}