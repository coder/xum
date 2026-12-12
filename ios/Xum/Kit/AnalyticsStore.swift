import Foundation
import Observation

enum AnalyticsTimingMetric: String, Sendable {
    case ttft, duration, tps
}

/// Per-route fetch state; a failed refresh of the same filters keeps the shown data
/// (the web's stale-while-revalidate, useAnalytics.ts AsyncState).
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
/// touching the others. The web computes every range in UTC and only the spend chart follows the
/// selected zone (AnalyticsDashboard.tsx).
@MainActor @Observable
final class AnalyticsStore {
    struct ProjectOption: Equatable, Sendable {
        var path: String
        var label: String
    }

    private let client: APIClient
    /// Injected so tests pin the range boundaries; production passes the wall clock.
    private let now: Date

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
    /// what is on screen (dataKey staleness in useAnalytics.ts).
    private var lastFilterKey: String?
    private var loadRun = 0

    init(client: APIClient, now: Date = Date()) {
        self.client = client
        self.now = now
    }

    func load() async {
        loadRun += 1
        let run = loadRun
        let filterKey = "\(timeRange.rawValue)|\(projectPath ?? "")|\(utcTimeMode)|\(timingMetric.rawValue)"
        if filterKey != lastFilterKey {
            lastFilterKey = filterKey
            summary = .loading
            spend = .loading
            spendByProject = .loading
            spendByModel = .loading
            tokensByModel = .loading
            timing = .loading
            agentCost = .loading
            cacheHits = .loading
            delegation = .loading
        }

        // Every range except the spend chart's is computed in UTC (AnalyticsDashboard.tsx).
        let utcRange = AnalyticsDateRange.compute(timeRange, timeZone: "UTC", now: now)
        let zone = utcTimeMode ? "UTC" : TimeZone.current.identifier
        let spendRange = AnalyticsDateRange.compute(timeRange, timeZone: zone, now: now)
        let from = Self.wire(utcRange.from)
        let to = Self.wire(utcRange.to)
        let project = projectPath.map(JSONValue.string) ?? .null

        async let summaryCall = client.call("analytics/getSummary",
                                            ["projectPath": project, "from": from, "to": to])
        async let spendCall = client.call("analytics/getSpendOverTime", [
            "projectPath": project,
            "granularity": .string(spendRange.granularity.rawValue),
            "from": Self.wire(spendRange.from),
            "to": Self.wire(spendRange.to),
            "timeZone": .string(zone),
            "filterTimeZone": .string(spendRange.filterTimeZone),
        ])
        // The project spend route never filters by project (useAnalyticsSpendByProject).
        async let spendByProjectCall = client.call("analytics/getSpendByProject", ["from": from, "to": to])
        async let spendByModelCall = client.call("analytics/getSpendByModel",
                                                 ["projectPath": project, "from": from, "to": to])
        async let tokensByModelCall = client.call("analytics/getTokensByModel",
                                                  ["projectPath": project, "from": from, "to": to])
        async let timingCall = client.call("analytics/getTimingDistribution", [
            "metric": .string(timingMetric.rawValue),
            "projectPath": project,
            "from": from,
            "to": to,
        ])
        async let agentCostCall = client.call("analytics/getAgentCostBreakdown",
                                              ["projectPath": project, "from": from, "to": to])
        async let cacheHitsCall = client.call("analytics/getCacheHitRatioByProvider",
                                              ["projectPath": project, "from": from, "to": to])
        async let delegationCall = client.call("analytics/getDelegationSummary",
                                               ["projectPath": project, "from": from, "to": to])
        async let projectsCall = client.call("projects/list", nil)

        set(\.summary, try? await summaryCall, AnalyticsSummary.decode, "analytics summary", run)
        set(\.spend, try? await spendCall, SpendOverTimeRow.decodeList, "spend over time", run)
        set(\.spendByProject, try? await spendByProjectCall, SpendByProjectRow.decodeList, "spend by project", run)
        set(\.spendByModel, try? await spendByModelCall, SpendByModelRow.decodeList, "spend by model", run)
        set(\.tokensByModel, try? await tokensByModelCall, TokensByModelRow.decodeList, "token usage", run)
        set(\.timing, try? await timingCall, TimingDistribution.decode, "timing data", run)
        set(\.agentCost, try? await agentCostCall, AgentCostRow.decodeList, "agent cost data", run)
        set(\.cacheHits, try? await cacheHitsCall, ProviderCacheHitRow.decodeList, "provider cache hit data", run)
        set(\.delegation, try? await delegationCall, DelegationSummary.decode, "delegation data", run)
        if run == loadRun, let listed = try? await projectsCall {
            projects = Self.projects(from: listed)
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

    /// Success replaces the section; a failed or malformed answer only fails a section that was
    /// loading (a filter change), so a same-filter refresh never blanks shown data.
    private func set<T: Equatable>(_ keyPath: ReferenceWritableKeyPath<AnalyticsStore, Load<T>>,
                                   _ raw: JSONValue?, _ decode: (JSONValue?) -> T?, _ label: String, _ run: Int) {
        guard run == loadRun else { return }
        if let raw, let value = decode(raw) {
            self[keyPath: keyPath] = .loaded(value)
            return
        }
        guard self[keyPath: keyPath].isLoading else { return }
        let reason = raw == nil ? "the request failed." : "the server sent an unexpected payload."
        self[keyPath: keyPath] = .failed("Failed to load \(label): \(reason)")
    }
}