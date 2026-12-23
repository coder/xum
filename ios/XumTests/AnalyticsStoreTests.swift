import Foundation
import Testing
@testable import Xum

/// Server for the store tests: answers each analytics procedure with a canned JSON payload,
/// records every call, and can fail chosen procedures with a transport error, a canned error, or
/// a delay (a still-running call the store's refresh behavior is asserted against).
@MainActor
private final class AnalyticsBackend: @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [(String, JSONValue?)] = []
    var answers: [String: String] = [:]
    var failures: Set<String> = []
    /// Routes answered with an HTTP error status (a `.http` failure, not a lost connection).
    var httpErrors: [String: (Int, String)] = [:]
    var transportErrors: [String: Error] = [:]
    var delays: [String: UInt64] = [:]

    var transport: HTTPTransport {
        HTTPTransport { req in try await self.answer(req) }
    }

    func recorded() -> [(String, JSONValue?)] { lock.withLock { calls } }

    private func procedure(_ req: URLRequest) -> String { String(req.url!.path.dropFirst("/api/".count)) }

    private func answer(_ req: URLRequest) async throws -> (Data, URLResponse) {
        let p = procedure(req)
        lock.withLock { calls.append((p, req.httpBody.flatMap { JSONValue.parse($0) })) }
        if let error = lock.withLock({ transportErrors[p] }) { throw error }
        if let (code, body) = lock.withLock({ httpErrors[p] }) {
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
        if lock.withLock({ failures.contains(p) }) {
            throw URLError(.badServerResponse)
        }
        if let delay = lock.withLock({ delays[p] }) {
            try? await Task.sleep(nanoseconds: delay)
        }
        let body = lock.withLock({ answers[p] }) ?? "{}"
        return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}

/// The dashboard store fires every analytics route with the web's exact payloads, decodes each
/// answer into its section, and keeps one section's failure from touching the others.
@MainActor
struct AnalyticsStoreTests {
    private func store(_ backend: AnalyticsBackend) -> AnalyticsStore {
        // Fixed clock (2026-12-12T15:30Z) called per load so the pinned range boundaries stay
        // deterministic no matter how many loads run.
        AnalyticsStore(
            client: APIClient(
                baseURL: URL(string: "https://analytics.test/")!, credential: .token("t"),
                transport: backend.transport),
            now: { Date(timeIntervalSince1970: 1_797_094_200) })
    }

    private func wait(_ until: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !until(), Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
    }

    private func seedAnswers(_ backend: AnalyticsBackend) {
        backend.answers = [
            "analytics/getSummary":
                #"{"totalSpendUsd":12.5,"todaySpendUsd":1.25,"avgDailySpendUsd":0.4,"cacheHitRatio":0.87,"totalTokens":1234,"totalResponses":56}"#,
            "analytics/getSpendOverTime":
                #"[{"bucket":"2026-02-23","costUsd":1.5,"model":"gpt"}]"#,
            "analytics/getSpendByProject":
                #"[{"projectName":"Duo","projectPath":"/a/duo","costUsd":3.2,"tokenCount":900}]"#,
            "analytics/getSpendByModel":
                #"[{"model":"gpt","costUsd":3.2,"tokenCount":900,"responseCount":7}]"#,
            "analytics/getTokensByModel":
                #"[{"model":"gpt","inputTokens":10,"cachedTokens":20,"cacheCreateTokens":30,"outputTokens":40,"reasoningTokens":50,"totalTokens":150,"requestCount":3}]"#,
            "analytics/getTimingDistribution":
                #"{"p50":120,"p90":450,"p99":900,"histogram":[{"bucket":100,"count":4}]}"#,
            "analytics/getAgentCostBreakdown":
                #"[{"agentId":"main","costUsd":0.4,"tokenCount":120,"responseCount":2}]"#,
            "analytics/getCacheHitRatioByProvider":
                #"[{"provider":"anthropic","cacheHitRatio":0.5,"responseCount":9}]"#,
            "analytics/getDelegationSummary":
                #"{"totalChildren":3,"totalTokensConsumed":1000,"totalReportTokens":100,"compressionRatio":0.1,"totalCostDelegated":0.2,"byAgentType":[]}"#,
            "projects/list":
                #"[["/a/duo",{"projectKind":"user"}],["/b/system",{"projectKind":"system"}],["/c/gem",{}]]"#,
        ]
    }

    /// One load fires every route once, with the web's payloads (useAnalytics.ts): the spend chart
    /// alone carries granularity and the timezone pair, and the project spend route never filters.
    @Test func loadFiresEveryRouteWithTheWebPayloads() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        let s = store(backend)
        s.timeRange = .days7
        s.projectPath = "/a/duo"
        s.utcTimeMode = true

        await s.load()
        await wait { s.projects.count == 2 }

        let names = backend.recorded().map(\.0)
        #expect(names.contains("analytics/getSummary"))
        #expect(names.contains("analytics/getSpendOverTime"))
        #expect(names.contains("analytics/getSpendByProject"))
        #expect(names.contains("analytics/getSpendByModel"))
        #expect(names.contains("analytics/getTokensByModel"))
        #expect(names.contains("analytics/getTimingDistribution"))
        #expect(names.contains("analytics/getAgentCostBreakdown"))
        #expect(names.contains("analytics/getCacheHitRatioByProvider"))
        #expect(names.contains("analytics/getDelegationSummary"))
        #expect(names.contains("projects/list"))
        #expect(backend.recorded().count == 10)

        // Drop the nil-body calls (projects/list is void-input) so the bodies subscript directly.
        let byName = Dictionary(uniqueKeysWithValues: backend.recorded().compactMap { call in call.1.map { (call.0, $0) } })
        #expect(byName["analytics/getSummary"]?["projectPath"] == .string("/a/duo"))
        #expect(byName["analytics/getSummary"]?["from"] == .string("2026-12-06T00:00:00Z"))
        #expect(byName["analytics/getSummary"]?["to"] == .null)

        let spend = byName["analytics/getSpendOverTime"]
        #expect(spend?["granularity"] == .string("day"))
        #expect(spend?["timeZone"] == .string("UTC"))
        #expect(spend?["filterTimeZone"] == .string("UTC"))
        #expect(spend?["projectPath"] == .string("/a/duo"))

        #expect(byName["analytics/getSpendByProject"]?["projectPath"] == nil)
        #expect(byName["analytics/getSpendByProject"]?["from"] == .string("2026-12-06T00:00:00Z"))

        #expect(byName["analytics/getTimingDistribution"]?["metric"] == .string("duration"))

        // The project picker lists the server's user projects (system projects drop out), labeled
        // with their last path segment and sorted like the web select.
        #expect(s.projects == [
            AnalyticsStore.ProjectOption(path: "/a/duo", label: "duo"),
            AnalyticsStore.ProjectOption(path: "/c/gem", label: "gem"),
        ])

        #expect(s.summary == .loaded(AnalyticsSummary(
            totalSpendUsd: 12.5, todaySpendUsd: 1.25, avgDailySpendUsd: 0.4,
            cacheHitRatio: 0.87, totalTokens: 1234, totalResponses: 56)))
        #expect(s.spend == .loaded([SpendOverTimeRow(bucket: "2026-02-23", model: "gpt", costUsd: 1.5)]))
        #expect(s.timing.value == TimingDistribution(p50: 120, p90: 450, p99: 900, histogram: [HistogramBucket(bucket: 100, count: 4)]))
    }

    /// A filter change reloads with the new payload (task(id:) drives it in the view).
    @Test func aFilterChangeReloadsWithTheNewPayload() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        let s = store(backend)
        s.utcTimeMode = true
        await s.load()

        s.projectPath = "/c/gem"
        s.timeRange = .all
        await s.load()
        await wait { backend.recorded().count == 20 }

        let summaries = backend.recorded().filter { $0.0 == "analytics/getSummary" }
        #expect(summaries.count == 2)
        #expect(summaries[1].1?["projectPath"] == .string("/c/gem"))
        #expect(summaries[1].1?["from"] == .null)

        let spends = backend.recorded().filter { $0.0 == "analytics/getSpendOverTime" }
        #expect(spends[1].1?["granularity"] == .string("week"))
    }

    /// A route failing (or answering malformed) fails only its own section; the others load.
    @Test func aFailedOrMalformedRouteFailsOnlyItsSection() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        backend.failures = ["analytics/getSummary"]
        backend.answers["analytics/getTimingDistribution"] = #"{"p50":1}"#
        let s = store(backend)
        await s.load()

        await wait { s.summary.failedMessage != nil }
        #expect(s.timing.failedMessage != nil)
        // The other sections load (spend keeps its seeded row); only the failed ones fail.
        #expect(s.spend.value?.count == 1)
        #expect(s.delegation.value?.totalChildren == 3)
    }

    /// A failed reload shows the error in place of the data (SummaryCards.tsx renders `error`
    /// instead of the cards); sections whose routes did not fail keep theirs.
    @Test func aFailedReloadReplacesTheShownDataWithTheError() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        let s = store(backend)
        await s.load()

        backend.httpErrors = ["analytics/getSummary": (500, "{}"), "analytics/getSpendOverTime": (500, "{}")]
        await s.load()
        await wait { backend.recorded().count == 20 }

        #expect(s.summary.failedMessage?.hasPrefix("Failed to load analytics summary:") == true)
        #expect(s.summary.value == nil)
        #expect(s.spend.failedMessage?.hasPrefix("Failed to load chart data:") == true)
        #expect(s.delegation.value?.totalChildren == 3)
    }

    /// A lost connection (APIClient wraps every URLSession failure as `.transport` and fires
    /// onTransportFailure, the app's offline state) keeps what is on screen and shows no error;
    /// the next refresh recovers it.
    @Test func aConnectionLossKeepsTheShownData() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        let s = store(backend)
        await s.load()

        backend.transportErrors = ["analytics/getSummary": APIError.transport("anything")]
        await s.load()
        await wait { backend.recorded().count == 20 }

        #expect(s.summary.failedMessage == nil)
        #expect(s.summary.value?.totalSpendUsd == 12.5)
        #expect(s.spend.value?.count == 1)
    }

    /// A lost connection with nothing on screen yet takes the failure copy instead of hanging
    /// in loading (the web leaves such a section on its skeleton; the phone has no reconnect
    /// refetch to rely on).
    @Test func aConnectionLossWithNothingShownShowsTheFailureCopy() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        backend.transportErrors = ["analytics/getSummary": APIError.transport("anything")]
        let s = store(backend)
        await s.load()
        await wait { s.summary.failedMessage != nil }

        #expect(s.summary.failedMessage?.hasPrefix("Failed to load analytics summary:") == true)
        #expect(s.spend.value?.count == 1)
    }

    /// The error copy carries what the server said in words, under the section's web prefix.
    @Test func aFailureCarriesTheServerMessage() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        backend.transportErrors = ["analytics/getSpendByModel": APIError.rejected("the database is locked")]
        let s = store(backend)
        await s.load()
        await wait { s.spendByModel.failedMessage != nil }

        #expect(s.spendByModel.failedMessage == "Failed to load model spend: the database is locked")
    }

    /// A same-filter refresh never resets the loaded sections to loading: the data stays on
    /// screen while the routes run (the web's dataKey staleness, no spinner).
    @Test func aSameFilterRefreshDoesNotResetTheSectionsToLoading() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        let s = store(backend)
        await s.load()

        backend.delays["analytics/getSummary"] = 400_000_000
        let refresh = Task { await s.load() }
        await wait { backend.recorded().count == 20 }
        #expect(!s.summary.isLoading)
        #expect(s.summary.value != nil)
        _ = await refresh.result
    }

    /// A slow route does not hold back the others: each section's answer applies as soon as it
    /// lands (the web's independent fetch handlers).
    @Test func aSlowSummaryDoesNotDelayTheOtherSections() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        backend.delays["analytics/getSummary"] = 400_000_000
        let s = store(backend)
        let loading = Task { await s.load() }
        await wait { s.spend.value?.count == 1 }

        #expect(s.summary.isLoading)
        _ = await loading.result
        #expect(s.summary.value?.totalSpendUsd == 12.5)
    }

    /// A metric toggle only invalidates the timing section: an agent-cost answer still in
    /// flight when the metric changes lands (its filters did not change, useAnalytics.ts). The
    /// first load is cancelled like the view's .task(id: filters) cancels it on the toggle.
    @Test func aMetricChangeWhileARouteIsPendingStillLandsIt() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        backend.delays["analytics/getAgentCostBreakdown"] = 300_000_000
        let s = store(backend)
        let first = Task { await s.load() }
        await wait { backend.recorded().count == 10 }

        first.cancel()
        s.timingMetric = .ttft
        let second = Task { await s.load() }
        _ = await first.result
        _ = await second.result

        #expect(s.agentCost.value?.first?.costUsd == 0.4)
        #expect(s.agentCost.failedMessage == nil)
        let timings = backend.recorded().filter { $0.0 == "analytics/getTimingDistribution" }
        #expect(timings.count == 2)
        #expect(timings[1].1?["metric"] == .string("ttft"))
        #expect(s.timing.value != nil)
    }

    /// A filter change mid-flight supersedes every pending section: the old requests are
    /// cancelled and replaced, and the sections end in the new filters' result, never loading.
    @Test func aFilterChangeSupersedesThePendingSections() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        backend.delays["analytics/getAgentCostBreakdown"] = 300_000_000
        let s = store(backend)
        s.timeRange = .days7
        let first = Task { await s.load() }
        await wait { backend.recorded().count == 10 }

        first.cancel()
        s.timeRange = .all
        let second = Task { await s.load() }
        _ = await first.result
        _ = await second.result

        let agentCalls = backend.recorded().filter { $0.0 == "analytics/getAgentCostBreakdown" }
        #expect(agentCalls.count == 2)
        #expect(agentCalls[1].1?["from"] == .null)
        #expect(s.agentCost.value != nil)
        #expect(s.agentCost.failedMessage == nil)
        #expect(s.summary.value != nil)
        #expect(s.summary.value?.totalSpendUsd == 12.5)
    }

    /// The timing metric feeds only the timing route (useAnalyticsTimingDistribution), so a
    /// metric toggle refetches just that route and leaves the other eight sections' data alone.
    @Test func aTimingMetricChangeRefetchesOnlyTheTimingRoute() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        let s = store(backend)
        await s.load()

        s.timingMetric = .ttft
        await s.load()
        await wait { backend.recorded().count == 11 }

        let timings = backend.recorded().filter { $0.0 == "analytics/getTimingDistribution" }
        #expect(timings.count == 2)
        #expect(timings[1].1?["metric"] == .string("ttft"))
        #expect(backend.recorded().count == 11)
        #expect(s.summary.value?.totalSpendUsd == 12.5)
        #expect(s.summary.failedMessage == nil)
        #expect(s.spend.value?.count == 1)
        #expect(s.delegation.value?.totalChildren == 3)
        #expect(s.timing.value != nil)
    }

    /// The project filter is per-store state (the web's `useState(null)` per mount): a store
    /// keeps it across a same-filter refresh, but opening the dashboard again (or on another
    /// server) builds a fresh store whose routes carry no project, so one server's choice can
    /// never filter another's numbers (Codex finding on #8618).
    @Test func aProjectFilterStaysWithinItsStoreInstance() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        let s = store(backend)
        s.projectPath = "/a/duo"
        await s.load()

        // Within one dashboard view, the filter survives a refresh.
        await s.load()
        let summaries = backend.recorded().filter { $0.0 == "analytics/getSummary" }
        #expect(summaries.count == 2)
        #expect(summaries[1].1?["projectPath"] == .string("/a/duo"))

        // A rebuilt dashboard (a remount, a server switch) starts unfiltered (the web sends
        // `projectPath: null` for "All projects", not a stale path).
        let fresh = store(backend)
        await fresh.load()
        await wait { backend.recorded().filter { $0.0 == "analytics/getSummary" }.count == 3 }
        let reopened = backend.recorded().filter { $0.0 == "analytics/getSummary" }.last
        #expect(reopened?.1?["projectPath"] == .null)
    }
}