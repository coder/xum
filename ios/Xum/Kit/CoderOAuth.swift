import CryptoKit
import Foundation

/// Coder as an OAuth2 authorization server for this app: a public client registered once per
/// deployment (RFC 7591), authorization code with PKCE S256, rotating refresh tokens.
nonisolated enum CoderOAuth {
    static let clientName = "Xum for iPhone"
    static let callbackScheme = "xum"
    /// Coder accepts a custom scheme for a public client only when it names a host or a path.
    static let redirectURI = "xum://coder-oauth/callback"
    /// What the app needs: who the user is, their workspaces, starting one, and the app proxy.
    /// `template:read` too: without it Coder's workspace routes filter every workspace out.
    static let scope = "user:read workspace:read template:read workspace:start workspace:application_connect"

    /// `GET /.well-known/oauth-authorization-server`, cut to the endpoints the app uses.
    struct Metadata: Equatable, Sendable {
        var authorization: URL
        var token: URL
        /// Present only when the deployment allows dynamic client registration.
        var registration: URL?
        var revocation: URL?

        init?(json: JSONValue?) {
            guard let a = json?["authorization_endpoint"]?.string.flatMap(URL.init(string:)),
                  let t = json?["token_endpoint"]?.string.flatMap(URL.init(string:)) else { return nil }
            authorization = a
            token = t
            registration = json?["registration_endpoint"]?.string.flatMap(URL.init(string:))
            revocation = json?["revocation_endpoint"]?.string.flatMap(URL.init(string:))
        }

        init(authorization: URL, token: URL, registration: URL?, revocation: URL?) {
            self.authorization = authorization
            self.token = token
            self.registration = registration
            self.revocation = revocation
        }
    }

    /// The registered client: its id, and what reads its registration back (RFC 7592).
    struct Client: Codable, Equatable, Sendable {
        var id: String
        var configurationURL: URL?
        var registrationAccessToken: String?
    }

    struct Tokens: Codable, Equatable, Sendable {
        var access: String
        var refresh: String?
        var expiresAt: Date?
    }

    struct PKCE: Equatable, Sendable {
        let verifier: String
        let challenge: String

        init(verifier: String) {
            self.verifier = verifier
            challenge = CoderOAuth.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
        }

        /// 32 random bytes: 43 characters, inside Coder's 43 to 128.
        static func generate() -> PKCE { PKCE(verifier: randomToken()) }
    }

    static func randomToken(bytes: Int = 32) -> String {
        var g = SystemRandomNumberGenerator()
        return base64URL(Data((0..<bytes).map { _ in UInt8.random(in: .min ... .max, using: &g) }))
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    // MARK: Requests

    static func metadataRequest(deployment: URL) -> URLRequest {
        var r = URLRequest(url: deployment.appending(path: ".well-known/oauth-authorization-server"))
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        return r
    }

    static func registrationBody() -> JSONValue {
        [
            "client_name": .string(clientName),
            "redirect_uris": [.string(redirectURI)],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        ]
    }

    static func registerRequest(endpoint: URL) -> URLRequest {
        var r = URLRequest(url: endpoint)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        r.httpBody = try? JSONEncoder().encode(registrationBody())
        return r
    }

    static func client(fromRegistration json: JSONValue?) -> Client? {
        guard let id = json?["client_id"]?.string, !id.isEmpty else { return nil }
        return Client(id: id, configurationURL: json?["registration_client_uri"]?.string.flatMap(URL.init(string:)),
                      registrationAccessToken: json?["registration_access_token"]?.string)
    }

    /// Reads the registration back: an unknown client fails on Coder's own error page, which
    /// never reaches the callback, so a stored client is checked before the browser opens.
    static func clientConfigurationRequest(_ client: Client) -> URLRequest? {
        guard let url = client.configurationURL, let token = client.registrationAccessToken else { return nil }
        var r = URLRequest(url: url)
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return r
    }

    /// No `resource` (RFC 8707): Coder binds the token's audience to it, and the app proxy then
    /// refuses the token on the app's host.
    static func authorizationURL(endpoint: URL, clientID: String, state: String, pkce: PKCE) -> URL? {
        var c = URLComponents(url: endpoint, resolvingAgainstBaseURL: false)
        let existing = c?.queryItems ?? []
        c?.percentEncodedQuery = form(existing + [
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "client_id", value: clientID),
            URLQueryItem(name: "redirect_uri", value: redirectURI),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "code_challenge", value: pkce.challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "scope", value: scope),
        ])
        return c?.url
    }

    enum CallbackError: Error, Equatable, LocalizedError {
        case stateMismatch
        case denied(String)
        case missingCode

        var errorDescription: String? {
            switch self {
            case .stateMismatch: "The sign-in answer did not match this request."
            case .denied(let e): e == "access_denied" ? "Sign-in was cancelled in Coder." : "Coder refused the sign-in: \(e)"
            case .missingCode: "Coder did not return a sign-in code."
            }
        }
    }

    /// The authorization code from `xum://coder-oauth/callback?code=...&state=...`.
    static func code(fromCallback url: URL, state: String) throws(CallbackError) -> String {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let value = { (n: String) in items.first { $0.name == n }?.value }
        guard value("state") == state else { throw .stateMismatch }
        if let e = value("error") { throw .denied(e) }
        guard let code = value("code"), !code.isEmpty else { throw .missingCode }
        return code
    }

    static func codeExchangeRequest(endpoint: URL, clientID: String, code: String, verifier: String) -> URLRequest {
        formRequest(endpoint, [
            URLQueryItem(name: "grant_type", value: "authorization_code"),
            URLQueryItem(name: "client_id", value: clientID),
            URLQueryItem(name: "code", value: code),
            URLQueryItem(name: "code_verifier", value: verifier),
            URLQueryItem(name: "redirect_uri", value: redirectURI),
        ])
    }

    static func refreshRequest(endpoint: URL, clientID: String, refreshToken: String) -> URLRequest {
        formRequest(endpoint, [
            URLQueryItem(name: "grant_type", value: "refresh_token"),
            URLQueryItem(name: "client_id", value: clientID),
            URLQueryItem(name: "refresh_token", value: refreshToken),
        ])
    }

    /// Revoking the refresh token deletes the access token too.
    static func revokeRequest(endpoint: URL, clientID: String, token: String) -> URLRequest {
        formRequest(endpoint, [URLQueryItem(name: "token", value: token), URLQueryItem(name: "client_id", value: clientID)])
    }

    static func tokens(fromResponse json: JSONValue?, now: Date) -> Tokens? {
        guard let access = json?["access_token"]?.string, !access.isEmpty else { return nil }
        let expiresIn = json?["expires_in"]?.double
        return Tokens(access: access, refresh: json?["refresh_token"]?.string, expiresAt: expiresIn.map { now.addingTimeInterval($0) })
    }

    private static func formRequest(_ endpoint: URL, _ items: [URLQueryItem]) -> URLRequest {
        var r = URLRequest(url: endpoint)
        r.httpMethod = "POST"
        r.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        r.httpBody = Data(form(items).utf8)
        return r
    }

    /// `application/x-www-form-urlencoded`: everything but unreserved characters is escaped
    /// (URLComponents leaves `+` and `&`-safe characters that a form decoder misreads).
    static func form(_ items: [URLQueryItem]) -> String {
        items.map { "\($0.name.urlComponent)=\(($0.value ?? "").urlComponent)" }.joined(separator: "&")
    }
}

nonisolated extension String {
    /// Escaped for one path segment or form value: everything but unreserved characters.
    var urlComponent: String {
        addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? self
    }
}
