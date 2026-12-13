import Foundation
import Testing
@testable import Xum

/// The analytics route payloads hand-decode into typed rows; a malformed or missing field drops
/// the row (or fails the whole object payload) instead of crashing the dashboard. The shapes mirror
/// src/common/orpc/schemas/analytics.ts (camelCase oRPC outputs).
struct AnalyticsDecodeTests {
    private func j(_ s: String) -> JSONValue { JSONValue.parse(Data(s.utf8))! }

    @Test func everyRoutePayloadDecodes() {
        #expect(AnalyticsSummary.decode(j(
            #"{"totalSpendUsd":12.5,"todaySpendUsd":1.25,"avgDailySpendUsd":0.4,"cacheHitRatio":0.87,"totalTokens":1234,"totalResponses":56}"#
        )) == AnalyticsSummary(
            totalSpendUsd: 12.5, todaySpendUsd: 1.25, avgDailySpendUsd: 0.4,
            cacheHitRatio: 0.87, totalTokens: 1234, totalResponses: 56))

        #expect(SpendOverTimeRow.decode(j(#"{"bucket":"2026-02-23","costUsd":1.5,"model":"gpt"}"#))
            == SpendOverTimeRow(bucket: "2026-02-23", model: "gpt", costUsd: 1.5))
        #expect(SpendByProjectRow.decode(j(
            #"{"projectName":"Duo","projectPath":"/a/duo","costUsd":3.2,"tokenCount":900}"#
        )) == SpendByProjectRow(projectName: "Duo", projectPath: "/a/duo", costUsd: 3.2, tokenCount: 900))
        #expect(SpendByModelRow.decode(j(
            #"{"model":"gpt","costUsd":3.2,"tokenCount":900,"responseCount":7}"#
        )) == SpendByModelRow(model: "gpt", costUsd: 3.2, tokenCount: 900, responseCount: 7))
        #expect(TokensByModelRow.decode(j(
            #"{"model":"gpt","inputTokens":10,"cachedTokens":20,"cacheCreateTokens":30,"outputTokens":40,"reasoningTokens":50,"totalTokens":150,"requestCount":3}"#
        )) == TokensByModelRow(
            model: "gpt", inputTokens: 10, cachedTokens: 20, cacheCreateTokens: 30,
            outputTokens: 40, reasoningTokens: 50, totalTokens: 150, requestCount: 3))
        #expect(TimingDistribution.decode(j(
            #"{"p50":120,"p90":450,"p99":900,"histogram":[{"bucket":100,"count":4},{"bucket":200,"count":2}]}"#
        )) == TimingDistribution(p50: 120, p90: 450, p99: 900, histogram: [
            HistogramBucket(bucket: 100, count: 4), HistogramBucket(bucket: 200, count: 2),
        ]))
        #expect(AgentCostRow.decode(j(
            #"{"agentId":"main","costUsd":0.4,"tokenCount":120,"responseCount":2}"#
        )) == AgentCostRow(agentId: "main", costUsd: 0.4, tokenCount: 120, responseCount: 2))
        #expect(ProviderCacheHitRow.decode(j(
            #"{"provider":"anthropic","cacheHitRatio":0.5,"responseCount":9}"#
        )) == ProviderCacheHitRow(provider: "anthropic", cacheHitRatio: 0.5, responseCount: 9))
        #expect(DelegationSummary.decode(j(
            #"{"totalChildren":3,"totalTokensConsumed":1000,"totalReportTokens":100,"compressionRatio":0.1,"totalCostDelegated":0.2,"byAgentType":[{"agentType":"explore","count":2,"totalTokens":500,"inputTokens":400,"outputTokens":60,"reasoningTokens":30,"cachedTokens":5,"cacheCreateTokens":5}]}"#
        )) == DelegationSummary(
            totalChildren: 3, totalTokensConsumed: 1000, totalReportTokens: 100,
            compressionRatio: 0.1, totalCostDelegated: 0.2,
            byAgentType: [AgentTypeTokens(
                agentType: "explore", count: 2, totalTokens: 500, inputTokens: 400,
                outputTokens: 60, reasoningTokens: 30, cachedTokens: 5, cacheCreateTokens: 5)]))
    }

    @Test func listRoutesDecodeRowsAndDropMalformedOnes() {
        let good = #"{"model":"gpt","costUsd":1,"tokenCount":2,"responseCount":3}"#
        let bad = #"{"model":"gpt"}"#
        let rows = SpendByModelRow.decodeList(j(#"[\#(good),\#(bad)]"#))
        #expect(rows == [SpendByModelRow(model: "gpt", costUsd: 1, tokenCount: 2, responseCount: 3)])

        #expect(SpendOverTimeRow.decodeList(j("[]")) == [])
        // A non-array answer (or a broken one) decodes to nothing rather than crashing.
        #expect(SpendOverTimeRow.decodeList(j(#"{"bucket":"x"}"#)) == [])
        #expect(SpendByProjectRow.decodeList(nil) == [])
        #expect(TokensByModelRow.decodeList(j(#"[{"model":"gpt","totalTokens":5}]"#)) == [])
        #expect(AgentCostRow.decodeList(j(#"[{"agentId":"main","costUsd":1,"tokenCount":2,"responseCount":3}]"#)).count == 1)
        #expect(ProviderCacheHitRow.decodeList(j(#"[{"provider":"p","cacheHitRatio":0.5,"responseCount":1}]"#)).count == 1)
    }

    @Test func anObjectPayloadMissingARequiredFieldFails() {
        #expect(AnalyticsSummary.decode(j(#"{"totalSpendUsd":1}"#)) == nil)
        #expect(AnalyticsSummary.decode(nil) == nil)
        #expect(AnalyticsSummary.decode(j(#"{"totalSpendUsd":"12","todaySpendUsd":1,"avgDailySpendUsd":1,"cacheHitRatio":1,"totalTokens":1,"totalResponses":1}"#)) == nil)
        #expect(TimingDistribution.decode(j(#"{"p50":1,"p90":2}"#)) == nil)
        #expect(TimingDistribution.decode(j(#"{"p50":1,"p90":2,"p99":3,"histogram":[{"bucket":1}]}"#)) == nil)
        #expect(DelegationSummary.decode(j(#"{"totalChildren":1}"#)) == nil)
    }

    @Test func anEmptyTimingHistogramDecodes() {
        // An empty histogram is a valid answer (no timing samples in the filters,
        // queryTimingDistribution), decoded so the view reaches its empty state.
        #expect(TimingDistribution.decode(j(#"{"p50":0,"p90":0,"p99":0,"histogram":[]}"#))
            == TimingDistribution(p50: 0, p90: 0, p99: 0, histogram: []))
    }

    @Test func aHistogramOrAgentTypeEntryMissingItsFieldsIsDropped() {
        let timing = TimingDistribution.decode(j(
            #"{"p50":1,"p90":2,"p99":3,"histogram":[{"bucket":1,"count":2},{"count":9},{"bucket":"x","count":1}]}"#))
        #expect(timing?.histogram == [HistogramBucket(bucket: 1, count: 2)])

        let delegation = DelegationSummary.decode(j(
            #"{"totalChildren":1,"totalTokensConsumed":2,"totalReportTokens":3,"compressionRatio":0.5,"totalCostDelegated":4,"byAgentType":[{"agentType":"explore","count":1,"totalTokens":2,"inputTokens":1,"outputTokens":1,"reasoningTokens":0,"cachedTokens":0,"cacheCreateTokens":0},{"agentType":"ghost"}]}"#))
        #expect(delegation?.byAgentType.count == 1)
    }

    /// Legacy delegation rows aggregate old (all-zeros category) rows with new ones, so the
    /// categories can sum to less than the row's total; the unaccounted remainder folds into
    /// inputTokens exactly as the web chart does (DelegationChart.tsx).
    @Test func legacyDelegationRowsFoldUnaccountedTokensIntoInput() {
        let rows = DelegationAgentChartRow.chartRows(from: [
            AgentTypeTokens(
                agentType: "explore", count: 2, totalTokens: 500, inputTokens: 400,
                outputTokens: 60, reasoningTokens: 30, cachedTokens: 5, cacheCreateTokens: 5),
            AgentTypeTokens(
                agentType: "planner", count: 1, totalTokens: 300, inputTokens: 0,
                outputTokens: 0, reasoningTokens: 0, cachedTokens: 0, cacheCreateTokens: 0),
        ])
        #expect(rows[0].inputTokens == 400)
        #expect(rows[1].inputTokens == 300)
        #expect(rows[1].label == "Planner (1)")
        #expect(rows[0].label == "Explore (2)")
    }

    @Test func chartDerivationsSortAndCapLikeTheWeb() {
        let projectRows = SpendByProjectRow.top(
            [
                SpendByProjectRow(projectName: "a", projectPath: "/a", costUsd: 1, tokenCount: 1),
                SpendByProjectRow(projectName: "b", projectPath: "/b", costUsd: 5, tokenCount: 1),
                SpendByProjectRow(projectName: "c", projectPath: "/c", costUsd: 3, tokenCount: 1),
                SpendByProjectRow(projectName: "d", projectPath: "/d", costUsd: 9, tokenCount: 1),
            ], 2)
        #expect(projectRows.map(\.projectName) == ["d", "b"])

        let tokenRows = TokensByModelRow.top(
            [
                TokensByModelRow(model: "small", inputTokens: 1, cachedTokens: 0, cacheCreateTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 1, requestCount: 1),
                TokensByModelRow(model: "big", inputTokens: 100, cachedTokens: 0, cacheCreateTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 100, requestCount: 1),
            ], 10)
        #expect(tokenRows.map(\.model) == ["big", "small"])

        let providerRows = ProviderCacheHitRow.top(
            [
                ProviderCacheHitRow(provider: "few", cacheHitRatio: 0.9, responseCount: 1),
                ProviderCacheHitRow(provider: "many", cacheHitRatio: 0.1, responseCount: 50),
            ], 10)
        #expect(providerRows.map(\.provider) == ["many", "few"])

        let agentRows = AgentCostRow.top(
            [
                AgentCostRow(agentId: "cheap", costUsd: 0.1, tokenCount: 1, responseCount: 1),
                AgentCostRow(agentId: "pricey", costUsd: 2, tokenCount: 1, responseCount: 1),
            ], 10)
        #expect(agentRows.map(\.agentId) == ["pricey", "cheap"])

        let modelRows = SpendByModelRow.top(
            [
                SpendByModelRow(model: "m1", costUsd: 2, tokenCount: 1, responseCount: 1),
                SpendByModelRow(model: "m2", costUsd: 4, tokenCount: 1, responseCount: 1),
            ], 8)
        #expect(modelRows.map(\.model) == ["m2", "m1"])
    }

    /// The spend chart stacks the model rows per bucket in bucket order, keeping each model's
    /// first-appearance order inside a bucket (SpendChart.tsx groups client-side).
    @Test func spendRowsGroupByBucketInOrder() {
        let stacks = SpendOverTimeRow.spendStacks([
            SpendOverTimeRow(bucket: "2026-02-24", model: "gpt", costUsd: 2),
            SpendOverTimeRow(bucket: "2026-02-23", model: "gpt", costUsd: 1),
            SpendOverTimeRow(bucket: "2026-02-23", model: "claude", costUsd: 3),
            SpendOverTimeRow(bucket: "2026-02-23", model: "gpt", costUsd: 0.5),
        ])
        #expect(stacks.count == 2)
        #expect(stacks[0].bucket == "2026-02-23")
        // Tuples are not Equatable-conforming, so the stacks compare via their fields.
        #expect(stacks[0].items.map(\.model) == ["claude", "gpt"])
        #expect(stacks[0].items.map(\.costUsd) == [3.0, 1.5])
        #expect(stacks[1].bucket == "2026-02-24")
        #expect(stacks[1].items.map(\.model) == ["gpt"])
        #expect(stacks[1].items.map(\.costUsd) == [2.0])
    }
}