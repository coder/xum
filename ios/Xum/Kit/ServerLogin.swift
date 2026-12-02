import Foundation
import Observation
import UIKit

enum ServerLoginError: Error, Equatable, LocalizedError {
    case denied
    case expired
    case tooManyAttempts
    case notConfigured
    case cancelled
    case invalidResponse
    case missingSession
    case server(String)
    case transport(String)

    var errorDescription: String? {
        switch self {
        case .denied: "GitHub authorization was denied."
        case .expired: "The GitHub code expired before it was entered. Start again."
        case .tooManyAttempts: "Too many GitHub login attempts. Wait a minute and try again."
        case .notConfigured: "This server does not have GitHub login turned on."
        case .cancelled: "The server stopped this GitHub sign-in before it finished. Try again."
        case .invalidResponse: "Server returned an invalid GitHub login response"
        case .missingSession: "The server did not return a session."
        case .server(let m), .transport(let m): m
        }
    }

    /// The server reports device-flow failures as `{ error }` text, so the known ones are matched
    /// on their wording (src/node/services/serverAuthService.ts).
    static func from(status: Int, message: String?) -> ServerLoginError {
        let m = message ?? ""
        if status == 429 || m.contains("Too many concurrent") { return .tooManyAttempts }
        if m.contains("was denied") { return .denied }
        if m.contains("expired") || m.contains("Timed out waiting") { return .expired }
        if m.contains("not configured") { return .notConfigured }
        if m.contains("Device flow cancelled") { return .cancelled }
        return .server(m.isEmpty ? "GitHub login failed (HTTP \(status))" : m)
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
        // `wait` answers only once GitHub authorizes or the device code expires (15 minutes).
        c.timeoutIntervalForRequest = 20 * 60
        c.timeoutIntervalForResource = 20 * 60
        return c
    }

    init(baseURL: URL, configuration: URLSessionConfiguration = ServerLoginClient.configuration()) {
        self.baseURL = baseURL
        session = URLSession(configuration: configuration)
    }

    deinit { session.finishTasksAndInvalidate() }

    private func url(_ path: String) -> URL { baseURL.appending(path: "auth/server-login/" + path) }

    /// Whether the server offers GitHub login. Any failure reads as no.
    func githubEnabled() async -> Bool {
        var r = URLRequest(url: url("options"))
        r.timeoutInterval = 15
        guard let (data, response) = try? await session.data(for: r),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return false }
        return JSONValue.parse(data)?["githubDeviceFlowEnabled"]?.bool == true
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
            let (data, response) = try await session.data(for: r)
            guard let http = response as? HTTPURLResponse else { throw ServerLoginError.invalidResponse }
            return (data, http.statusCode, http)
        } catch let e as ServerLoginError {
            throw e
        } catch let e as URLError where e.code == .cancelled {
            throw .cancelled
        } catch is CancellationError {
            throw .cancelled
        } catch {
            throw .transport(error.localizedDescription)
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
        case waiting(GitHubDeviceCode)
        case failed(ServerLoginError)
        case done
    }

    private(set) var phase: Phase = .idle
    private let client: ServerLoginClient
    private var task: Task<Void, Never>?

    init(client: ServerLoginClient) { self.client = client }

    func start(onSession: @escaping (String) -> Void) {
        task?.cancel()
        task = Task { await run(onSession: onSession) }
    }

    func run(onSession: (String) -> Void) async {
        phase = .starting
        do {
            let code = try await client.start()
            guard !Task.isCancelled else { return }
            phase = .waiting(code)
            // The user enters the code in Safari, which sends this app to the background, and the
            // server cancels the flow when the waiting request drops. Ask for background time so
            // the request survives a short trip there.
            let background = BackgroundTime(name: "GitHub sign-in")
            defer { background.end() }
            let token = try await client.wait(flowId: code.flowId)
            guard !Task.isCancelled else { return }
            onSession(token)
            phase = .done
        } catch {
            // Only the user's Cancel cancels this task, and cancel() already went back to idle.
            // Any other end, including the server cancelling the flow because the waiting
            // request dropped while Safari was in front, is a failure the user can retry.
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
