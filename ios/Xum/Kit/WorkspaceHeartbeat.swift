import Foundation
import Observation

/// The web's per-workspace heartbeat form (WorkspaceHeartbeatModal.tsx, useWorkspaceHeartbeat.ts):
/// what `workspace.heartbeat.get` returns, as drafts, and the `workspace.heartbeat.set` body.
struct WorkspaceHeartbeatForm: Equatable {
    enum Trigger: String, CaseIterable {
        case idle, interval

        var label: String {
            switch self {
            case .idle: "After inactivity (default)"
            case .interval: "Fixed schedule"
            }
        }

        var helper: String {
            switch self {
            case .idle: "Fires only after the workspace has been idle for the full interval."
            case .interval: "Fires on a fixed wall-clock cadence, regardless of activity."
            }
        }
    }

    enum WhenBusy: String, CaseIterable {
        case skip, toolEnd = "tool-end", turnEnd = "turn-end"

        /// The composer's queue-mode words, as the web reuses SEND_DISPATCH_MODES.
        var label: String {
            switch self {
            case .skip: "Skip"
            case .toolEnd: "Send after step"
            case .turnEnd: "Send after turn"
            }
        }

        var helper: String {
            switch self {
            case .skip: "Skips the check-in when the workspace is busy and waits for the next slot."
            case .toolEnd: "Queues the check-in into the current turn at the next tool boundary."
            case .turnEnd: "Queues the check-in to run as its own turn after the current one."
            }
        }
    }

    enum ContextMode: String, CaseIterable {
        case normal, compact, reset

        var label: String {
            switch self {
            case .normal: "Use existing context"
            case .compact: "Compact before heartbeat"
            case .reset: "Reset context before heartbeat"
            }
        }

        var helper: String {
            switch self {
            case .normal: "Send the heartbeat on the current request context."
            case .compact: "Runs a real compaction, then sends the heartbeat on the compacted context."
            case .reset: "Adds a visible context-reset marker, preserves history, and sends the heartbeat on a fresh request context without generating a summary."
            }
        }
    }

    static let minMinutes = HeartbeatSettings.minMinutes
    static let maxMinutes = HeartbeatSettings.maxMinutes

    var enabled = false
    /// No saved interval: the workspace follows the global default (#5692).
    var useDefaultInterval = true
    var intervalMinutes = String(HeartbeatSettings.defaultMinutes)
    var trigger: Trigger = .idle
    /// Nil is the unset default, which follows the trigger (resolveHeartbeatSchedulePolicy).
    var whenBusy: WhenBusy?
    var contextMode: ContextMode = .normal
    var message = ""

    init() {}

    /// `heartbeat.get`'s sparse settings (null for none); `defaultIntervalMs` is the global
    /// default the interval field shows while it follows it.
    init(saved: JSONValue?, defaultIntervalMs: Double?) {
        let saved = saved?.object
        enabled = saved?["enabled"]?.bool ?? false
        let intervalMs = saved?["intervalMs"]?.double
        useDefaultInterval = intervalMs == nil
        intervalMinutes = Self.formatMinutes(intervalMs ?? defaultIntervalMs)
        trigger = saved?["trigger"]?.string.flatMap(Trigger.init(rawValue:)) ?? .idle
        whenBusy = saved?["whenBusy"]?.string.flatMap(WhenBusy.init(rawValue:))
        contextMode = saved?["contextMode"]?.string.flatMap(ContextMode.init(rawValue:)) ?? .normal
        message = saved?["message"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    /// heartbeatIntervalMinutes.ts formatIntervalMinutes: rounded and clamped, the built-in
    /// default when unknown.
    static func formatMinutes(_ ms: Double?) -> String {
        guard let ms, ms.isFinite else { return String(HeartbeatSettings.defaultMinutes) }
        return String(clamp(Int((ms / 60_000).rounded())))
    }

    /// parseIntervalMinutes: digits only.
    static func parseMinutes(_ draft: String) -> Int? {
        let t = draft.trimmingCharacters(in: .whitespaces)
        guard t.wholeMatch(of: /\d+/) != nil else { return nil }
        return Int(t)
    }

    static func clamp(_ minutes: Int) -> Int { min(maxMinutes, max(minMinutes, minutes)) }

    /// Only an override needs checking: the global default was validated when it was saved.
    var validationError: String? {
        guard !useDefaultInterval else { return nil }
        guard let minutes = Self.parseMinutes(intervalMinutes) else {
            return "Heartbeat interval must be a whole number of minutes."
        }
        guard (Self.minMinutes...Self.maxMinutes).contains(minutes) else {
            return "Heartbeat interval must be between \(Self.minMinutes) and \(Self.maxMinutes) minutes."
        }
        return nil
    }

    /// The interval field's blur: a whole number outside the range snaps into it.
    mutating func clampInterval() {
        guard let minutes = Self.parseMinutes(intervalMinutes) else { return }
        intervalMinutes = String(Self.clamp(minutes))
    }

    /// What an unset when-busy does under the drafted trigger.
    var defaultWhenBusy: WhenBusy { trigger == .interval ? .turnEnd : .skip }
    var effectiveWhenBusy: WhenBusy { whenBusy ?? defaultWhenBusy }

    /// The `heartbeat.set` body, nil while the draft is invalid. Null clears a saved interval,
    /// trigger or when-busy back to the defaults; the idle trigger is never written, and an
    /// empty message clears the custom one.
    func setBody(workspaceId: String) -> JSONValue? {
        guard validationError == nil else { return nil }
        let interval: JSONValue = useDefaultInterval ? .null : Self.parseMinutes(intervalMinutes).map { .number(Double($0 * 60_000)) } ?? .null
        return [
            "workspaceId": .string(workspaceId),
            "enabled": .bool(enabled),
            "intervalMs": interval,
            "contextMode": .string(contextMode.rawValue),
            "trigger": trigger == .interval ? .string(trigger.rawValue) : .null,
            "whenBusy": whenBusy.map { .string($0.rawValue) } ?? .null,
            "message": .string(message.trimmingCharacters(in: .whitespacesAndNewlines)),
        ]
    }
}

/// Loads and saves one workspace's heartbeat for the sheet (useWorkspaceHeartbeat.ts).
@MainActor
@Observable
final class WorkspaceHeartbeatEditor {
    typealias Call = @MainActor (String, JSONValue?) async throws -> JSONValue

    /// HEARTBEAT_DEFAULT_MESSAGE_BODY, the placeholder when the server has no default prompt.
    static let builtInPrompt = "Check in on the current state of this workspace: review any pending work, check for stale context, and determine if any action is needed. If everything looks good, briefly confirm the workspace status."

    let workspaceId: String
    var form = WorkspaceHeartbeatForm()
    private(set) var loading = true
    /// Saving writes every field, so it waits for a successful read: saving a draft the server
    /// never filled would wipe the workspace's real settings.
    private(set) var loaded = false
    private(set) var saving = false
    var error: String?
    /// The configured global interval (else the built-in one); nil when the config did not load,
    /// so the sheet never states a default it does not know.
    private(set) var defaultIntervalMs: Double?
    private(set) var defaultPrompt: String?

    @ObservationIgnored private let call: Call

    init(workspaceId: String, call: @escaping Call) {
        self.workspaceId = workspaceId
        self.call = call
    }

    var canSave: Bool { loaded && !loading && !saving && form.validationError == nil }

    func load() async {
        loading = true
        defer { loading = false }
        let config = try? await call("config/getConfig", nil)
        if let config {
            defaultIntervalMs = config["heartbeatDefaultIntervalMs"]?.double ?? Double(HeartbeatSettings.defaultMinutes * 60_000)
            defaultPrompt = config["heartbeatDefaultPrompt"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines)
            if defaultPrompt?.isEmpty == true { defaultPrompt = nil }
        }
        do {
            let saved = try await call("workspace/heartbeat/get", ["workspaceId": .string(workspaceId)])
            form = WorkspaceHeartbeatForm(saved: saved, defaultIntervalMs: defaultIntervalMs)
            loaded = true
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Following the default again shows the default's minutes, as the web's checkbox does.
    func setUseDefaultInterval(_ on: Bool) {
        form.useDefaultInterval = on
        if on { form.intervalMinutes = WorkspaceHeartbeatForm.formatMinutes(defaultIntervalMs) }
    }

    /// True once saved; a refusal stays on the sheet as `error`.
    func save() async -> Bool {
        guard canSave, let body = form.setBody(workspaceId: workspaceId) else { return false }
        saving = true
        error = nil
        defer { saving = false }
        do {
            _ = try await call("workspace/heartbeat/set", body)
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }
}
