import Foundation

/// The web's Compaction Settings (ContextUsageIndicatorButton.tsx AutoCompactSettings): the usage
/// threshold per model in `userPreferences.ai.autoCompactionThresholdByModel`
/// (useAutoCompactionSettings.ts, ThresholdSlider.tsx) and idle compaction per project.
enum CompactionSettings {
    /// AUTO_COMPACTION_THRESHOLD_MAX and friends in src/common/constants/ui.ts.
    static let maxThreshold = 90
    static let disabledThreshold = 100
    static let effectiveMinThreshold = 10
    static let defaultThreshold = 70
    static let step = 5
    static let defaultIdleHours = 24

    /// The slider's stops: 0, 5, ... 90, then Off (the web's drag to the end).
    static let offStop = maxThreshold / step + 1

    /// The preference key: the raw model string, "default" without one.
    static func thresholdKey(_ model: String?) -> String { model ?? "default" }

    /// The stored percent for `model`; a missing or out-of-range entry reads as the default, as
    /// the backend resolves it (autoCompactionThreshold.ts).
    static func threshold(_ preferences: JSONValue?, model: String?) -> Int {
        guard let stored = preferences?.at(["ai", "autoCompactionThresholdByModel", thresholdKey(model)])?.double,
              stored.isFinite, stored >= 0, stored <= Double(disabledThreshold) else { return defaultThreshold }
        return Int(stored.rounded())
    }

    static func thresholdPath(_ model: String?) -> [String] {
        ["ai", "autoCompactionThresholdByModel", thresholdKey(model)]
    }

    static func stop(for threshold: Int) -> Int {
        threshold >= disabledThreshold ? offStop : min(max(threshold, 0), maxThreshold) / step
    }

    static func threshold(atStop stop: Int) -> Int {
        stop >= offStop ? disabledThreshold : max(stop, 0) * step
    }

    /// useAutoCompactionSettings: rollover needs token budget and memory, and yields to
    /// continuous compaction and to RLM under programmatic tool calling.
    static func rolloverEnabled(_ experiments: JSONValue?) -> Bool {
        func on(_ id: String) -> Bool { experiments?[id]?.bool == true }
        return on(Experiment.tokenBudget) && on(Experiment.memory) && !on(Experiment.continuousCompaction)
            && !(on(Experiment.programmaticToolCalling) && on(Experiment.rlm))
    }

    /// getContextBudgetFinalPoint (src/common/utils/compaction/contextBudget.ts) over the reserves
    /// of src/common/constants/contextBudget.ts.
    static func finalPoint(_ limit: Int) -> Int {
        let hardCeiling = limit - min(8_192, Int((Double(limit) * 0.25).rounded(.down)))
        let finalReserve = 2_048 + 2_000 + 3 * 2_048
        return max(hardCeiling - finalReserve, Int((Double(hardCeiling) / 2).rounded(.up)))
    }

    /// getEffectiveThreshold: in rollover mode the backend evaluates at least 10% and never past
    /// the final prompt zone of a known window.
    static func effectiveThreshold(_ threshold: Int, rollover: Bool, contextLimit: Int?) -> Double {
        guard rollover else { return Double(threshold) }
        let t = max(effectiveMinThreshold, threshold)
        guard t < disabledThreshold, let limit = contextLimit, limit > 0 else { return Double(t) }
        return min(Double(t), Double(finalPoint(limit)) / Double(limit) * 100)
    }

    /// getAutoCompactionLabel.
    static func label(_ threshold: Int, rollover: Bool, contextLimit: Int?) -> String {
        if rollover {
            guard threshold < disabledThreshold else { return "Automatic rollover disabled" }
            // Rounded down, so a clamped target is never overstated.
            let shown = (effectiveThreshold(threshold, rollover: true, contextLimit: contextLimit) * 10).rounded(.down) / 10
            return "Handoff target: \(SettingsNumbers.text(shown))%"
        }
        return threshold < disabledThreshold ? "Auto-compact at \(threshold)%" : "Auto-compact disabled"
    }

    static func getIdle(_ projectPath: String) -> SettingsCall {
        SettingsCall("projects/idleCompaction/get", ["projectPath": .string(projectPath)])
    }

    /// `hours` must be at least 1 (the route's schema); nil turns idle compaction off.
    static func setIdle(_ projectPath: String, hours: Int?) -> SettingsCall {
        SettingsCall("projects/idleCompaction/set", ["projectPath": .string(projectPath),
                                                     "hours": hours.map { .number(Double(max($0, 1))) } ?? .null])
    }

    /// The hours a turned-on switch saves: the last valid value, else the default.
    static func enabledHours(_ last: Int?) -> Int {
        guard let last, last >= 1 else { return defaultIdleHours }
        return last
    }
}

/// The project's idle compaction hours (useIdleCompactionHours.ts): optimistic writes, sent in
/// order, and a failed write reverts unless a newer one replaced it.
@MainActor
@Observable
final class IdleCompactionStore {
    typealias Call = @MainActor (SettingsCall) async throws -> JSONValue

    let projectPath: String
    /// nil while off.
    private(set) var hours: Int?
    private(set) var loaded = false
    /// The last hours it was on with, for the switch to turn back on with.
    private(set) var lastHours: Int?
    private let call: Call
    private var latest = 0
    private var chain: Task<Void, Never>?

    init(projectPath: String, call: @escaping Call) {
        self.projectPath = projectPath
        self.call = call
    }

    func load() async {
        guard let r = try? await call(CompactionSettings.getIdle(projectPath)) else { return }
        // A write made while the read ran is newer.
        guard latest == 0 else { return }
        apply(r["hours"]?.double.flatMap { $0.isFinite && $0 >= 1 ? Int($0.rounded()) : nil })
        loaded = true
    }

    func setEnabled(_ on: Bool) async {
        await set(on ? CompactionSettings.enabledHours(lastHours) : nil)
    }

    func set(_ next: Int?) async {
        let value = next.map { max($0, 1) }
        guard value != hours else { return }
        latest += 1
        let request = latest
        let previous = hours
        apply(value)
        let before = chain
        let task = Task { [call, projectPath] in
            await before?.value
            do {
                _ = try await call(CompactionSettings.setIdle(projectPath, hours: value))
            } catch {
                guard request == self.latest else { return }
                self.apply(previous)
            }
        }
        chain = task
        await task.value
    }

    private func apply(_ value: Int?) {
        hours = value
        if let value { lastHours = value }
    }
}
