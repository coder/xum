import Foundation

/// The kinds of local alert, one Settings toggle each.
enum AlertKind: String, CaseIterable, Sendable {
    case finished, needsYou, failed

    /// `@AppStorage` key of the toggle; every kind is on by default.
    var settingKey: String { "xum.notifications.\(rawValue)" }

    var label: String {
        switch self {
        case .finished: "A turn finishes"
        case .needsYou: "An agent needs you"
        case .failed: "A turn fails"
        }
    }

    var detail: String {
        switch self {
        case .finished: "The agent stopped and is waiting for your next message."
        case .needsYou: "A question, a plan ready to review or a command to approve."
        case .failed: "The turn ended with an error."
        }
    }

    static func enabled(in defaults: UserDefaults = .standard) -> Set<AlertKind> {
        Set(allCases.filter { defaults.object(forKey: $0.settingKey) as? Bool ?? true })
    }
}

struct LocalAlert: Equatable, Sendable {
    var workspaceId: String
    var kind: AlertKind
    var title: String
    var body: String

    /// One alert per workspace: a newer one replaces the older in Notification Center.
    var identifier: String { "workspace.\(workspaceId)" }
}

/// What a workspace's chat says about the user, from one look at it.
struct WorkspaceObservation: Equatable, Sendable {
    var attention: Attention?
    /// The last assistant text of the turn, for the finished-turn body.
    var finalText: String?
    /// The turn that ended was a compaction (the web never notifies for those).
    var wasCompaction = false
}

/// Local alert decisions. Each workspace's last observation is remembered; only a live change
/// against it alerts. State that was already there when the app launched or reconnected is
/// recorded with `snapshot`, never alerted.
struct AlertTracker {
    private(set) var seen: [String: Attention?] = [:]

    /// Records the state without alerting (launch, reconnect, any rescan that is not live).
    mutating func snapshot(_ workspaceId: String, _ attention: Attention?) {
        seen[workspaceId] = .some(attention)
    }

    mutating func forget(_ workspaceId: String) { seen.removeValue(forKey: workspaceId) }

    /// A live observation. `turnEnded` is true when this client saw the workspace stop streaming;
    /// false for changes seen while it still streams (a blocking question, a sandbox approval).
    mutating func observe(_ workspaceId: String, _ now: WorkspaceObservation, turnEnded: Bool,
                          workspace: Workspace?, onScreen: Bool, enabled: Set<AlertKind>,
                          notify: Bool = true) -> LocalAlert? {
        let known = seen[workspaceId]
        seen[workspaceId] = .some(now.attention)
        // Without a turn end, an unseen workspace's state is not news: record it as a snapshot.
        guard turnEnded || known != nil else { return nil }
        let previous = known ?? nil
        guard let kind = Self.kind(previous: previous, now: now, turnEnded: turnEnded) else { return nil }
        // The workspace's notify-on-response (WorkspaceMenuBar) silences only the response-complete
        // alert, like the web (App.tsx gates that notification alone): needs-you and failed
        // still reach the user on a muted workspace.
        guard kind != .finished || notify else { return nil }
        // Side chats are part of their main chat's flow (App.tsx skips them). Sub-agents alert:
        // they can ask the user questions.
        guard let workspace, !workspace.isSideChat, !onScreen, enabled.contains(kind) else { return nil }
        return LocalAlert(workspaceId: workspaceId, kind: kind, title: workspace.displayName, body: Self.body(now))
    }

    static func kind(previous: Attention?, now: WorkspaceObservation, turnEnded: Bool) -> AlertKind? {
        switch now.attention {
        case let a? where a.isWaiting:
            return a != previous ? .needsYou : nil
        case .error?:
            // Each turn that ends in an error is a new failure, even with the same message.
            return turnEnded || now.attention != previous ? .failed : nil
        default:
            return turnEnded && !now.wasCompaction ? .finished : nil
        }
    }

    /// responseCompletionMetadata.ts getResponseCompleteNotificationBody for a finished turn.
    static func body(_ now: WorkspaceObservation) -> String {
        switch now.attention {
        case .question(let q)?: return q.isEmpty ? "Waiting on you · question" : q
        case .planReady(let title)?: return "Plan ready: \(title)"
        case .approval(let line)?: return line.isEmpty ? "Waiting on you · approval" : "Approve: \(line)"
        case .error(let m)?: return m
        case nil:
            guard let t = now.finalText?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return "Response complete" }
            return t.count > 200 ? String(t.prefix(197)) + "…" : t
        }
    }
}
