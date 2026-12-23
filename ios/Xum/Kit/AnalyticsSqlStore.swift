import Foundation
import Observation

/// The SQL explorer's and saved panels' store (SqlExplorer.tsx + SavedQueryPanel.tsx +
/// useSavedQueries.ts): runs raw queries, manages the saved-query list, and re-runs each panel's
/// saved SQL with the dashboard's date-range predicate substituted for its time-filter
/// placeholder. Saved-query mutations refresh the list like useSavedQueries does; a run's answer
/// is dropped when a newer run superseded it (the web's executionIdRef guard).
@MainActor @Observable
final class AnalyticsSqlStore {
    private let client: APIClient
    /// Injected clock so the date-range predicate is recomputed per run in tests.
    private let now: () -> Date

    /// The dashboard's active range, synced by AnalyticsView like AnalyticsStore's; the predicate
    /// the explorer and saved panels substitute for the placeholder comes from it.
    var timeRange: AnalyticsTimeRange = .days30

    private(set) var savedQueries: Load<[SavedQuery]> = .loading

    /// True while a run is in flight (the web's AsyncState loading, stale data kept on screen).
    private(set) var running = false
    /// The explorer's answer; nil until the first run (the web renders nothing before data).
    private(set) var query: Load<RawQueryResult>?
    /// The raw SQL the latest run used, placeholder kept, so Save-as-Panel stores a query that
    /// keeps tracking the dashboard's date range (SqlExplorer.tsx lastExecutedSql). Only updated
    /// when what is on screen came from that run: a lost connection keeps the previous result,
    /// so it must keep the SQL it answered for too (the web's data gate on Save-as-Panel).
    private(set) var lastExecutedSql: String?
    /// The failed run's message shown next to a retained older result; nil once a new run starts
    /// (the web clears `error` on every attempt).
    private(set) var runError: String?
    private(set) var saving = false
    private(set) var saveError: String?

    /// One result per saved panel, keyed by its id (the web's per-panel useAnalyticsRawQuery).
    private(set) var panelResults: [String: Load<RawQueryResult>] = [:]
    /// A panel run's failure shown next to a retained older result, keyed by panel id; cleared
    /// when that panel's next run starts (the explorer's runError, per panel).
    private(set) var panelRunErrors: [String: String] = [:]

    private var explorerExecutionID = 0
    private var panelExecutionIDs: [String: Int] = [:]
    private var savedQueriesGeneration = 0

    init(client: APIClient, now: @escaping () -> Date = Date.init) {
        self.client = client
        self.now = now
    }

    /// The predicate for the dashboard's active range: AnalyticsDashboard.tsx substitutes the
    /// UTC-computed range's bounds (only the spend chart follows the zone).
    func timeFilterPredicate() -> String {
        let range = AnalyticsDateRange.compute(timeRange, timeZone: "UTC", now: now())
        return AnalyticsTimeFilter.predicate(from: range.from, to: range.to)
    }

    // MARK: Explorer

    /// Runs the trimmed SQL with the placeholder substituted; a landed run updates
    /// lastExecutedSql (placeholder kept) so Save-as-Panel stores a query that keeps tracking
    /// the dashboard's date range, and a lost connection that keeps an older result keeps that
    /// result's SQL and surfaces the failure inline instead. An out-of-order answer never
    /// lands, and only the newest run may clear `running`: a superseded run that finishes
    /// while a newer one is still in flight must not turn the spinner off early.
    func run(_ sql: String) async {
        let normalized = sql.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return }

        explorerExecutionID += 1
        let id = explorerExecutionID
        running = true
        runError = nil
        let resolved = AnalyticsTimeFilter.substitute(normalized, timeFilterPredicate())
        let answer = await fetch("analytics/executeRawQuery", ["sql": .string(resolved)])
        guard id == explorerExecutionID else { return }
        switch apply(answer, current: query, into: { self.query = $0 }, prefix: "Failed to run query:") {
        case .shown: lastExecutedSql = normalized
        case .keptShown(let error): runError = Self.message(error)
        }
        running = false
    }

    // MARK: Saved panels

    /// A panel's saved SQL with the current range's predicate substituted.
    func resolvedSql(_ query: SavedQuery) -> String {
        AnalyticsTimeFilter.substitute(query.sql, timeFilterPredicate())
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Runs one panel's resolved SQL; keyed by the panel's id, so each panel's answer lands
    /// independently and a stale answer never displaces a newer one. A lost connection that
    /// keeps an older result surfaces per panel (panelRunErrors), like the explorer's runError.
    func runPanel(_ query: SavedQuery, resolvedSql: String) async {
        panelExecutionIDs[query.id, default: 0] += 1
        let id = panelExecutionIDs[query.id]!
        panelRunErrors[query.id] = nil
        let answer = await fetch("analytics/executeRawQuery", ["sql": .string(resolvedSql)])
        guard id == panelExecutionIDs[query.id] else { return }
        switch apply(answer, current: panelResults[query.id],
                     into: { self.panelResults[query.id] = $0 },
                     prefix: "Failed to run saved query:") {
        case .shown: break
        case .keptShown(let error): panelRunErrors[query.id] = Self.message(error)
        }
    }

    // MARK: Saved-query CRUD (useSavedQueries.ts refreshes the list after every mutation)

    func loadSavedQueries() async {
        // Overlapping loads race the refresh a mutation runs after it; an older response
        // arriving late must not overwrite the newer list (mirrors runPanel's guard, failure
        // path included).
        savedQueriesGeneration += 1
        let generation = savedQueriesGeneration
        let answer = await fetch("analytics/getSavedQueries", nil)
        guard generation == savedQueriesGeneration else { return }
        guard let raw = answer.raw else {
            if let error = answer.error {
                savedQueries = .failed("Failed to load saved queries: \(Self.message(error))")
            }
            return
        }
        savedQueries = .loaded(SavedQuery.decodeList(raw))
    }

    func save(label: String, sql: String, chartType: String?) async throws -> SavedQuery {
        saving = true
        saveError = nil
        defer { saving = false }
        var body: [String: JSONValue] = ["label": .string(label), "sql": .string(sql)]
        body["chartType"] = chartType.map(JSONValue.string) ?? .null
        do {
            let saved = try await decodeOrThrow(SavedQuery.decode,
                                                { try await client.call("analytics/saveQuery", .object(body)) },
                                                "Saving the panel failed:")
            await loadSavedQueries()
            return saved
        } catch {
            saveError = Self.message(error as? APIError ?? .transport(error.localizedDescription))
            throw error
        }
    }

    /// Mirrors the web's updateSavedQuery calls: only the provided fields travel on the wire.
    func update(_ id: String, label: String? = nil, sql: String? = nil, chartType: String? = nil) async throws {
        var body: [String: JSONValue] = ["id": .string(id)]
        if let label { body["label"] = .string(label) }
        if let sql { body["sql"] = .string(sql) }
        if let chartType { body["chartType"] = .string(chartType) }
        _ = try await decodeOrThrow(SavedQuery.decode,
                                    { try await client.call("analytics/updateSavedQuery", .object(body)) },
                                    "Updating the panel failed:")
        await loadSavedQueries()
    }

    func remove(_ id: String) async throws {
        _ = try await client.call("analytics/deleteSavedQuery", ["id": .string(id)])
        await loadSavedQueries()
    }

    // MARK: Shared plumbing (the same shape as AnalyticsStore's fetch/set)

    private struct Answer {
        var raw: JSONValue?
        var error: APIError?
    }

    private func fetch(_ procedure: String, _ body: JSONValue?) async -> Answer {
        do {
            return Answer(raw: try await client.call(procedure, body))
        } catch {
            return Answer(error: error as? APIError ?? .transport(error.localizedDescription))
        }
    }

    private func decodeOrThrow<T>(_ decode: (JSONValue?) -> T?, _ promise: () async throws -> JSONValue,
                                  _ prefix: String) async throws -> T {
        let raw = try await promise()
        guard let value = decode(raw) else {
            throw APIError.http(500, "\(prefix) the server sent an unexpected payload.")
        }
        return value
    }

    /// Success replaces the result; a failure replaces it with the error copy, except a lost
    /// connection, which keeps what is on screen and takes the copy only when nothing is shown
    /// yet (AnalyticsStore.set). Reports what landed: `.shown` means the screen now answers to
    /// this run, `.keptShown(error)` means an older result stayed and the caller must not
    /// retarget its metadata (e.g. the explorer's Save-as-Panel SQL).
    private enum ApplyOutcome {
        case shown
        case keptShown(APIError)
    }

    private func apply(_ answer: Answer, current: Load<RawQueryResult>?,
                       into: @escaping (Load<RawQueryResult>) -> Void, prefix: String) -> ApplyOutcome {
        if let raw = answer.raw, let value = RawQueryResult.decode(raw) {
            into(.loaded(value))
            return .shown
        }
        if let error = answer.error {
            if case .transport = error, current?.value != nil { return .keptShown(error) }
            into(.failed("\(prefix) \(Self.message(error))"))
            return .shown
        }
        into(.failed("\(prefix) the server sent an unexpected payload."))
        return .shown
    }

    private static func message(_ error: APIError) -> String {
        error.errorDescription ?? "the request failed."
    }
}
