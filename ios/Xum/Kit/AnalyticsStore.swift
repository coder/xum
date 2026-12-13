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
        let refresh = !filterChanged && !metricChanged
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

        // A metric toggle restarts only the timing section; the shared sections keep their
        // in-flight requests (their filters did not change, useAnalytics.ts). A filter change
        // or a same-filter refresh restarts everything.
        let sharedRestart = filterChanged || refresh
        run("summary", key: filters, restart: sharedRestart) {
            await self.loadSummary(project, from, to, captured: filters)
        }
        run("spend", key: filters, restart: sharedRestart) {
            await self.loadSpendOverTime(project, spendRange: spendRange, zone: zone, captured: filters)
        }
        run("spendByProject", key: filters, restart: sharedRestart) {
            await self.loadSpendByProject(from, to, captured: filters)
        }
        run("spendByModel", key: filters, restart: sharedRestart) {
            await self.loadSpendByModel(project, from, to, captured: filters)
        }
        run("tokensByModel", key: filters, restart: sharedRestart) {
            await self.loadTokensByModel(project, from, to, captured: filters)
        }
        run("timing", key: timing, restart: true) {
            await self.loadTimingSection(project, from, to, captured: timing)
        }
        run("agentCost", key: filters, restart: sharedRestart) {
            await self.loadAgentCost(project, from, to, captured: filters)
        }
        run("cacheHits", key: filters, restart: sharedRestart) {
            await self.loadCacheHits(project, from, to, captured: filters)
        }
        run("delegation", key: filters, restart: sharedRestart) {
            await self.loadDelegation(project, from, to, captured: filters)
        }
        run("projects", key: filters, restart: sharedRestart) {
            await self.loadProjects()
        }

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

    // One loader per route: the child tasks below call these, so each answer applies as soon as
    // it lands and one slow route cannot hold back the others (the web's independent useAnalytics
    // fetch handlers). Each answer is dropped only when its own key changed while the request
    // ran, so a metric toggle never strands a sibling's pending answer.
    private func loadSummary(_ project: JSONValue, _ from: JSONValue, _ to: JSONValue, captured: String) async {
        let answer = await fetch("analytics/getSummary", ["projectPath": project, "from": from, "to": to])
        set(\.summary, answer, current: filterKey, captured: captured,
            AnalyticsSummary.decode, "Failed to load analytics summary:")
    }

    private func loadSpendOverTime(_ project: JSONValue, spendRange: AnalyticsDateRange, zone: String,
                                   captured: String) async {
        let answer = await fetch("analytics/getSpendOverTime", [
            "projectPath": project,
            "granularity": .string(spendRange.granularity.rawValue),
            "from": Self.wire(spendRange.from),
            "to": Self.wire(spendRange.to),
            "timeZone": .string(zone),
            "filterTimeZone": .string(spendRange.filterTimeZone),
        ])
        set(\.spend, answer, current: filterKey, captured: captured,
            SpendOverTimeRow.decodeList, "Failed to load chart data:")
    }

    /// The project spend route never filters by project (useAnalyticsSpendByProject).
    private func loadSpendByProject(_ from: JSONValue, _ to: JSONValue, captured: String) async {
        let answer = await fetch("analytics/getSpendByProject", ["from": from, "to": to])
        set(\.spendByProject, answer, current: filterKey, captured: captured,
            SpendByProjectRow.decodeList, "Failed to load project spend:")
    }

    private func loadSpendByModel(_ project: JSONValue, _ from: JSONValue, _ to: JSONValue, captured: String) async {
        let answer = await fetch("analytics/getSpendByModel", ["projectPath": project, "from": from, "to": to])
        set(\.spendByModel, answer, current: filterKey, captured: captured,
            SpendByModelRow.decodeList, "Failed to load model spend:")
    }

    private func loadTokensByModel(_ project: JSONValue, _ from: JSONValue, _ to: JSONValue, captured: String) async {
        let answer = await fetch("analytics/getTokensByModel", ["projectPath": project, "from": from, "to": to])
        set(\.tokensByModel, answer, current: filterKey, captured: captured,
            TokensByModelRow.decodeList, "Failed to load token breakdown:")
    }

    private func loadTimingSection(_ project: JSONValue, _ from: JSONValue, _ to: JSONValue,
                                   captured: String) async {
        let answer = await fetch("analytics/getTimingDistribution", [
            "metric": .string(timingMetric.rawValue),
            "projectPath": project,
            "from": from,
            "to": to,
        ])
        set(\.timing, answer, current: timingKey, captured: captured,
            TimingDistribution.decode, "Failed to load timing distribution:")
    }

    private func loadAgentCost(_ project: JSONValue, _ from: JSONValue, _ to: JSONValue, captured: String) async {
        let answer = await fetch("analytics/getAgentCostBreakdown", ["projectPath": project, "from": from, "to": to])
        set(\.agentCost, answer, current: filterKey, captured: captured,
            AgentCostRow.decodeList, "Failed to load agent breakdown:")
    }

    private func loadCacheHits(_ project: JSONValue, _ from: JSONValue, _ to: JSONValue, captured: String) async {
        let answer = await fetch("analytics/getCacheHitRatioByProvider", ["projectPath": project, "from": from, "to": to])
        set(\.cacheHits, answer, current: filterKey, captured: captured,
            ProviderCacheHitRow.decodeList, "Failed to load provider cache hit ratios:")
    }

    private func loadDelegation(_ project: JSONValue, _ from: JSONValue, _ to: JSONValue, captured: String) async {
        let answer = await fetch("analytics/getDelegationSummary", ["projectPath": project, "from": from, "to": to])
        set(\.delegation, answer, current: filterKey, captured: captured,
            DelegationSummary.decode, "Failed to load delegation data:")
    }

    /// The picker's route carries no filter inputs, so the latest answer wins.
    private func loadProjects() async {
        let answer = await fetch("projects/list", nil)
        guard !Task.isCancelled, let listed = answer.raw else { return }
        projects = Self.projects(from: listed)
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
    /// Success replaces the section. A failure shows the error in place of the data (the web renders
    /// `error` instead of the chart, SummaryCards.tsx), except a lost connection: APIClient wraps
    /// every URLSession failure as `.transport` and fires `onTransportFailure` (the app's offline
    /// state), the iOS stand-in for the web's connection-link loss (useAnalytics
    /// isConnectionLostError). What is on screen then stays until a later refresh; a section with
    /// nothing shown yet takes the failure copy so it is not stuck loading. An answer whose
    /// section's key changed while the request ran, or a cancelled reload, never writes.
    private func set<T: Equatable>(_ keyPath: ReferenceWritableKeyPath<AnalyticsStore, Load<T>>,
                                   _ answer: Answer, current: String, captured: String,
                                   _ decode: (JSONValue?) -> T?, _ prefix: String) {
        guard current == captured, !Task.isCancelled else { return }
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