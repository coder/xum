import Foundation
import Testing
@testable import Xum

/// The Stats panels' numbers, checked against the web's TimingPanel and ModelBreakdownPanel
/// (StatsTab.tsx) on the same snapshots. Expected values come from the web's helpers
/// (computeTimingPercentages, calculateAverageTPS, formatDuration) run on these fixtures.
@MainActor
struct WorkspaceStatsTests {
    private func stats(_ json: String) throws -> WorkspaceStats {
        WorkspaceStats(json: try #require(JSONValue.parse(Data(json.utf8))))
    }

    private func shown(_ t: TimingSummary) -> [String] {
        t.parts.map { p in p.waiting ? "\(p.kind) waiting" : "\(p.kind) \(p.durationMs.map(StatsMath.duration) ?? "-") \(p.percent)%" }
    }

    @Test func theSessionViewAddsTheRunningStreamToTheTotals() throws {
        let t = try #require(TimingSummary(try stats(WorkspaceStatsFixtures.running), mode: .session))
        #expect(StatsMath.duration(t.totalMs) == "63m 34s")
        #expect(t.isActive)
        // The average first token leaves the running stream out; the bar counts it.
        #expect(shown(t) == ["ttft 8.6s 1%", "model 19m 30s 31%", "tools 43m 15s 68%"])
        #expect(t.averageTPS.map(StatsMath.rate) == "100")
        #expect(t.responses == 6)
        #expect(StatsMath.tokens(t.outputTokens) == "93.0k" && StatsMath.tokens(t.reasoningTokens) == "24.2k")
    }

    @Test func theLastRequestViewShowsTheRunningStreamAndItsLiveRate() throws {
        let t = try #require(TimingSummary(try stats(WorkspaceStatsFixtures.running), mode: .lastRequest))
        #expect(StatsMath.duration(t.totalMs) == "4m 33s")
        #expect(shown(t) == ["ttft 5.6s 2%", "model 2m 43s 60%", "tools 1m 44s 38%"])
        #expect(t.averageTPS == 24)
        #expect(t.responses == nil)
    }

    @Test func aFinishedSessionAcrossModels() throws {
        let s = try stats(WorkspaceStatsFixtures.multiModel)
        let session = try #require(TimingSummary(s, mode: .session))
        #expect(StatsMath.duration(session.totalMs) == "4952m 24s")
        #expect(shown(session) == ["ttft 13s 4%", "model 2125m 36s 43%", "tools 2649m 2s 53%"])
        #expect(session.averageTPS.map(StatsMath.rate) == "94")
        #expect(!session.isActive)

        // No tool time: the row goes, and the bar is first token and model only.
        let last = try #require(TimingSummary(s, mode: .lastRequest))
        #expect(StatsMath.duration(last.totalMs) == "5.1s")
        #expect(shown(last) == ["ttft 2.6s 51%", "model 2.5s 49%"])
        #expect(last.averageTPS.map(StatsMath.rate) == "124")
    }

    private func row(_ r: ModelStatsRow) -> String {
        "\(r.id) \(StatsMath.duration(r.totalMs)) \(r.responses) \(r.averageTtftMs.map(StatsMath.duration) ?? "-") \(r.tokensPerSecond.map(StatsMath.rate) ?? "-")"
    }

    @Test func modelsAddUpAcrossAgentsUnlessSplit() throws {
        let session = try #require(try stats(WorkspaceStatsFixtures.multiModel).session)
        #expect(ModelStats.hasSplit(session))
        #expect(ModelStats.rows(session, split: false).map(row) == [
            "anthropic:claude-opus-5-5 4142m 46s 1081 12s 123",
            "omlx:GLM-5.3-Flash-oQ3.5e-mtp 579m 34s 35 39s 20",
            "omlx:GLM-5.3-Flash-oQ4e-mtp 118m 40s 4 37s 38",
            "google:gemini-4-neon 111m 25s 20 21s 53",
        ])
        let split = ModelStats.rows(session, split: true)
        #expect(split.map(row) == [
            "anthropic:claude-opus-5-5:exec 4059m 52s 1024 12s 121",
            "omlx:GLM-5.3-Flash-oQ3.5e-mtp:exec 454m 32s 22 20s 21",
            "omlx:GLM-5.3-Flash-oQ3.5e-mtp:explore 125m 2s 13 1m 11s 19",
            "omlx:GLM-5.3-Flash-oQ4e-mtp:exec 113m 19s 3 44s 36",
            "google:gemini-4-neon:exec 108m 11s 19 22s 52",
            "anthropic:claude-opus-5-5:explore 82m 54s 57 13s 151",
            "omlx:GLM-5.3-Flash-oQ4e-mtp:explore 5m 20s 1 14s 83",
            "google:gemini-4-neon:explore 3m 14s 1 5.3s 94",
        ])
        #expect(split.first?.split == "exec")
    }

    @Test func noSnapshotOrNoResponsesShowTheEmptyStates() throws {
        #expect(TimingSummary(nil, mode: .session) == nil)
        let empty = try stats(#"{"session":{"totalDurationMs":0,"responseCount":0,"byModel":{}}}"#)
        #expect(!empty.hasAnyData)
        #expect(TimingSummary(empty, mode: .lastRequest) == nil)
    }

    @Test func aStreamWithoutItsFirstTokenWaitsForIt() throws {
        let s = try stats(#"{"active":{"model":"m","elapsedMs":1200,"ttftMs":null,"toolExecutionMs":0,"modelTimeMs":1200,"streamingMs":0,"outputTokens":0,"reasoningTokens":0,"liveTPS":0,"invalid":false,"anomalies":[]}}"#)
        let last = try #require(TimingSummary(s, mode: .lastRequest))
        #expect(shown(last) == ["ttft waiting", "model 0ms 0%"])
        // A live rate of zero and no tokens show no rate.
        #expect(last.averageTPS == nil)
        // The session has no first token to average and no finished response.
        let session = try #require(TimingSummary(s, mode: .session))
        #expect(shown(session) == ["model 0ms 0%"])
        #expect(session.responses == nil)
    }

    @Test func anInvalidLastRequestListsItsAnomaliesOnlyInThatView() throws {
        let s = try stats(#"{"lastRequest":{"model":"m","totalDurationMs":100,"ttftMs":200,"toolExecutionMs":0,"modelTimeMs":100,"streamingMs":50,"outputTokens":0,"reasoningTokens":0,"invalid":true,"anomalies":["ttft_gt_total"]}}"#)
        #expect(TimingSummary(s, mode: .lastRequest)?.anomalies == ["ttft_gt_total"])
        #expect(TimingSummary(s, mode: .session)?.anomalies == nil)
    }

    @Test func percentagesAddUpToTheRoundedShare() {
        #expect(StatsMath.timingPercentages(total: 3, ttft: 1, model: 1, tools: 1) == (34, 33, 33))
        #expect(StatsMath.timingPercentages(total: 0, ttft: 1, model: 1, tools: 1) == (0, 0, 0))
        // Parts that overrun the total: each loses a point, then the remainder comes off the last.
        #expect(StatsMath.timingPercentages(total: 100, ttft: 80, model: 80, tools: 0) == (79, 79, 0))
        #expect(StatsMath.timingPercentages(total: 100, ttft: .nan, model: 25, tools: 25) == (0, 25, 25))
    }

    @Test func aRateAboveTheLimitFallsBackToModelTime() {
        #expect(StatsMath.averageTPS(streamingMs: 1000, modelTimeMs: 4000, tokens: 1000, liveTPS: nil) == 250)
        #expect(StatsMath.averageTPS(streamingMs: 1000, modelTimeMs: 0, tokens: 0, liveTPS: nil) == nil)
        #expect(StatsMath.averageTPS(streamingMs: 0, modelTimeMs: 2000, tokens: 100, liveTPS: nil) == 50)
        #expect(StatsMath.averageTPS(streamingMs: 1000, modelTimeMs: 2000, tokens: 100, liveTPS: 7) == 7)
    }

    /// formatDuration(ms, "precise") and the panel's formatTokens, including JavaScript's rounding.
    @Test func durationsAndTokensReadAsOnTheWeb() {
        #expect(StatsMath.duration(42.4) == "42ms")
        #expect(StatsMath.duration(999.5) == "1000ms")
        #expect(StatsMath.duration(1250) == "1.3s")
        #expect(StatsMath.duration(9960) == "10.0s")
        #expect(StatsMath.duration(15_400) == "15s")
        #expect(StatsMath.duration(150_000) == "2m 30s")
        #expect(StatsMath.duration(119_700) == "1m 60s")
        #expect(StatsMath.tokens(999) == "999")
        #expect(StatsMath.tokens(1250) == "1.3k")
        #expect(StatsMath.rate(24.5) == "25")
    }

    /// Clear stats asks the server once at a time and says when it failed.
    @Test func clearStatsReportsAFailure() async {
        nonisolated final class Calls: @unchecked Sendable {
            let lock = NSLock()
            var procedures: [String] = []
        }
        let calls = Calls()
        let client = APIClient(baseURL: URL(string: "http://127.0.0.1:9/")!, credential: nil, transport: HTTPTransport { req in
            let procedure = String((req.url?.path() ?? "").dropFirst("/api/".count))
            calls.lock.withLock { calls.procedures.append(procedure) }
            let out = Data(#"{"success":false,"error":"nope"}"#.utf8)
            return (out, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        })
        let store = WorkspaceInfoStore(workspaceId: "w", client: client)
        await store.clearStats()
        #expect(calls.lock.withLock { calls.procedures } == ["workspace/stats/clear"])
        #expect(store.clearStatsError != nil)
        #expect(!store.clearingStats)
    }
}
