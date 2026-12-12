import Foundation
import Testing
@testable import Xum

/// Server for the store tests: answers each analytics procedure with a canned JSON payload,
/// records every call, and can fail chosen procedures.
@MainActor
private final class AnalyticsBackend: @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [(String, JSONValue?)] = []
    var answers: [String: String] = [:]
    var failures: Set<String> = []

    var transport: HTTPTransport {
        HTTPTransport { req in try await self.answer(req) }
    }

    func recorded() -> [(String, JSONValue?)] { lock.withLock { calls } }

    private func procedure(_ req: URLRequest) -> String { String(req.url!.path.dropFirst("/api/".count)) }

    private func answer(_ req: URLRequest) throws -> (Data, URLResponse) {
        let p = procedure(req)
        lock.withLock { calls.append((p, req.httpBody.flatMap { JSONValue.parse($0) })) }
        if lock.withLock({ failures.contains(p) }) {
            throw URLError(.badServerResponse)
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
        // Fixed clock (2026-12-12T15:30Z) so the pinned range boundaries stay deterministic.
        AnalyticsStore(
            client: APIClient(
                baseURL: URL(string: "https://analytics.test/")!, credential: .token("t"),
                transport: backend.transport),
            now: Date(timeIntervalSince1970: 1_797_094_200))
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

    /// Revalidating the same filters keeps what is on screen (the web's stale-while-revalidate);
    /// a failed refresh must not blank the dashboard.
    @Test func aFailedReloadOfTheSameFiltersKeepsTheShownData() async throws {
        let backend = AnalyticsBackend()
        seedAnswers(backend)
        let s = store(backend)
        await s.load()
        let summaryBefore = s.summary
        let spendBefore = s.spend

        backend.failures = ["analytics/getSummary", "analytics/getSpendOverTime"]
        await s.load()
        await wait { backend.recorded().count == 20 }

        #expect(s.summary == summaryBefore)
        #expect(s.spend == spendBefore)
    }
}