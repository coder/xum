import Testing
@testable import Xum

/// Number inputs and saved values outside Int's range clamp instead of trapping in `Int(_:)`.
struct SettingsNumbersTests {
    @Test func hugeTypedLimitsClampToTheRange() {
        #expect(SettingsNumbers.clamped("99999999999999999999", TaskSettings.parallelRange) == 256)
        #expect(SettingsNumbers.clamped("-99999999999999999999", TaskSettings.depthRange) == 1)
        #expect(SettingsNumbers.clamped("3.9", TaskSettings.depthRange) == 3)
        #expect(SettingsNumbers.clamped("abc", TaskSettings.depthRange) == nil)
    }

    @Test func aHugeHeartbeatIntervalClampsToTheMaximum() {
        #expect(HeartbeatSettings.intervalCall("99999999999999999999").body?["intervalMs"]?.double == Double(1440 * 60_000))
        #expect(HeartbeatSettings.intervalCall("-1e300").body?["intervalMs"]?.double == Double(5 * 60_000))
    }

    @Test func hugeSavedTaskLimitsClampToTheRange() {
        let t = TaskSettings(json: ["maxParallelAgentTasks": .number(1e20), "maxTaskNestingDepth": .number(-1e20)])
        #expect(t.maxParallelAgentTasks == 256)
        #expect(t.maxTaskNestingDepth == 1)
    }

    @Test func aContextWindowOfTwoToThe63IsRejected() {
        #expect(ModelSettings.parseContextWindow("9223372036854775808") == .failure(ModelSettings.EditError("Context window must be a positive integer")))
        #expect(ModelSettings.parseContextWindow("200000") == .success(200_000))
    }

    @Test func hugeSavedNumbersShowWithoutTrapping() {
        #expect(TerminalEditorSettingsView.number(1e20) == "1e+20")
        #expect(TerminalEditorSettingsView.number(13) == "13")
    }
}
