import Foundation

/// What a server's Keychain item holds. Saved in `servers.json` so lists can label it without a
/// Keychain read; the secret itself lives only in Keychain.
enum CredentialKind: String, Codable, Sendable {
    case none, token, githubSession
}

/// How this iPhone authenticates to one server.
enum ServerCredential: Equatable, Sendable {
    /// The server's auth token (`xum server` prints it; connection links carry it).
    case token(String)
    /// A session minted by the server's GitHub device-flow login.
    case githubSession(String)

    static let sessionCookieName = "mux_session"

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

    func authorize(_ request: inout URLRequest) {
        for (k, v) in headers { request.setValue(v, forHTTPHeaderField: k) }
    }
}

/// Per-server secret storage, so tests need not touch the real Keychain.
protocol SecretStore {
    func secret(for id: String) -> String?
    func save(_ secret: String, for id: String)
    func delete(_ id: String)
}

struct KeychainSecretStore: SecretStore {
    func secret(for id: String) -> String? { Keychain.token(for: id) }
    func save(_ secret: String, for id: String) { Keychain.save(token: secret, for: id) }
    func delete(_ id: String) { Keychain.delete(id: id) }
}
