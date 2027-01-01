import Foundation
import Observation

enum AnalyticsTimingMetric: String, Sendable {
    case ttft, duration, tps
}

extension APIClient {
    /// One route's outcome: the raw answer, or the error the client threw.
    func answer(_ procedure: String, _ body: JSONValue? = nil) async -> Result<JSONValue, APIError> {
        do {
            return .success(try await call(procedure, body))
        } catch {
            return .failure(error as? APIError ?? .transport(error.localizedDescription))
        }
    }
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

    /// What replaces `shown` once `answer` is in. Success replaces it. A failure shows the error in
    /// place of the data (the web renders `error` instead of the chart, SummaryCards.tsx), except a
    /// lost connection, where this is nil and what is on screen stays until a later refresh:
    /// APIClient wraps every URLSession failure as `.transport` and fires `onTransportFailure` (the
    /// app's offline state), the iOS stand-in for the web's connection-link loss (useAnalytics
    /// isConnectionLostError). With nothing shown yet that failure shows too, so it is not stuck
    /// loading.
    init?(_ answer: Result<JSONValue, APIError>, over shown: Load?, _ decode: (JSONValue?) -> T?, _ prefix: String) {
        switch answer {
        case .success(let raw):
            self = decode(raw).map(Load.loaded) ?? .failed("\(prefix) the server sent an unexpected payload.")
        case .failure(let error):
            if case .transport = error, shown?.value != nil { return nil }
            self = .failed("\(prefix) \(error.localizedDescription)")
        }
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
    private var lastTimingKey: String?

    /// One unstructured request per section, kept by key: the requests outlive the view's
    /// .task(id: filters) task, so cancelling that task (a metric toggle, a superseded load)
    /// cancels only the awaiting load(), never a section's in-flight request (the web hooks run
    /// on their own effects too). A section's request restarts only when its own key changed or
    /// a fresh reload was asked for.
    private struct SectionRun {
        var key: String
        var task: Task<Void, Never>
    }

    private var runs: [String: SectionRun] = [:]

    /// The keys the web's hooks re-fetch on: a filter change invalidates every section, while a
    /// metric toggle invalidates only the timing distribution, so another section's answer still
    /// in flight must land (useAnalytics.ts).
    private var filterKey: String {
        "\(timeRange.rawValue)|\(projectPath ?? "")|\(utcTimeMode)"
    }

    private var timingKey: String {
        "\(filterKey)|\(timingMetric.rawValue)"
    }

    init(client: APIClient, now: @escaping () -> Date = Date.init) {
        self.client = client
        self.now = now
    }

    func load() async {
        let now = now()
        let filters = filterKey
        let timing = timingKey
        let filterChanged = filters != lastFilterKey
        let metricChanged = !filterChanged && timing != lastTimingKey
        lastFilterKey = filters
        lastTimingKey = timing
        if filterChanged {
            summary = .loading
            spend = .loading
            spendByProject = .loading
            spendByModel = .loading
            tokensByModel = .loading
            self.timing = .loading
            agentCost = .loading
            cacheHits = .loading
            delegation = .loading
        } else if metricChanged {
            self.timing = .loading
        }

        // Every range except the spend chart's is computed in UTC (AnalyticsDashboard.tsx).
        let utcRange = AnalyticsDateRange.compute(timeRange, timeZone: "UTC", now: now)
        let zone = utcTimeMode ? "UTC" : TimeZone.current.identifier
        let spendRange = AnalyticsDateRange.compute(timeRange, timeZone: zone, now: now)
        let from = Self.wire(utcRange.from)
        let to = Self.wire(utcRange.to)
        let project = projectPath.map(JSONValue.string) ?? .null

        let range: [String: JSONValue] = ["from": from, "to": to]
        let scoped = JSONValue.object(range.merging(["projectPath": project]) { $1 })

        // A metric toggle restarts only the timing section; the shared sections keep their
        // in-flight requests (their filters did not change, useAnalytics.ts). A filter change
        // or a same-filter refresh restarts everything.
        let restart = !metricChanged
        load(\.summary, "analytics/getSummary", scoped, restart: restart,
             AnalyticsSummary.decode, "Failed to load analytics summary:")
        load(\.spend, "analytics/getSpendOverTime", [
            "projectPath": project,
            "granularity": .string(spendRange.granularity.rawValue),
            "from": Self.wire(spendRange.from),
            "to": Self.wire(spendRange.to),
            "timeZone": .string(zone),
            "filterTimeZone": .string(spendRange.filterTimeZone),
        ], restart: restart, SpendOverTimeRow.decodeList, "Failed to load chart data:")
        // The project spend route never filters by project (useAnalyticsSpendByProject).
        load(\.spendByProject, "analytics/getSpendByProject", .object(range), restart: restart,
             SpendByProjectRow.decodeList, "Failed to load project spend:")
        load(\.spendByModel, "analytics/getSpendByModel", scoped, restart: restart,
             SpendByModelRow.decodeList, "Failed to load model spend:")
        load(\.tokensByModel, "analytics/getTokensByModel", scoped, restart: restart,
             TokensByModelRow.decodeList, "Failed to load token breakdown:")
        load(\.timing, "analytics/getTimingDistribution", [
            "metric": .string(timingMetric.rawValue),
            "projectPath": project,
            "from": from,
            "to": to,
        ], key: \.timingKey, restart: true, TimingDistribution.decode, "Failed to load timing distribution:")
        load(\.agentCost, "analytics/getAgentCostBreakdown", scoped, restart: restart,
             AgentCostRow.decodeList, "Failed to load agent breakdown:")
        load(\.cacheHits, "analytics/getCacheHitRatioByProvider", scoped, restart: restart,
             ProviderCacheHitRow.decodeList, "Failed to load provider cache hit ratios:")
        load(\.delegation, "analytics/getDelegationSummary", scoped, restart: restart,
             DelegationSummary.decode, "Failed to load delegation data:")
        run("projects/list", key: filters, restart: restart) { await self.loadProjects() }

        // The refreshable pull and the .task(id:) rebuild both wait for the current requests;
        // cancelling this await never cancels the requests themselves.
        for section in runs.values.sorted(by: { $0.key < $1.key }) {
            await section.task.value
        }
    }

    /// Starts or keeps a section's request. A kept run is one whose key still matches and that
    /// was not asked to restart; otherwise the old request is cancelled and replaced.
    private func run(_ route: String, key: String, restart: Bool, _ work: @escaping () async -> Void) {
        if !restart, let run = runs[route], run.key == key, !run.task.isCancelled { return }
        runs[route]?.task.cancel()
        runs[route] = SectionRun(key: key, task: Task { await work() })
    }

    /// Loads one section in a request of its own, so its answer applies as soon as it lands and one
    /// slow route cannot hold back the others (the web's independent useAnalytics fetch handlers).
    /// The answer is dropped only when the section's own key changed while the request ran (a metric
    /// toggle never strands a sibling's pending answer) or the request was cancelled.
    private func load<T: Equatable>(_ section: ReferenceWritableKeyPath<AnalyticsStore, Load<T>>, _ procedure: String,
                                    _ body: JSONValue, key: KeyPath<AnalyticsStore, String> = \.filterKey, restart: Bool,
                                    _ decode: @escaping (JSONValue?) -> T?, _ prefix: String) {
        let captured = self[keyPath: key]
        run(procedure, key: captured, restart: restart) {
            let answer = await self.client.answer(procedure, body)
            guard self[keyPath: key] == captured, !Task.isCancelled,
                  let next = Load(answer, over: self[keyPath: section], decode, prefix) else { return }
            self[keyPath: section] = next
        }
    }

    /// The picker's route carries no filter inputs, so the latest answer wins.
    private func loadProjects() async {
        guard let listed = try? await client.call("projects/list"), !Task.isCancelled else { return }
        projects = Self.projects(from: listed)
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
        date.map { .string($0.ISO8601Format()) } ?? .null
    }
}
