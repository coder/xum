import Foundation

/// One settings write or read: the oRPC procedure and its JSON body. Built by pure functions so
/// the request shapes can be checked without a server.
struct SettingsCall: Equatable, Sendable {
    let procedure: String
    let body: JSONValue?

    init(_ procedure: String, _ body: JSONValue? = nil) {
        self.procedure = procedure
        self.body = body
    }
}

/// One choice of a settings picker.
struct SettingOption: Hashable {
    let value: String
    let label: String
}

/// Why typed text is not a value a setting takes.
struct SettingInputError: Error, Equatable {
    let message: String
    init(_ message: String) { self.message = message }
}

nonisolated extension JSONValue {
    /// RFC 7386 merge patch, as the server applies `config.updateUserPreferences` patches: objects
    /// merge key by key, `null` removes a key, anything else replaces.
    func mergePatched(with patch: JSONValue) -> JSONValue {
        guard case .object(let p) = patch else { return patch }
        var target = object ?? [:]
        for (key, value) in p {
            if value.isNull {
                target.removeValue(forKey: key)
            } else {
                target[key] = (target[key] ?? .null).mergePatched(with: value)
            }
        }
        return .object(target)
    }

    /// The value at a key path, e.g. `["appearance", "theme"]`.
    func at(_ path: [String]) -> JSONValue? {
        path.reduce(Optional(self)) { $0?[$1] }
    }

    /// A nested object holding `value` at `path`: the merge patch that sets one field.
    static func nested(_ path: [String], _ value: JSONValue) -> JSONValue {
        path.reversed().reduce(value) { .object([$1: $0]) }
    }

    /// `.string(s)` or `.null` for nil.
    static func optional(_ s: String?) -> JSONValue { s.map(JSONValue.string) ?? .null }
}

/// The web's top-level boolean config switches; each is `config.update<Name>({enabled})`
/// (src/common/orpc/schemas/api.ts `booleanToggleRoute`) read back as `getConfig().<field>`.
enum ConfigToggle: String, CaseIterable, Sendable {
    case chatTranscriptFullWidth, llmDebugLogs, keepScreenAwake, toolSearchEnabled, bashAiProxyEnabled, agentHeartbeatsEnabled

    var procedure: String {
        "config/update" + rawValue.prefix(1).uppercased() + rawValue.dropFirst()
    }
}

/// Request builders for every Settings option, mirroring the web's calls one for one.
enum SettingsCalls {
    static let getConfig = SettingsCall("config/getConfig")

    /// `config.updateUserPreferences` with one merge patch (src/browser/stores/AppConfigStore.ts).
    static func preferences(_ patch: JSONValue) -> SettingsCall {
        SettingsCall("config/updateUserPreferences", ["patches": [patch]])
    }

    static func preference(_ path: [String], _ value: JSONValue) -> SettingsCall {
        preferences(.nested(path, value))
    }

    static func toggle(_ toggle: ConfigToggle, _ enabled: Bool) -> SettingsCall {
        SettingsCall(toggle.procedure, ["enabled": .bool(enabled)])
    }

    static func experiment(_ id: String, _ enabled: Bool) -> SettingsCall {
        SettingsCall("experiments/set", ["experimentId": .string(id), "enabled": .bool(enabled)])
    }

    /// Terminal badge and editor configs are written whole: a partial object over a missing
    /// stored value fails the strict schema (TerminalEditorSection.tsx:193, :303).
    static func terminalBadge(_ b: TerminalBadge) -> SettingsCall {
        preference(["appearance", "terminalBadgeConfig"], [
            "enabled": .bool(b.enabled), "template": .string(b.template), "position": .string(b.position),
            "opacity": .number(b.opacity), "fontSize": .number(b.fontSize),
        ])
    }

    static func editor(_ editor: String, customCommand: String?) -> SettingsCall {
        let trimmed = customCommand?.trimmed
        return preference(["appearance", "editorConfig"], [
            "editor": .string(editor), "customCommand": .optional(trimmed?.isEmpty == false ? customCommand : nil),
        ])
    }

    /// `config.saveConfig` with only the behavior slice of taskSettings, so a stale copy of
    /// agentAiDefaults never overwrites the Agents page (TasksSection.tsx:234).
    static func taskSettings(_ t: TaskSettings) -> SettingsCall {
        SettingsCall("config/saveConfig", ["taskSettings": [
            "maxParallelAgentTasks": .number(Double(t.maxParallelAgentTasks)),
            "maxTaskNestingDepth": .number(Double(t.maxTaskNestingDepth)),
            "proposePlanImplementReplacesChatHistory": .bool(t.planImplementReplaces),
            "preserveSubagentsUntilArchive": true,
        ]])
    }

    /// The compaction strategy is two experiment flags, written off before on so a pair is never
    /// left both on (CompactionStrategySetting.tsx:43).
    static func compactionStrategy(_ s: CompactionStrategy) -> [SettingsCall] {
        var calls: [SettingsCall] = []
        if s != .tokenBudget { calls.append(experiment(Experiment.tokenBudget, false)) }
        if s != .continuous { calls.append(experiment(Experiment.continuousCompaction, false)) }
        if s == .tokenBudget { calls.append(experiment(Experiment.tokenBudget, true)) }
        if s == .continuous { calls.append(experiment(Experiment.continuousCompaction, true)) }
        return calls
    }
}

extension SettingsCalls {
    static let getSSHHost = SettingsCall("server/getSshHost")

    /// An empty host clears it (TerminalEditorSection.tsx:387).
    static func setSSHHost(_ host: String) -> SettingsCall {
        SettingsCall("server/setSshHost", ["sshHost": .optional(host.isEmpty ? nil : host)])
    }
}

/// The agent choices of the Behavior and Agents pages (TasksSection.tsx:738, TasksSection.agents.ts).
enum AgentChoices {
    static func load(_ client: APIClient, discovery: JSONValue) async -> [AgentDescriptor]? {
        guard let res = try? await client.call("agents/list", discovery) else { return nil }
        return (res.array ?? []).compactMap(AgentDescriptor.init(json:))
    }

    /// The agent new chats start on (useDraftWorkspaceSettings over agentIds.ts): the Settings
    /// default trimmed and lowercased, Exec when unset, and a removed built-in (`ask`, `auto`,
    /// `mux`) maps to Exec unless the server still lists an agent of that id.
    static func resolveDefaultAgent(_ raw: String?, available: [String] = []) -> String {
        let id = raw?.trimmed.lowercased() ?? ""
        if id.isEmpty { return "exec" }
        if ["ask", "auto", "mux"].contains(id), !available.contains(where: { $0.lowercased() == id }) { return "exec" }
        return id
    }

    /// UI-selectable agents by name; a stored agent that is not listed stays first as unavailable.
    static func defaultAgentOptions(_ agents: [AgentDescriptor], current: String) -> [SettingOption] {
        var options = agents.filter(\.uiSelectable)
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
            .map { SettingOption(value: $0.id, label: $0.name) }
        if !options.contains(where: { $0.value == current }) {
            options.insert(SettingOption(value: current, label: "\(current) (unavailable)"), at: 0)
        }
        return options
    }
}

/// Experiment IDs the Settings pages read (src/common/constants/experiments.ts).
enum Experiment {
    static let memory = "memory"
    static let memoryConsolidation = "memory-consolidation"
    static let continuousCompaction = "continuous-compaction"
    static let tokenBudget = "tokenBudget"
    static let autoModelRouting = "auto-model-routing"
    static let artifacts = "artifacts"
    static let configurableBindURL = "configurable-bind-url"
}

enum CompactionStrategy: String, CaseIterable {
    case summarize, continuous, tokenBudget = "token-budget"

    var label: String {
        switch self {
        case .summarize: "Summarize"
        case .continuous: "Continuous"
        case .tokenBudget: "Token Budget"
        }
    }

    /// Legacy both-on resolves to continuous; a saved Token Budget without Memory shows Summarize.
    static func resolve(continuous: Bool, tokenBudget: Bool, memory: Bool) -> CompactionStrategy {
        if continuous { return .continuous }
        return tokenBudget && memory ? .tokenBudget : .summarize
    }
}

/// `userPreferences.appearance.terminalBadgeConfig`, normalized like `normalizeTerminalBadgeConfig`.
struct TerminalBadge: Equatable {
    var enabled = false
    var template = "{workspace} · {tab}"
    var position = "top-right"
    var opacity = 0.4
    var fontSize = 16.0

    static let positions = ["top-left", "top-right", "bottom-left", "bottom-right"]

    init() {}

    init(json: JSONValue?) {
        guard let json, json.object != nil else { return }
        if let b = json["enabled"]?.bool { enabled = b }
        if let t = json["template"]?.string { template = t }
        if let p = json["position"]?.string, Self.positions.contains(p) { position = p }
        if let o = json["opacity"]?.double, o > 0, o <= 1 { opacity = o }
        if let f = json["fontSize"]?.double, f > 0 { fontSize = f }
    }
}

/// The behavior slice of `taskSettings`, clamped like `normalizeTaskSettings` (src/common/types/tasks.ts).
struct TaskSettings: Equatable {
    static let parallelRange = 1...256
    static let depthRange = 1...5
    var maxParallelAgentTasks = 32
    var maxTaskNestingDepth = 5
    var planImplementReplaces = false

    init() {}

    init(json: JSONValue?) {
        if let n = json?["maxParallelAgentTasks"]?.double, n.isFinite {
            maxParallelAgentTasks = SettingsNumbers.clamp(n.rounded(.towardZero), Self.parallelRange)
        }
        if let n = json?["maxTaskNestingDepth"]?.double, n.isFinite {
            maxTaskNestingDepth = SettingsNumbers.clamp(n.rounded(.towardZero), Self.depthRange)
        }
        planImplementReplaces = json?["proposePlanImplementReplacesChatHistory"]?.bool ?? false
    }
}

/// Where a settings write was made, which decides where its failure shows.
enum SettingsWriteOrigin: Sendable, Equatable {
    case settingsPage
    /// A chat's own controls (its bell, its compaction card), by workspace id.
    case chat(String)
    /// A sheet's own controls (the analytics filters): its failure is not a Settings page's.
    case sheet
}

/// A failed write made from a chat, shown only in that chat. Each failure gets a new id, so a
/// repeat shows again.
struct ChatSaveFailure: Equatable, Sendable {
    let id: Int
    let workspaceId: String
    let text: String
    let failedAt: Date

    /// As the web's toast, the notice times out from the failure, not from when the chat shows it:
    /// a failure that lands after you left the chat must not greet you whenever you return.
    static let shownFor: TimeInterval = 4
    var expiresAt: Date { failedAt.addingTimeInterval(Self.shownFor) }
}

/// The current server's `config.getConfig` snapshot plus writes that update it optimistically and
/// then re-read it, as the web's AppConfigStore does after each `onConfigChanged`.
@MainActor
@Observable
final class ServerSettingsStore: RPCClient {
    private var snapshot: (server: String?, value: JSONValue)?
    var config: JSONValue? { snapshot?.server == currentServerID() ? snapshot?.value : nil }
    private(set) var loadError: String?
    /// The last failed write, shown by the page that made it.
    var saveError: String?
    /// AppConfigStore's copy for a chat write the server rejected: Settings shows none.
    static let experimentMissingText = "This server's Xum version doesn't have this experiment. Update the server in Settings › Server › Updates to use it."
    /// The last failed write made from a chat, shown there for a moment with the web's
    /// AppConfigStore copy.
    private var chatSaveFailure: ChatSaveFailure?
    private var chatSaveFailureSeq = 0
    static let chatSaveFailureText = "Settings could not be saved"
    /// AppConfigStore says this when the request was cut off: the server may still have applied it.
    static let chatSaveUnconfirmedText = "Connection lost: settings may not have been saved"

    func chatSaveFailure(in workspaceId: String, at now: Date = Date()) -> ChatSaveFailure? {
        guard let failure = chatSaveFailure, failure.workspaceId == workspaceId, now < failure.expiresAt else { return nil }
        return failure
    }

    /// AppConfigStore's `isAbortError` test: with no answer from the server, the write may have landed.
    private static func chatSaveFailureMessage(for error: Error) -> String {
        if case .transport? = error as? APIError { chatSaveUnconfirmedText } else { chatSaveFailureText }
    }

    /// A Settings write the server rejected as unknown input (experiments/set on an older
    /// server) gets the update-the-server copy; anything else keeps the error's own text.
    private static func saveFailureMessage(for error: Error) -> String {
        if APIError.validationIssue(error, path: ["experimentId"]) { experimentMissingText }
        else { error.localizedDescription }
    }

    func dismissChatSaveFailure(_ id: Int) {
        if chatSaveFailure?.id == id { chatSaveFailure = nil }
    }
    private let request: RPCCall
    /// Writes run one after another so a quick toggle back cannot land before the toggle it
    /// reverses (the web serializes its config writes the same way).
    private var chain: Task<Bool, Never>?

    /// The server the calls go to now. A reply from an earlier server is dropped.
    let currentServerID: @MainActor () -> String?

    /// A Settings page re-read `providers.getConfig` from the current server.
    let onProvidersLoaded: @MainActor (JSONValue) -> Void

    init(callRaw: @escaping RPCCall, currentServerID: @escaping @MainActor () -> String? = { nil },
         onProvidersLoaded: @escaping @MainActor (JSONValue) -> Void = { _ in }) {
        request = callRaw
        self.currentServerID = currentServerID
        self.onProvidersLoaded = onProvidersLoaded
    }

    func perform(_ c: SettingsCall) async throws -> JSONValue {
        try await call(c.procedure, c.body)
    }

    /// Waits for a sign-in the user finishes in a browser. iOS drops the waiting request while
    /// another app is in front (a password manager), and a proxy ends one that idles too long, so a
    /// lost request asks again. The server forgets a flow that ended meanwhile: then `isSignedIn`
    /// says how it went.
    func waitForSignIn(_ wait: SettingsCall, retryDelay: Duration = .seconds(1), isSignedIn: () async -> Bool) async throws {
        var losses = 0
        while true {
            do {
                _ = try await perform(wait)
                return
            } catch let error as APIError {
                switch error {
                case .transport where losses < 10, .http(502...504, _) where losses < 10, .http(524, _) where losses < 10:
                    losses += 1
                    try await Task.sleep(for: retryDelay)
                case .rejected(let reason) where losses > 0 && reason.hasSuffix("flow not found"):
                    if await isSignedIn() { return }
                    throw APIError.rejected("The sign-in did not finish. Try again.")
                default:
                    throw error
                }
            }
        }
    }

    func performResult(_ c: SettingsCall) async throws -> JSONValue {
        try await callRaw(c.procedure, c.body)
    }

    /// A reply that lands after a server switch belongs to a page that is gone.
    func callRaw(_ procedure: String, _ body: JSONValue?) async throws -> JSONValue {
        let server = currentServerID()
        let result = try await request(procedure, body)
        guard currentServerID() == server else { throw CancellationError() }
        return result
    }

    var preferences: JSONValue { config?["userPreferences"] ?? .object([:]) }

    func preference(_ path: [String]) -> JSONValue? { preferences.at(path) }

    func bool(_ toggle: ConfigToggle) -> Bool { config?[toggle.rawValue]?.bool == true }

    func experiment(_ id: String) -> Bool { config?["experiments"]?[id]?.bool == true }

    // The catalog, live subscription and settings pages can all start a read. A late response
    // must not undo a write, including its post-write reconciliation.
    // A cancelled or failed refresh must not supersede an earlier successful one.
    @ObservationIgnored private var nextRevision = 0
    @ObservationIgnored private var publishedRevision = 0

    func reset() {
        // A reconnect can replace the credentials or catalog even when the server ID is unchanged.
        nextRevision += 1
        publishedRevision = nextRevision
        snapshot = nil
        loadError = nil
        saveError = nil
        chatSaveFailure = nil
    }

    func load(serverID: String?, reportFailure: Bool = true) async {
        guard currentServerID() == serverID else { return }
        nextRevision += 1
        let revision = nextRevision
        do {
            let fresh = try await perform(SettingsCalls.getConfig)
            guard revision > publishedRevision, !Task.isCancelled else { return }
            publishedRevision = revision
            snapshot = (serverID, fresh)
            loadError = nil
        } catch {
            guard reportFailure, currentServerID() == serverID, revision > publishedRevision,
                  !Task.isCancelled, !APIClient.isCancellation(error) else { return }
            loadError = error.localizedDescription
        }
    }

    /// Sends `calls` in order after `optimistic` updates the snapshot; a failure restores the
    /// last server value and keeps the error for the page. A write made from a chat (its bell,
    /// its compaction card) passes `.chat`: its failure is not a Settings page's, so a page
    /// opened later must not show it; the chat shows `chatSaveFailure` instead.
    /// Returns whether every call succeeded: callers must read this, not `saveError`, because
    /// the alert's OK dismisses the presentation state while the write is still settling.
    @discardableResult
    func send(_ calls: [SettingsCall], from origin: SettingsWriteOrigin = .settingsPage, optimistic: ((inout JSONValue) -> Void)? = nil) async -> Bool {
        let server = currentServerID()
        nextRevision += 1
        publishedRevision = nextRevision
        if var c = config, let optimistic {
            optimistic(&c)
            snapshot = (server, c)
        }
        let previous = chain
        let task = Task { () -> Bool in
            _ = await previous?.value
            // Writes made for a server must not reach the one picked since.
            guard self.currentServerID() == server else { return false }
            var succeeded = false
            do {
                for c in calls {
                    _ = try await self.perform(c)
                }
                if origin == .settingsPage { self.saveError = nil }
                succeeded = true
            } catch {
                guard self.currentServerID() == server else { return false }
                switch origin {
                case .settingsPage: self.saveError = Self.saveFailureMessage(for: error)
                case .chat(let workspaceId):
                    self.chatSaveFailureSeq += 1
                    self.chatSaveFailure = ChatSaveFailure(id: self.chatSaveFailureSeq, workspaceId: workspaceId,
                                                           text: Self.chatSaveFailureMessage(for: error), failedAt: Date())
                case .sheet:
                    break
                }
            }
            await self.load(serverID: server, reportFailure: false)
            return succeeded
        }
        chain = task
        return await task.value
    }

    @discardableResult
    func send(_ call: SettingsCall, from origin: SettingsWriteOrigin = .settingsPage, optimistic: ((inout JSONValue) -> Void)? = nil) async -> Bool {
        await send([call], from: origin, optimistic: optimistic)
    }

    /// `send` with a merge patch of the config as its optimistic update.
    @discardableResult
    func send(_ call: SettingsCall, from origin: SettingsWriteOrigin = .settingsPage, patch: JSONValue) async -> Bool {
        await send([call], from: origin) { $0 = $0.mergePatched(with: patch) }
    }

    /// `send` of a call that replaces `field` whole: a merge would keep the keys `value` dropped.
    @discardableResult
    func send(_ call: SettingsCall, replacing field: String, with value: JSONValue) async -> Bool {
        await send([call]) { $0 = $0.mergePatched(with: [field: .null]).mergePatched(with: [field: value]) }
    }

    func setPreference(_ path: [String], _ value: JSONValue, from origin: SettingsWriteOrigin = .settingsPage) async {
        await patchPreferences(JSONValue.nested(path, value), from: origin)
    }

    func patchPreferences(_ patch: JSONValue, from origin: SettingsWriteOrigin) async {
        // A chat can edit a preference before the initial snapshot arrives. Never redirect
        // that write to another server if the user switches while it loads.
        let server = currentServerID()
        if config == nil { await load(serverID: server) }
        guard currentServerID() == server else { return }
        await send(SettingsCalls.preferences(patch), from: origin, patch: ["userPreferences": patch])
    }

    func setToggle(_ toggle: ConfigToggle, _ enabled: Bool) async {
        await send(SettingsCalls.toggle(toggle, enabled), patch: [toggle.rawValue: .bool(enabled)])
    }
}

enum SettingsNumbers {
    /// The web's commit rule for limit inputs: any finite number is floored and clamped; empty
    /// or non-numeric text gives nil (keep the saved value).
    nonisolated static func clamped(_ text: String, _ range: ClosedRange<Int>) -> Int? {
        guard let d = Double(text.trimmingCharacters(in: .whitespaces)), d.isFinite else { return nil }
        return clamp(d.rounded(.down), range)
    }

    /// Clamps in Double space: `Int(_:)` traps on a finite value outside Int's range.
    nonisolated static func clamp(_ d: Double, _ range: ClosedRange<Int>) -> Int {
        Int(min(max(d, Double(range.lowerBound)), Double(range.upperBound)))
    }

    /// An integral value as an integer, else as typed (a huge one keeps Double's form).
    nonisolated static func text(_ d: Double) -> String {
        d == d.rounded() && abs(d) < 1e15 ? String(Int(d)) : String(d)
    }
}
