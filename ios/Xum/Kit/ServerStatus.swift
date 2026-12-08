import Foundation

/// Why a server that answers will not let this device in.
enum SignInReason: Equatable, Sendable {
    /// Nothing stored: a new device, a restored backup or a sign-out.
    case noCredential
    /// The server answered 401 to what was sent.
    case rejected
    /// A GitHub session older than the server's 30 days.
    case expired
}

/// The one status vocabulary (docs/01 §2): Connected, Checking, Sign-in needed, Offline.
enum ServerStatus: Equatable, Sendable {
    case checking
    case connected(latencyMs: Int, version: String, degraded: Bool)
    case signInNeeded(SignInReason)
    /// `plainHTTPOnly`: the only address that answered is plain HTTP the user has not allowed.
    case offline(since: Date, plainHTTPOnly: URL?)
    /// A server reached through Coder: Coder wants this device to sign in to it (again).
    case coderSignInNeeded
    /// A server reached through Coder whose workspace is stopped (or failed to start).
    case workspaceStopped
    /// A server reached through Coder whose workspace is starting or stopping.
    case workspaceStarting

    var label: String { label(now: Date()) }

    func label(now: Date) -> String {
        switch self {
        case .checking: "Checking…"
        case .connected(_, _, let degraded): degraded ? "Connected · degraded" : "Connected"
        case .signInNeeded: "Sign-in needed"
        case .offline(let since, _): "Offline since \(RelativeTime.short(since, now: now))"
        case .coderSignInNeeded: "Coder sign-in needed"
        case .workspaceStopped: "Workspace stopped"
        case .workspaceStarting: "Workspace starting"
        }
    }

    var isConnected: Bool { if case .connected = self { true } else { false } }
    var isOffline: Bool { if case .offline = self { true } else { false } }
    var signInReason: SignInReason? { if case .signInNeeded(let r) = self { r } else { nil } }
    var latencyMs: Int? { if case .connected(let ms, _, _) = self { ms } else { nil } }
    var version: String? { if case .connected(_, let v, _) = self { v } else { nil } }
}

extension RelativeTime {
    /// `just now`, `12 s ago`, `4m ago`, `2h ago`, then the short date.
    static func ago(_ date: Date, now: Date = Date()) -> String {
        let s = now.timeIntervalSince(date)
        if s < 10 { return "just now" }
        if s < 60 { return "\(Int(s)) s ago" }
        if s < 86400 { return "\(short(date, now: now)) ago" }
        return short(date, now: now)
    }
}
