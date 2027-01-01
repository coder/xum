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
        let answer = await client.answer("analytics/executeRawQuery", ["sql": .string(resolved)])
        guard id == explorerExecutionID else { return }
        if let next = Load(answer, over: query, RawQueryResult.decode, "Failed to run query:") {
            query = next
            lastExecutedSql = normalized
        } else if case .failure(let error) = answer {
            runError = error.localizedDescription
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
        let answer = await client.answer("analytics/executeRawQuery", ["sql": .string(resolvedSql)])
        guard id == panelExecutionIDs[query.id] else { return }
        if let next = Load(answer, over: panelResults[query.id], RawQueryResult.decode, "Failed to run saved query:") {
            panelResults[query.id] = next
        } else if case .failure(let error) = answer {
            panelRunErrors[query.id] = error.localizedDescription
        }
    }

    // MARK: Saved-query CRUD (useSavedQueries.ts refreshes the list after every mutation)

    func loadSavedQueries() async {
        // Overlapping loads race the refresh a mutation runs after it; an older response
        // arriving late must not overwrite the newer list (mirrors runPanel's guard, failure
        // path included).
        savedQueriesGeneration += 1
        let generation = savedQueriesGeneration
        let answer = await client.answer("analytics/getSavedQueries")
        guard generation == savedQueriesGeneration else { return }
        savedQueries = switch answer {
        case .success(let raw): .loaded(SavedQuery.decodeList(raw))
        case .failure(let error): .failed("Failed to load saved queries: \(error.localizedDescription)")
        }
    }

    func save(label: String, sql: String, chartType: String?) async throws -> SavedQuery {
        saving = true
        saveError = nil
        defer { saving = false }
        do {
            return try await write("analytics/saveQuery", ["label": .string(label), "sql": .string(sql), "chartType": .optional(chartType)],
                                   "Saving the panel failed:")
        } catch {
            saveError = error.localizedDescription
            throw error
        }
    }

    /// Mirrors the web's updateSavedQuery calls: only the provided fields travel on the wire.
    func update(_ id: String, label: String? = nil, sql: String? = nil, chartType: String? = nil) async throws {
        var body: [String: JSONValue] = ["id": .string(id)]
        if let label { body["label"] = .string(label) }
        if let sql { body["sql"] = .string(sql) }
        if let chartType { body["chartType"] = .string(chartType) }
        _ = try await write("analytics/updateSavedQuery", .object(body), "Updating the panel failed:")
    }

    func remove(_ id: String) async throws {
        _ = try await client.call("analytics/deleteSavedQuery", ["id": .string(id)])
        await loadSavedQueries()
    }

    private func write(_ procedure: String, _ body: JSONValue, _ prefix: String) async throws -> SavedQuery {
        guard let saved = SavedQuery.decode(try await client.call(procedure, body)) else {
            throw APIError.http(500, "\(prefix) the server sent an unexpected payload.")
        }
        await loadSavedQueries()
        return saved
    }
}
