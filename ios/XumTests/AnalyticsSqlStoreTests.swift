import Foundation
import Testing
@testable import Xum

/// Server for the SQL store tests: answers each analytics procedure with a canned JSON payload,
/// records every call, and can fail chosen procedures with a transport error or a delay.
@MainActor
private final class SqlBackend: @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [(String, JSONValue?)] = []
    var answers: [String: String] = [:]
    var transportErrors: Set<String> = []
    var delays: [String: UInt64] = [:]
    /// Keys whose answers the transport holds until resume(key:) releases them, to stage
    /// overlapping runs deterministically instead of by wall-clock delay. A key is the request's
    /// sql when it has one, else the procedure path (for void-input loads).
    private var holdSQLs: Set<String> = []
    private var holds: [String: CheckedContinuation<Void, Never>] = [:]
    /// Held requests that must throw a transport error when resumed instead of answering.
    private var failAfterHold: Set<String> = []

    var transport: HTTPTransport {
        HTTPTransport { req in try await self.answer(req) }
    }

    func recorded() -> [(String, JSONValue?)] { lock.withLock { calls } }

    func hold(sql: String) { lock.withLock { holdSQLs.insert(sql) } }

    func hold(procedure: String) { lock.withLock { holdSQLs.insert(procedure) } }

    /// Stops holding NEW requests of that procedure (in-flight ones stay held).
    func unhold(procedure: String) { lock.withLock { holdSQLs.remove(procedure) } }

    func resume(sql: String) { lock.withLock { holds.removeValue(forKey: sql) }?.resume() }

    func resumeAndFail(procedure: String) {
        lock.withLock {
            failAfterHold.insert(procedure)
            holds.removeValue(forKey: procedure)?.resume()
        }
    }

    private func procedure(_ req: URLRequest) -> String { String(req.url!.path.dropFirst("/api/".count)) }

    private func answer(_ req: URLRequest) async throws -> (Data, URLResponse) {
        let p = procedure(req)
        let body = req.httpBody.flatMap { JSONValue.parse($0) }
        let sql = body?["sql"]?.string
        let key = sql ?? p
        lock.withLock { calls.append((p, body)) }
        if lock.withLock({ transportErrors.contains(p) }) {
            throw URLError(.notConnectedToInternet)
        }
        if let delay = lock.withLock({ delays[p] }) {
            try? await Task.sleep(nanoseconds: delay)
        }
        // The payload is fixed at request time, before any hold, so a held request keeps the
        // answer it would have received when it started (a late refresh cannot change it).
        let payload = lock.withLock({ answers[p] }) ?? "{}"
        if lock.withLock({ holdSQLs.contains(key) }) {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                lock.withLock { holds[key] = cont }
            }
            if lock.withLock({ failAfterHold.contains(key) }) {
                throw URLError(.notConnectedToInternet)
            }
        }
        return (Data(payload.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}

/// The SQL store runs raw queries with the time-filter placeholder substituted, guards
/// out-of-order answers, manages the saved-query list, and re-runs panels per id.
@MainActor
struct AnalyticsSqlStoreTests {
    private func store(_ backend: SqlBackend, now: @escaping () -> Date = { Date(timeIntervalSince1970: 1_797_094_200) }) -> AnalyticsSqlStore {
        AnalyticsSqlStore(
            client: APIClient(
                baseURL: URL(string: "https://analytics.test/")!, credential: .token("t"),
                transport: backend.transport),
            now: now)
    }

    private func wait(_ until: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !until(), Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
    }

    private func rawResultJSON(_ rowCount: Double = 2) -> String {
        #"{"columns":[{"name":"model","type":"VARCHAR"},{"name":"total_cost","type":"DOUBLE"}],"rows":[{"model":"gpt","total_cost":1.5}],"truncated":false,"rowCount":\#(rowCount),"rowCountExact":true,"durationMs":12}"#
    }

    // MARK: Explorer run

    @Test func runSubstitutesThePlaceholderBeforeSending() async throws {
        let backend = SqlBackend()
        backend.answers["analytics/executeRawQuery"] = rawResultJSON()
        let s = store(backend)
        s.timeRange = .days30

        await s.run("SELECT * FROM events WHERE {{time_filter}};")
        await wait { s.query?.value != nil }

        let body = backend.recorded().first(where: { $0.0 == "analytics/executeRawQuery" })?.1
        // 30d from the pinned clock: from = 2026-11-13, no to bound.
        #expect(body?["sql"] == .string("SELECT * FROM events WHERE (date >= DATE '2026-11-13');"))
        // lastExecutedSql keeps the raw SQL with the placeholder, so Save-as-Panel stores a
        // range-tracking query.
        #expect(s.lastExecutedSql == "SELECT * FROM events WHERE {{time_filter}};")
        #expect(s.query?.value?.rowCount == 2)
    }

    @Test func runWithoutPlaceholderSendsRawSQL() async throws {
        let backend = SqlBackend()
        backend.answers["analytics/executeRawQuery"] = rawResultJSON()
        let s = store(backend)
        s.timeRange = .all

        await s.run("SELECT model FROM events GROUP BY model")
        await wait { s.query?.value != nil }

        let body = backend.recorded().first(where: { $0.0 == "analytics/executeRawQuery" })?.1
        #expect(body?["sql"] == .string("SELECT model FROM events GROUP BY model"))
    }

    @Test func blankSQLIsNeverSent() async {
        let backend = SqlBackend()
        let s = store(backend)
        await s.run("   ")
        #expect(backend.recorded().isEmpty)
        #expect(s.query == nil)
        #expect(s.lastExecutedSql == nil)
    }

    @Test func aTransportFailureThatKeepsTheShownResultKeepsItsSQLAndSurfacesTheRun() async throws {
        let backend = SqlBackend()
        backend.transportErrors.insert("analytics/executeRawQuery")
        let s = store(backend)

        await s.run("SELECT 1")
        await wait { s.query != nil }

        // First run with nothing shown takes the failure copy (not stuck silent)...
        if case .failed = s.query { } else { Issue.record("expected failure") }
        #expect(s.lastExecutedSql == "SELECT 1")

        // A landed run targets Save-as-Panel at its own SQL.
        backend.transportErrors.remove("analytics/executeRawQuery")
        backend.answers["analytics/executeRawQuery"] = rawResultJSON()
        await s.run("SELECT 2")
        await wait { s.query?.value != nil }
        #expect(s.lastExecutedSql == "SELECT 2")

        // A lost connection on different SQL keeps the shown result (stale-while-revalidate),
        // so Save-as-Panel must keep answering the SQL the shown result came from, and the
        // failed run surfaces inline instead of silently disappearing.
        backend.transportErrors.insert("analytics/executeRawQuery")
        await s.run("SELECT 3")
        await wait { s.runError != nil }
        #expect(s.query?.value?.rowCount == 2)
        #expect(s.lastExecutedSql == "SELECT 2")
        #expect(s.runError?.isEmpty == false)

        // A new run clears the surfaced failure and retargets Save-as-Panel.
        backend.transportErrors.remove("analytics/executeRawQuery")
        await s.run("SELECT 4")
        await wait { s.runError == nil && s.lastExecutedSql == "SELECT 4" }
        #expect(s.query?.value?.rowCount == 2)
    }

    @Test func anOutdatedRunNeverLands() async throws {
        let backend = SqlBackend()
        backend.answers["analytics/executeRawQuery"] = rawResultJSON(1)
        let s = store(backend)

        // Start the first run with a delay, then a second run without one; only the second's
        // answer may land, and its lastExecutedSql must stay.
        backend.delays["analytics/executeRawQuery"] = 300_000_000
        let first = Task { await s.run("SELECT 1") }
        try? await Task.sleep(nanoseconds: 50_000_000)
        backend.delays["analytics/executeRawQuery"] = nil
        await s.run("SELECT 2")
        await first.value
        await wait { s.query?.value != nil }

        #expect(s.lastExecutedSql == "SELECT 2")
        let bodies = backend.recorded().filter { $0.0 == "analytics/executeRawQuery" }.compactMap(\.1)
        #expect(bodies.count == 2)
        #expect(bodies[0]["sql"] == .string("SELECT 1"))
        #expect(bodies[1]["sql"] == .string("SELECT 2"))
    }

    @Test func aSupersededRunFinishingFirstDoesNotClearTheSpinner() async throws {
        let backend = SqlBackend()
        backend.answers["analytics/executeRawQuery"] = rawResultJSON()
        backend.hold(sql: "SELECT 1")
        backend.hold(sql: "SELECT 2")
        let s = store(backend)

        // Both runs start while held; the older run's answer is released first, while the
        // newer run is still in flight: it must land nothing and leave `running` owned by
        // the newer run, and only the newer run's completion may clear it.
        let first = Task { await s.run("SELECT 1") }
        let second = Task { await s.run("SELECT 2") }
        await wait { backend.recorded().filter { $0.0 == "analytics/executeRawQuery" }.count == 2 }

        backend.resume(sql: "SELECT 1")
        await first.value

        #expect(s.running == true)
        #expect(s.query == nil)
        backend.resume(sql: "SELECT 2")
        await wait { s.running == false }
        #expect(s.lastExecutedSql == "SELECT 2")
        #expect(s.query?.value?.rowCount == 2)
    }

    // MARK: Saved queries

    private func savedListJSON() -> String {
        #"[{"id":"q1","label":"Top models","sql":"SELECT 1","chartType":null,"order":0,"createdAt":"2026-12-13T00:00:00Z"},{"id":"q2","label":"Daily","sql":"SELECT 2","chartType":"bar","order":1,"createdAt":"2026-12-13T00:00:01Z"}]"#
    }

    @Test func loadSavedQueriesDecodesTheListAndDropsMalformedRows() async throws {
        let backend = SqlBackend()
        backend.answers["analytics/getSavedQueries"] =
            #"{"queries":[{"id":"q1","label":"Top models","sql":"SELECT 1","chartType":null,"order":0,"createdAt":"x"},{"broken":true},{"id":"q2","label":"Daily","sql":"SELECT 2","chartType":"bar","order":1,"createdAt":"y"}]}"#
        let s = store(backend)

        await s.loadSavedQueries()
        #expect(s.savedQueries.value?.count == 2)
        #expect(s.savedQueries.value?.first?.id == "q1")
        #expect(s.savedQueries.value?.first?.chartType == nil)
        #expect(s.savedQueries.value?.last?.chartType == "bar")
    }

    @Test func aLoadFailureShowsTheErrorCopy() async throws {
        let backend = SqlBackend()
        backend.transportErrors.insert("analytics/getSavedQueries")
        let s = store(backend)

        await s.loadSavedQueries()
        #expect(s.savedQueries.failedMessage?.contains("Failed to load saved queries") == true)
    }

    @Test func aSupersededSavedQueryLoadCannotOverwriteTheRefreshedList() async throws {
        let backend = SqlBackend()
        backend.hold(procedure: "analytics/getSavedQueries")
        backend.answers["analytics/getSavedQueries"] = #"{"queries":[]}"#
        backend.answers["analytics/saveQuery"] =
            #"{"id":"q3","label":"New panel","sql":"SELECT 3","chartType":null,"order":0,"createdAt":"z"}"#
        let s = store(backend)

        // The dashboard's initial load is still pending when the explorer saves a panel; the
        // save's refresh lands first...
        let initial = Task { await s.loadSavedQueries() }
        await wait { backend.recorded().filter { $0.0 == "analytics/getSavedQueries" }.count == 1 }
        backend.unhold(procedure: "analytics/getSavedQueries")
        backend.answers["analytics/getSavedQueries"] =
            #"{"queries":[{"id":"q3","label":"New panel","sql":"SELECT 3","chartType":null,"order":0,"createdAt":"z"}]}"#
        _ = try await s.save(label: "New panel", sql: "SELECT 3", chartType: nil)
        await wait { s.savedQueries.value?.first?.id == "q3" }

        // ...and the initial response arriving late must be ignored.
        backend.resume(sql: "analytics/getSavedQueries")
        await initial.value
        #expect(s.savedQueries.value?.count == 1)
        #expect(s.savedQueries.value?.first?.id == "q3")
        #expect(s.savedQueries.failedMessage == nil)

        // A stale load that FAILS loses too: the newer refresh stays, not an error copy.
        backend.hold(procedure: "analytics/getSavedQueries")
        let stale = Task { await s.loadSavedQueries() }
        await wait { backend.recorded().filter { $0.0 == "analytics/getSavedQueries" }.count == 3 }
        backend.unhold(procedure: "analytics/getSavedQueries")
        await s.loadSavedQueries()
        backend.resumeAndFail(procedure: "analytics/getSavedQueries")
        await stale.value
        #expect(s.savedQueries.value?.first?.id == "q3")
        #expect(s.savedQueries.failedMessage == nil)
    }

    @Test func saveSendsLabelSQLAndChartTypeThenRefreshesTheList() async throws {
        let backend = SqlBackend()
        backend.answers["analytics/saveQuery"] =
            #"{"id":"q3","label":"Mine","sql":"SELECT 3","chartType":null,"order":2,"createdAt":"z"}"#
        backend.answers["analytics/getSavedQueries"] =
            #"{"queries":[{"id":"q1","label":"Top models","sql":"SELECT 1","chartType":null,"order":0,"createdAt":"x"}]}"#
        let s = store(backend)

        let saved = try await s.save(label: "Mine", sql: "SELECT 3", chartType: nil)
        #expect(saved.id == "q3")
        let saveBody = backend.recorded().first(where: { $0.0 == "analytics/saveQuery" })?.1
        #expect(saveBody?["label"] == .string("Mine"))
        #expect(saveBody?["sql"] == .string("SELECT 3"))
        #expect(saveBody?["chartType"] == .null)
        // The list refreshes after the mutation (useSavedQueries).
        #expect(s.savedQueries.value?.count == 1)
        #expect(s.saveError == nil)
    }

    @Test func aSaveFailureSurfacesTheErrorAndKeepsSavingOff() async {
        let backend = SqlBackend()
        backend.transportErrors.insert("analytics/saveQuery")
        let s = store(backend)

        do {
            _ = try await s.save(label: "Mine", sql: "SELECT 3", chartType: nil)
            Issue.record("save should fail")
        } catch {
            #expect(s.saveError?.isEmpty == false)
            #expect(s.saving == false)
        }
    }

    @Test func updateSendsOnlyTheProvidedFieldsThenRefreshes() async throws {
        let backend = SqlBackend()
        backend.answers["analytics/updateSavedQuery"] =
            #"{"id":"q1","label":"Renamed","sql":"SELECT 1","chartType":null,"order":0,"createdAt":"x"}"#
        backend.answers["analytics/getSavedQueries"] = #"{"queries":[]}"#
        let s = store(backend)

        try await s.update("q1", label: "Renamed")
        let body = backend.recorded().first(where: { $0.0 == "analytics/updateSavedQuery" })?.1
        #expect(body?["id"] == .string("q1"))
        #expect(body?["label"] == .string("Renamed"))
        #expect(body?["sql"] == nil)
        #expect(body?["chartType"] == nil)
        #expect(s.savedQueries.value?.isEmpty == true)
    }

    @Test func removeDeletesThenRefreshes() async throws {
        let backend = SqlBackend()
        backend.answers["analytics/deleteSavedQuery"] = #"{"success":true}"#
        backend.answers["analytics/getSavedQueries"] = #"{"queries":[]}"#
        let s = store(backend)

        try await s.remove("q1")
        let body = backend.recorded().first(where: { $0.0 == "analytics/deleteSavedQuery" })?.1
        #expect(body?["id"] == .string("q1"))
        #expect(s.savedQueries.value?.isEmpty == true)
    }

    @Test func aFailedUpdateSurfacesTheErrorToTheCaller() async {
        let backend = SqlBackend()
        backend.transportErrors.insert("analytics/updateSavedQuery")
        let s = store(backend)

        do {
            try await s.update("q1", label: "Renamed")
            Issue.record("update should fail")
        } catch {
            // The panel view renders this description (SavedQueryPanel.tsx actionError).
            #expect((error as? APIError)?.errorDescription?.isEmpty == false)
        }
    }

    @Test func aFailedDeleteSurfacesTheErrorToTheCaller() async {
        let backend = SqlBackend()
        backend.transportErrors.insert("analytics/deleteSavedQuery")
        let s = store(backend)

        do {
            try await s.remove("q1")
            Issue.record("delete should fail")
        } catch {
            #expect((error as? APIError)?.errorDescription?.isEmpty == false)
        }
    }

    // MARK: Saved panels

    @Test func panelsRunPerIDWithResolvedSQLAndStaleAnswersNeverLand() async throws {
        let backend = SqlBackend()
        backend.answers["analytics/executeRawQuery"] = rawResultJSON(1)
        let s = store(backend)
        s.timeRange = .days7
        let panel = SavedQuery(id: "p1", label: "Daily", sql: "SELECT date, sum(total_cost_usd) FROM events WHERE {{time_filter}} GROUP BY date", chartType: nil, order: 0, createdAt: "x")
        let other = SavedQuery(id: "p2", label: "Models", sql: "SELECT model FROM events", chartType: "bar", order: 1, createdAt: "y")

        // 7d from the pinned clock: from = 2026-12-06, no to bound.
        #expect(s.resolvedSql(panel) == "SELECT date, sum(total_cost_usd) FROM events WHERE (date >= DATE '2026-12-06') GROUP BY date")
        await s.runPanel(panel, resolvedSql: s.resolvedSql(panel))
        await s.runPanel(other, resolvedSql: s.resolvedSql(other))
        await wait { s.panelResults["p2"]?.value != nil }

        #expect(s.panelResults["p1"]?.value?.rowCount == 1)
        #expect(s.panelResults["p2"]?.value?.rowCount == 1)
        let bodies = backend.recorded().filter { $0.0 == "analytics/executeRawQuery" }.compactMap(\.1)
        #expect(bodies.count == 2)
        #expect(bodies[0]["sql"] == .string("SELECT date, sum(total_cost_usd) FROM events WHERE (date >= DATE '2026-12-06') GROUP BY date"))
        #expect(bodies[1]["sql"] == .string("SELECT model FROM events"))

        // A re-run of the same panel with new SQL lands; the other panel's result is untouched.
        await s.runPanel(panel, resolvedSql: "SELECT 42")
        await wait { backend.recorded().count == 3 }
        #expect(s.panelResults["p2"]?.value?.rowCount == 1)
    }

    @Test func aPanelTransportFailureThatKeepsTheShownResultSurfacesTheRunPerPanel() async throws {
        let backend = SqlBackend()
        backend.answers["analytics/executeRawQuery"] = rawResultJSON(1)
        let s = store(backend)
        let panel = SavedQuery(id: "p1", label: "Daily", sql: "SELECT 1", chartType: nil, order: 0, createdAt: "x")
        let other = SavedQuery(id: "p2", label: "Models", sql: "SELECT 9", chartType: nil, order: 1, createdAt: "y")

        await s.runPanel(panel, resolvedSql: "SELECT 1")
        await wait { s.panelResults["p1"]?.value != nil }
        #expect(s.panelRunErrors["p1"] == nil)

        // A rerun (SQL edit or date-range change) that loses the connection keeps the shown
        // result but surfaces the failure for that panel only.
        backend.transportErrors.insert("analytics/executeRawQuery")
        await s.runPanel(panel, resolvedSql: "SELECT 2")
        await wait { s.panelRunErrors["p1"] != nil }
        #expect(s.panelResults["p1"]?.value?.rowCount == 1)
        #expect(s.panelRunErrors["p1"]?.isEmpty == false)
        #expect(s.panelRunErrors["p2"] == nil)

        // A later successful run clears the surfaced failure.
        backend.transportErrors.remove("analytics/executeRawQuery")
        await s.runPanel(panel, resolvedSql: "SELECT 3")
        await wait { s.panelRunErrors["p1"] == nil && s.panelResults["p1"]?.value != nil }
        #expect(s.panelResults["p1"]?.value?.rowCount == 1)
    }
}
