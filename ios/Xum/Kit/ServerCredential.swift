import Foundation

/// How this device signs in to a server. Saved in `servers.json` so lists can label it without a
/// Keychain read; the secret itself lives only in Keychain.
enum CredentialKind: String, Codable, Sendable {
    /// The server runs without auth (`xum server --no-auth`).
    case none
    case token
    case githubSession
}

/// How this iPhone authenticates to one server.
enum ServerCredential: Equatable, Sendable {
    /// The server's shared auth token, sent as a bearer token (`xum server` prints it; connection links carry it).
    case token(String)
    /// This device's own session from the server's GitHub device-flow login, sent as a cookie.
    case githubSession(String)

    static let sessionCookieName = "mux_session"
    /// The server ends a session this long after it was created.
    static let sessionLifetime: TimeInterval = 30 * 24 * 60 * 60

    init?(kind: CredentialKind, secret: String) {
        switch kind {
        case .token: self = .token(secret)
        case .githubSession: self = .githubSession(secret)
        case .none: return nil
        }
    }

    var kind: CredentialKind {
        switch self {
        case .token: .token
        case .githubSession: .githubSession
        }
    }

    var secret: String {
        switch self {
        case .token(let s), .githubSession(let s): s
        }
    }

    /// Request headers for every transport the app uses (unary POST and the SSE stream are both
    /// plain HTTP requests to `/api`).
    var headers: [String: String] {
        switch self {
        case .token(let t):
            ["Authorization": "Bearer \(t)"]
        case .githubSession(let s):
            // The server accepts a session only from its session cookie, never as a bearer token.
            ["Cookie": "\(Self.sessionCookieName)=\(s.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? s)"]
        }
    }

    /// Last four characters, for "•••• a41f"; nil for a session.
    var hint: String? {
        if case .token(let t) = self { return String(t.suffix(4)) }
        return nil
    }

    func authorize(_ request: inout URLRequest) {
        for (k, v) in headers { request.setValue(v, forHTTPHeaderField: k) }
    }
}

/// Per-server secret storage, so tests need not touch the real Keychain.
protocol SecretStore {
    func secret(for id: String) -> String?
    /// False when the secret could not be stored.
    func save(_ secret: String, for id: String) -> Bool
    func delete(_ id: String)
}

struct KeychainSecretStore: SecretStore {
    func secret(for id: String) -> String? { Keychain.token(for: id) }
    func save(_ secret: String, for id: String) -> Bool { Keychain.save(token: secret, for: id) }
    func delete(_ id: String) { Keychain.delete(id: id) }
}
