import Foundation
import Testing
@testable import Xum

/// The phone's Compaction Settings read and write what the web's dialog does
/// (useAutoCompactionSettings.ts, ThresholdSlider.tsx, useIdleCompactionHours.ts).
@MainActor
struct CompactionSettingsTests {
    @Test func aThresholdSavedForOneModelReadsBackForItOnly() throws {
        let other: JSONValue = ["ai": ["autoCompactionThresholdByModel": ["openai:gpt-6-luna": 50]]]
        let call = SettingsCalls.preference(CompactionSettings.thresholdPath("anthropic:claude-opus-5-5"), .number(40))
        let patch = try #require(call.body?["patches"]?.array?.first)
        #expect(call.procedure == "config/updateUserPreferences")
        let saved = other.mergePatched(with: patch)
        #expect(CompactionSettings.threshold(saved, model: "anthropic:claude-opus-5-5") == 40)
        #expect(CompactionSettings.threshold(saved, model: "openai:gpt-6-luna") == 50)
        // Unset models, and no model, use the web's default; no model is stored as "default".
        #expect(CompactionSettings.threshold(saved, model: "xai:grok-4.7") == 70)
        #expect(CompactionSettings.thresholdPath(nil).last == "default")
    }

    @Test func aCorruptStoredThresholdReadsAsTheDefault() {
        for bad: JSONValue in ["70", 101, -5, true] {
            let prefs: JSONValue = ["ai": ["autoCompactionThresholdByModel": ["m": bad]]]
            #expect(CompactionSettings.threshold(prefs, model: "m") == 70)
        }
    }

    @Test func theSliderStopsAreFivePercentStepsToNinetyThenOff() {
        let stops = (0...CompactionSettings.offStop).map { CompactionSettings.threshold(atStop: $0) }
        #expect(stops == Array(stride(from: 0, through: 90, by: 5)) + [100])
        #expect(CompactionSettings.stop(for: 100) == CompactionSettings.offStop)
        // A value saved off the grid sits at the stop below it; 95 is not a stop.
        #expect(CompactionSettings.threshold(atStop: CompactionSettings.stop(for: 72)) == 70)
        #expect(CompactionSettings.threshold(atStop: CompactionSettings.stop(for: 95)) == 90)
    }

    @Test func rolloverNeedsTokenBudgetAndMemoryAndYieldsToContinuousAndRLM() {
        func rollover(_ on: [String]) -> Bool {
            CompactionSettings.rolloverEnabled(.object(Dictionary(uniqueKeysWithValues: on.map { ($0, JSONValue.bool(true)) })))
        }
        #expect(rollover([Experiment.tokenBudget, Experiment.memory]))
        #expect(!rollover([Experiment.tokenBudget]))
        #expect(!rollover([Experiment.tokenBudget, Experiment.memory, Experiment.continuousCompaction]))
        #expect(!rollover([Experiment.tokenBudget, Experiment.memory, Experiment.programmaticToolCalling, Experiment.rlm]))
        #expect(rollover([Experiment.tokenBudget, Experiment.memory, Experiment.rlm]))
        #expect(!CompactionSettings.rolloverEnabled(nil))
    }

    /// Expected labels are the web's getAutoCompactionLabel output for the same inputs.
    @Test func theLabelShowsTheThresholdTheBackendEvaluates() {
        let cases: [(Int, Bool, Int?, String)] = [
            (5, true, 200_000, "Handoff target: 10%"),
            (90, true, 32_000, "Handoff target: 43.1%"),
            (90, true, 1_000_000, "Handoff target: 90%"),
            (95, true, 10_000, "Handoff target: 37.5%"),
            (70, true, nil, "Handoff target: 70%"),
            (100, true, 200_000, "Automatic rollover disabled"),
            (0, false, 200_000, "Auto-compact at 0%"),
            (100, false, 200_000, "Auto-compact disabled"),
        ]
        for (threshold, rollover, limit, label) in cases {
            #expect(CompactionSettings.label(threshold, rollover: rollover, contextLimit: limit) == label)
        }
    }

    @Test func aGatewayModelUsesItsUpstreamWindowAndACustomWindowWins() {
        let providers: JSONValue = ["coder": ["isConfigured": true],
                                    "ollama": ["models": [["id": "qwen-9", "contextWindowTokens": 32_000]]]]
        let upstream = ModelName.knownContextWindow("anthropic:claude-opus-5-5")
        #expect(upstream != nil)
        #expect(CompactionSettings.contextLimit("coder:anthropic/claude-opus-5-5", providers: providers, use1M: false) == upstream)
        #expect(CompactionSettings.contextLimit("ollama:qwen-9", providers: providers, use1M: false) == 32_000)
        #expect(CompactionSettings.contextLimit("anthropic:claude-opus-5-5", providers: providers, use1M: true) == 1_000_000)
        // An unknown window hides the threshold, 1M or not.
        #expect(CompactionSettings.contextLimit("ollama:mystery", providers: providers, use1M: true) == nil)
    }

    // MARK: Idle compaction

    private func idle(_ net: HeldCalls) -> IdleCompactionStore {
        IdleCompactionStore(projectPath: "/p", isCurrent: { net.current == "A" }) { try await net.call($0.procedure, $0.body) }
    }

    @Test func turningIdleCompactionOnSavesTheDefaultHoursThenTheLastHours() async throws {
        let net = HeldCalls()
        let store = idle(net)
        async let load: Void = store.load()
        try await net.answer(server: "A", "projects/idleCompaction/get", ["hours": .null])
        await load
        #expect(store.loaded && store.hours == nil)

        async let on: Void = store.setEnabled(true)
        try await net.waitFor(server: "A", "projects/idleCompaction/set")
        #expect(net.pending.last?.body == ["projectPath": "/p", "hours": 24])
        try await net.answer(server: "A", "projects/idleCompaction/set", ["success": true])
        await on

        async let hours: Void = store.set(6)
        try await net.answer(server: "A", "projects/idleCompaction/set", ["success": true])
        await hours
        async let off: Void = store.setEnabled(false)
        try await net.waitFor(server: "A", "projects/idleCompaction/set")
        #expect(net.pending.last?.body == ["projectPath": "/p", "hours": .null])
        try await net.answer(server: "A", "projects/idleCompaction/set", ["success": true])
        await off
        #expect(store.hours == nil)

        async let back: Void = store.setEnabled(true)
        try await net.waitFor(server: "A", "projects/idleCompaction/set")
        #expect(store.hours == 6)
        try await net.answer(server: "A", "projects/idleCompaction/set", ["success": true])
        await back
    }

    @Test func aFailedIdleWriteRevertsUnlessANewerWriteReplacedIt() async throws {
        let net = HeldCalls()
        let store = idle(net)
        async let load: Void = store.load()
        try await net.answer(server: "A", "projects/idleCompaction/get", ["hours": 12])
        await load

        async let failed: Void = store.set(13)
        try await net.fail(server: "A", "projects/idleCompaction/set", APIError.rejected("Project not found: /p"))
        await failed
        #expect(store.hours == 12)

        // Two quick steps: the first fails after the second was made, so the second stands.
        async let first: Void = store.set(13)
        try await net.waitFor(server: "A", "projects/idleCompaction/set")
        async let second: Void = store.set(14)
        for _ in 0..<200 where store.hours != 14 { await Task.yield() }
        #expect(store.hours == 14)
        try await net.fail(server: "A", "projects/idleCompaction/set", APIError.rejected("busy"))
        await first
        #expect(store.hours == 14)
        try await net.answer(server: "A", "projects/idleCompaction/set", ["success": true])
        await second
        #expect(store.hours == 14)

        // Both quick steps fail: the server's value shows, not the first step's.
        async let third: Void = store.set(15)
        try await net.waitFor(server: "A", "projects/idleCompaction/set")
        async let fourth: Void = store.set(16)
        for _ in 0..<200 where store.hours != 16 { await Task.yield() }
        try await net.fail(server: "A", "projects/idleCompaction/set", APIError.rejected("busy"))
        await third
        try await net.fail(server: "A", "projects/idleCompaction/set", APIError.rejected("busy"))
        await fourth
        #expect(store.hours == 14)
    }

    @Test func aQueuedIdleWriteNeverReachesAServerPickedSince() async throws {
        let net = HeldCalls()
        let store = idle(net)
        async let first: Void = store.set(6)
        try await net.waitFor(server: "A", "projects/idleCompaction/set")
        async let second: Void = store.set(7)
        for _ in 0..<200 where store.hours != 7 { await Task.yield() }
        net.current = "B"
        try await net.answer(server: "A", "projects/idleCompaction/set", ["success": true])
        await first
        // Unblock a leaked write so the test fails instead of hanging.
        try await net.waitFor(server: "B", "projects/idleCompaction/set")
        if net.pending.contains(where: { $0.server == "B" }) {
            try await net.answer(server: "B", "projects/idleCompaction/set", ["success": true])
        }
        await second
        #expect(net.sent.map(\.server) == ["A"])
    }

    @Test func aHugeStoredIdleTimerReadsAsAYear() async throws {
        let net = HeldCalls()
        let store = idle(net)
        async let load: Void = store.load()
        try await net.answer(server: "A", "projects/idleCompaction/get", ["hours": .number(1e20)])
        await load
        #expect(store.hours == CompactionSettings.maxIdleHours)
    }

    @Test func idleHoursBelowOneSaveAsOne() async throws {
        let net = HeldCalls()
        let store = idle(net)
        async let set: Void = store.set(0)
        try await net.waitFor(server: "A", "projects/idleCompaction/set")
        #expect(net.pending.last?.body?["hours"] == 1)
        try await net.answer(server: "A", "projects/idleCompaction/set", ["success": true])
        await set
        #expect(store.hours == 1)
    }
}
