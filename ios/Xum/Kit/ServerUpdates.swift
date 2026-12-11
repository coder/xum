import Foundation
import Observation

/// The server's update state machine, hand-decoded from `update.onStatus`
/// (src/common/orpc/schemas/stream.ts UpdateStatusSchema). The server adds cases over time, so an
/// unknown `type` or a payload missing what its screen needs decodes to nothing and the page keeps
/// the state it had.
enum UpdatePhase: String, Equatable, Sendable {
    case check, download, install
}

struct RestartBlocker: Equatable, Sendable {
    var kind: String
    var count: Int
    var workspaceNames: [String]
}

enum UpdateChannel: String, Equatable, Sendable {
    case stable, nightly, npm

    /// src/constants/updateChannels.ts UPDATE_CHANNEL_LABELS.
    var label: String {
        switch self {
        case .stable: "Stable"
        case .nightly: "Nightly"
        case .npm: "Newest npm"
        }
    }

    /// AboutDialog.tsx channelDescriptions.
    var description: String {
        switch self {
        case .stable: "Official releases only."
        case .nightly: "Nightly pre-release builds from main."
        case .npm: "Most recently published npm package, including pre-releases."
        }
    }

    static func decode(_ json: JSONValue?) -> UpdateChannel? {
        json?.string.flatMap(UpdateChannel.init(rawValue:))
    }
}

enum UpdateStatus: Equatable, Sendable {
    case idle
    case checking
    case available(version: String)
    case upToDate
    case unsupported(reason: String)
    case installBlocked(version: String, blockers: [RestartBlocker])
    case downloading(percent: Double?)
    case downloaded(version: String)
    case restarting(version: String)
    case error(phase: UpdatePhase, message: String)

    static func decode(_ json: JSONValue?) -> UpdateStatus? {
        // Every case returns explicitly: a single statement body makes this a statement switch and
        // the bare expression cases would lose their contextual type.
        switch json?["type"]?.string {
        case "idle": return .idle
        case "checking": return .checking
        case "available": return json?["info"]?["version"]?.string.map { .available(version: $0) }
        case "up-to-date": return .upToDate
        case "unsupported": return json?["reason"]?.string.map { .unsupported(reason: $0) }
        case "install-blocked":
            guard let version = json?["info"]?["version"]?.string else { return nil }
            let blockers = (json?["blockers"]?.array ?? []).compactMap(blocker)
            return .installBlocked(version: version, blockers: blockers)
        case "downloading":
            let p = json?["percent"]
            if p?.isNull == true { return .downloading(percent: nil) }
            return .downloading(percent: p?.double)
        case "downloaded": return json?["info"]?["version"]?.string.map { .downloaded(version: $0) }
        case "restarting": return json?["info"]?["version"]?.string.map { .restarting(version: $0) }
        case "error":
            guard let message = json?["message"]?.string, let phase = json?["phase"]?.string,
                  let p = UpdatePhase(rawValue: phase) else { return nil }
            return .error(phase: p, message: message)
        default: return nil
        }
    }

    /// A blocker entry the server may extend later: what the screen needs (kind, count) is
    /// required, the rest is optional, and an entry missing either is dropped.
    private static func blocker(_ json: JSONValue) -> RestartBlocker? {
        guard let kind = json["kind"]?.string, let count = json["count"]?.int else { return nil }
        let names = (json["workspaceNames"]?.array ?? []).compactMap(\.string)
        return RestartBlocker(kind: kind, count: count, workspaceNames: names)
    }
}

/// Copy for the blocked-install list, matching the web dialog (AboutDialog.tsx blockerLabels and
/// formatBlockerWorkspaceNames). A kind the server added after this build shows as its raw name.
enum ServerUpdates {
    static let blockerLabels: [String: String] = [
        "active-streams": "Active streams",
        "pending-turns": "Pending turns",
        "workspace-inits": "Workspaces still initializing",
        "workspace-lifecycle": "Workspaces being archived, removed, forked, or staged",
        "workflows": "Workflow runs in progress",
        "projects": "Projects being cloned or created",
        "requests": "Requests in flight",
        "desktop-sessions": "Live desktop sessions",
        "queued-messages": "Sessions with queued messages",
        "held-inputs": "Sessions with unsent messages",
        "auto-retries": "Pending auto-retries",
        "terminals": "Open terminals",
        "background-processes": "Running background processes",
    ]

    static func blockerLabel(_ kind: String) -> String { blockerLabels[kind] ?? kind }

    /// The backend already cut each name (nameRestartBlockerWorkspaces); the dialog shows three and
    /// counts the rest.
    static let maxBlockerWorkspaceNames = 3

    static func formatBlockerWorkspaceNames(_ names: [String]) -> String {
        guard !names.isEmpty else { return "" }
        let shown = names.prefix(maxBlockerWorkspaceNames)
        let list = shown.joined(separator: ", ")
        let hidden = names.count - shown.count
        return hidden > 0 ? "\(list) and \(hidden) more" : list
    }
}

/// The Updates controls of the server page, driven by the same routes the web About dialog uses:
/// `update.getChannel` up front, then the `update.onStatus` stream for everything else. The stream
/// is followed with the web store's backoff so a server restart brings the fresh state once the
/// connection is back (the reconnect itself is ServerStore's).
@MainActor
@Observable
final class ServerUpdatesStore {
    typealias Call = @MainActor (String, JSONValue?) async throws -> JSONValue
    typealias Subscribe = @MainActor (String, JSONValue?) -> AsyncThrowingStream<JSONValue, Error>

    enum PendingAction: Equatable {
        case check, download, install, forceInstall
    }

    private(set) var status: UpdateStatus = .idle
    private(set) var channel: UpdateChannel?
    private(set) var channelLoading = false
    private(set) var supportedChannels: [UpdateChannel] = []
    private(set) var pendingAction: PendingAction?

    @ObservationIgnored private let call: Call
    @ObservationIgnored private let subscribe: Subscribe

    init(call: @escaping Call, subscribe: @escaping Subscribe) {
        self.call = call
        self.subscribe = subscribe
    }

    convenience init(client: APIClient) {
        self.init(call: { try await client.call($0, $1) }, subscribe: { client.subscribe($0, $1) })
    }

    /// What the screen offers for each state: the buttons the web dialog shows per status.
    struct Offers: Equatable {
        var checks = false
        var downloads = false
        var installs = false
        var forcesInstalls = false
        var retriesDownload = false
        var retriesInstall = false
        var checksAgain = false
    }

    static func offers(for status: UpdateStatus) -> Offers {
        var o = Offers()
        // The web dialog renders the check button in every state but unsupported; it only disables
        // it while a check or a restart runs, and on an error it keeps it beside the retry button.
        o.checks = true
        switch status {
        case .available:
            o.downloads = true
        case .downloaded:
            o.installs = true
        case .installBlocked:
            o.installs = true
            o.forcesInstalls = true
        case .error(let phase, _):
            o.retriesDownload = phase == .download
            o.retriesInstall = phase == .install
            o.checksAgain = true
        case .unsupported:
            o.checks = false
        case .idle, .checking, .downloading, .restarting, .upToDate:
            break
        }
        return o
    }

    var offers: Offers { Self.offers(for: status) }

    var isRestarting: Bool { if case .restarting = status { return true }; return false }
    var isCheckError: Bool { if case .error(.check, _) = status { return true }; return false }

    /// AboutDialog.tsx's error line: the phase names which run failed.
    static func errorText(_ phase: UpdatePhase, _ message: String) -> String {
        switch phase {
        case .download: "Download failed: \(message)"
        case .install: "Install failed: \(message)"
        case .check: "Update check failed: \(message)"
        }
    }

    /// A check, download or install the server no-ops (one is already running) emits no event for,
    /// so the flag clears with the call like the web's `.finally` does.
    private func run(_ action: PendingAction, _ procedure: String, _ body: JSONValue?) async {
        pendingAction = action
        do { _ = try await call(procedure, body) } catch {}
        if pendingAction == action { pendingAction = nil }
    }

    func checkForUpdates() async {
        await run(.check, "update/check", ["source": .string("manual")])
    }

    func download() async {
        await run(.download, "update/download", nil)
    }

    func install(force: Bool = false) async {
        await run(force ? .forceInstall : .install, "update/install", force ? ["force": true] : nil)
    }

    func setChannel(_ channel: UpdateChannel) async {
        // The web (handleChannelChange) sets the channel only after the call answers and blocks
        // another change while one is in flight, so a failed call cannot leave the picker on a
        // channel the server refused.
        guard !channelLoading else { return }
        channelLoading = true
        defer { channelLoading = false }
        do {
            _ = try await call("update/setChannel", ["channel": .string(channel.rawValue)])
            self.channel = channel
        } catch {}
    }

    /// Loads the channel and follows the status stream until cancelled, again after a drop with
    /// the ActivityLineStore's backoff (the server restarts mid-stream on an install).
    func follow() async {
        await loadChannel()
        var delay: UInt64 = 1
        while !Task.isCancelled {
            do {
                for try await event in subscribe("update/onStatus", nil) {
                    delay = 1
                    if let next = UpdateStatus.decode(event) { status = next }
                }
            } catch {}
            if Task.isCancelled { return }
            try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
            delay = min(delay * 2, 30)
        }
    }

    /// A server without the routes (or an old one) keeps the page's defaults rather than an error
    /// row: the update controls are only offered while the API answers.
    private func loadChannel() async {
        if let answer = try? await call("update/getChannel", nil),
           let c = UpdateChannel.decode(answer["channel"]) {
            channel = c
            supportedChannels = (answer["supportedChannels"]?.array ?? []).compactMap(UpdateChannel.decode)
        }
    }
}
