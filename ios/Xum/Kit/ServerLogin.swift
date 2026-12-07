import Foundation
import Observation
import UIKit

enum ServerLoginError: Error, Equatable, LocalizedError {
    case notOwner
    case expired
    case denied
    /// The flow ended before it finished: the wait request dropped, or the server lost the flow.
    case interrupted
    case tooManyAttempts
    case notConfigured
    case invalidResponse
    case missingSession
    case keychain
    case server(String)

    var errorDescription: String? { message(serverName: "the server") }

    func message(serverName name: String) -> String {
        switch self {
        case .notOwner: "That GitHub account is not the owner of \(name)."
        case .expired: "The code expired. Start again."
        case .denied: "GitHub sign-in was cancelled."
        case .interrupted: "Sign-in was interrupted. Start again."
        case .tooManyAttempts: "Too many sign-in attempts on \(name). Try again in a minute."
        case .notConfigured: "GitHub sign-in is off on \(name)."
        case .invalidResponse: "The server returned an invalid GitHub sign-in response."
        case .missingSession: "The server did not return a session."
        case .keychain: "Could not save the sign-in on this \(DeviceNoun.current)."
        case .server(let m): m
        }
    }

    /// docs/01 §6.3: the server reports device-flow failures as `{ error }` text, matched on its
    /// wording (src/node/services/serverAuthService.ts); anything else shows the server's text.
    static func from(status: Int, message: String?) -> ServerLoginError {
        let m = message ?? ""
        if m.contains("is not authorized for this server") { return .notOwner }
        if m.contains("Timed out waiting for GitHub authorization") || m.contains("device code expired") { return .expired }
        if m.contains("GitHub authorization was denied") { return .denied }
        if m.contains("Device flow cancelled") || m.contains("Device flow not found") { return .interrupted }
        if status == 429 || m.contains("Too many concurrent GitHub login attempts") { return .tooManyAttempts }
        if m.contains("GitHub owner login is not configured") || m.contains("no longer configured") { return .notConfigured }
        return .server(m.isEmpty ? "GitHub sign-in failed (HTTP \(status))" : m)
    }
}

struct GitHubDeviceCode: Equatable, Sendable {
    var flowId: String
    var userCode: String
    var verificationURL: URL
}

/// The server's unauthenticated login endpoints (`/auth/server-login/...`), as the web
/// AuthTokenModal uses them.
final class ServerLoginClient: Sendable {
    let baseURL: URL
    private let session: URLSession

    /// Ephemeral and cookie-less: the session must arrive in the `Set-Cookie` header for this
    /// app to store in Keychain, not in a cookie jar that would replay it on its own.
    static func configuration() -> URLSessionConfiguration {
        let c = URLSessionConfiguration.ephemeral
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        // The server names the new session after this (docs/01 §6.3).
        c.httpAdditionalHeaders = ["User-Agent": APIClient.userAgent]
        // `wait` answers only once GitHub authorizes or the device code expires (15 minutes).
        c.timeoutIntervalForRequest = 20 * 60
        c.timeoutIntervalForResource = 20 * 60
        return c
    }

    /// A server reached through Coder: its sign-in requests carry the Coder credential too.
    private let coder: CoderGate?

    init(baseURL: URL, configuration: URLSessionConfiguration = ServerLoginClient.configuration(), coder: CoderGate? = nil) {
        self.baseURL = baseURL
        self.coder = coder
        session = URLSession(configuration: configuration)
    }

    private func data(_ r: URLRequest) async throws -> (Data, URLResponse) {
        guard let coder else { return try await session.data(for: r) }
        let session = session
        return try await coder.send(r, via: { try await session.data(for: $0, delegate: NoRedirect.shared) })
    }

    deinit { session.finishTasksAndInvalidate() }

    private func url(_ path: String) -> URL { baseURL.appending(path: "auth/server-login/" + path) }

    /// Whether the server offers GitHub login; nil when the options could not be read.
    func githubEnabled() async -> Bool? {
        var r = URLRequest(url: url("options"))
        r.timeoutInterval = 15
        guard let (data, response) = try? await self.data(r),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return JSONValue.parse(data)?["githubDeviceFlowEnabled"]?.bool
    }

    func start() async throws(ServerLoginError) -> GitHubDeviceCode {
        var r = URLRequest(url: url("github/start"))
        r.httpMethod = "POST"
        r.timeoutInterval = 30
        let (data, status, _) = try await send(r)
        let json = JSONValue.parse(data)
        guard status == 200 else { throw .from(status: status, message: json?["error"]?.string) }
        let trimmed = { (key: String) in json?[key]?.string?.trimmingCharacters(in: .whitespaces) ?? "" }
        guard !trimmed("flowId").isEmpty, !trimmed("userCode").isEmpty,
              let uri = URL(string: trimmed("verificationUri")), uri.scheme == "https" else { throw .invalidResponse }
        return GitHubDeviceCode(flowId: trimmed("flowId"), userCode: trimmed("userCode"), verificationURL: uri)
    }

    /// Long-polls until GitHub authorizes the code; returns the session token. Cancelling the
    /// calling task closes the request, which cancels the flow on the server.
    func wait(flowId: String) async throws(ServerLoginError) -> String {
        var r = URLRequest(url: url("github/wait"))
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try? JSONEncoder().encode(["flowId": flowId])
        r.timeoutInterval = 20 * 60
        let (data, status, response) = try await send(r)
        let json = JSONValue.parse(data)
        guard status == 200, json?["ok"]?.bool == true else {
            throw .from(status: status, message: json?["error"]?.string ?? (status == 200 ? "GitHub login failed" : nil))
        }
        guard let token = Self.sessionToken(fromSetCookie: response.value(forHTTPHeaderField: "Set-Cookie")) else {
            throw .missingSession
        }
        return token
    }

    private func send(_ r: URLRequest) async throws(ServerLoginError) -> (Data, Int, HTTPURLResponse) {
        do {
            let (data, response) = try await self.data(r)
            guard let http = response as? HTTPURLResponse else { throw ServerLoginError.invalidResponse }
            return (data, http.statusCode, http)
        } catch let e as ServerLoginError {
            throw e
        } catch {
            // A dropped request (Back, a backgrounded app, lost network) ends the flow on the
            // server; the old flow id is never resumed (docs/01 §6.3).
            throw .interrupted
        }
    }

    /// The session cookie's value from a `Set-Cookie` header. Several cookies can arrive folded
    /// into one comma-joined header, and an `Expires` date holds a comma too, so each piece is
    /// checked for the cookie's own name.
    static func sessionToken(fromSetCookie header: String?) -> String? {
        guard let header else { return nil }
        let prefix = ServerCredential.sessionCookieName + "="
        for piece in header.split(separator: ",") {
            let cookie = piece.trimmingCharacters(in: .whitespaces)
            guard cookie.hasPrefix(prefix) else { continue }
            let raw = cookie.dropFirst(prefix.count).prefix { $0 != ";" }.trimmingCharacters(in: .whitespaces)
            guard !raw.isEmpty else { continue }
            return raw.removingPercentEncoding ?? raw
        }
        return nil
    }
}

/// One GitHub device-flow sign-in: start, show the code, wait, hand the session over.
@Observable
final class GitHubSignIn {
    enum Phase: Equatable {
        case idle
        case starting
        /// `expiresAt`: the server ends the flow 5 minutes after it starts.
        case waiting(GitHubDeviceCode, expiresAt: Date)
        case failed(ServerLoginError)
        case done
    }

    static let flowLifetime: TimeInterval = 5 * 60

    private(set) var phase: Phase = .idle
    let client: ServerLoginClient
    /// The server this sign-in is for, so a screen rebuilt by a fold picks up the same flow.
    let serverURL: URL
    private var task: Task<Void, Never>?

    init(client: ServerLoginClient) {
        self.client = client
        serverURL = client.baseURL
    }

    /// `onSession` stores the session; it returns an error when that failed (Keychain).
    func start(onSession: @escaping (String) -> ServerLoginError?) {
        task?.cancel()
        task = Task { await run(onSession: onSession) }
    }

    func run(onSession: (String) -> ServerLoginError?) async {
        phase = .starting
        do {
            let code = try await client.start()
            guard !Task.isCancelled else { return }
            phase = .waiting(code, expiresAt: Date().addingTimeInterval(Self.flowLifetime))
            // The server cancels the flow when the waiting request drops. Background time keeps
            // it alive for a short trip out of the app.
            let background = BackgroundTime(name: "GitHub sign-in")
            defer { background.end() }
            let token = try await client.wait(flowId: code.flowId)
            guard !Task.isCancelled else { return }
            if let error = onSession(token) {
                phase = .failed(error)
                return
            }
            phase = .done
        } catch {
            // A cancelled task was replaced by start() (Try Again) or dropped by cancel()
            // (leaving the code screen, or gitHubFlow(for:) switching to another server), and
            // whoever cancelled it owns the phase now. Any other end, including the server
            // cancelling the flow because the waiting request dropped while Safari was in
            // front, is a failure the user can retry.
            guard !Task.isCancelled else { return }
            phase = .failed(error)
        }
    }

    func cancel() {
        task?.cancel()
        task = nil
        phase = .idle
    }
}

/// A UIKit background task that ends itself on expiry, so the system never kills the app for it.
private final class BackgroundTime {
    private var id: UIBackgroundTaskIdentifier = .invalid

    init(name: String) {
        id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in self?.end() }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}
