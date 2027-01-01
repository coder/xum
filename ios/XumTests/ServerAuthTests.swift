import Foundation
import Testing
@testable import Xum

final class MemorySecrets: SecretStore {
    var items: [String: String] = [:]
    /// Keychain refuses every save (a locked or full Keychain).
    var failSaves = false
    func secret(for id: String) -> String? { items[id] }
    func save(_ secret: String, for id: String) -> Bool {
        guard !failSaves else { return false }
        items[id] = secret
        return true
    }
    func delete(_ id: String) { items[id] = nil }
}

@MainActor
func makeStore(json: String? = nil, secrets: MemorySecrets = MemorySecrets(), file: URL? = nil,
               transport: HTTPTransport = HTTPTransport { _ in throw URLError(.cannotConnectToHost) },
               now: @escaping () -> Date = Date.init) -> ServerStore {
    let file = file ?? FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
    if let json { try? Data(json.utf8).write(to: file) }
    let defaults = UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!
    return ServerStore(fileURL: file, secrets: secrets, defaults: defaults, transport: transport, now: now)
}

// MARK: Stub server

/// Answers requests for one host from a per-host handler, so parallel tests do not share state.
nonisolated final class StubProtocol: URLProtocol, @unchecked Sendable {
    struct Reply: Sendable {
        var status: Int
        var json: String
        var headers: [String: String] = [:]
        /// Fails the request with this error instead of answering.
        var failure: URLError.Code?
    }
    typealias Handler = @Sendable (URLRequest, Data) -> Reply

    private static let lock = NSLock()
    nonisolated(unsafe) private static var handlers: [String: Handler] = [:]
    nonisolated(unsafe) private static var seen: [String: [(URLRequest, Data)]] = [:]

    static func register(host: String, _ handler: @escaping Handler) {
        lock.withLock { handlers[host] = handler; seen[host] = [] }
    }

    static func requests(host: String) -> [(URLRequest, Data)] { lock.withLock { seen[host] ?? [] } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let host = request.url?.host() ?? ""
        var body = request.httpBody ?? Data()
        if body.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            var buf = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let n = stream.read(&buf, maxLength: buf.count)
                if n <= 0 { break }
                body.append(buf, count: n)
            }
            stream.close()
        }
        let handler = Self.lock.withLock { () -> Handler? in
            Self.seen[host, default: []].append((request, body))
            return Self.handlers[host]
        }
        let reply = handler?(request, body) ?? Reply(status: 404, json: "{}")
        if let failure = reply.failure {
            client?.urlProtocol(self, didFailWithError: URLError(failure))
            return
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: "HTTP/1.1",
                                       headerFields: reply.headers.merging(["Content-Type": "application/json"]) { a, _ in a })!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(reply.json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@MainActor
private func loginClient(host: String, _ handler: @escaping StubProtocol.Handler) -> ServerLoginClient {
    StubProtocol.register(host: host, handler)
    let config = ServerLoginClient.configuration()
    config.protocolClasses = [StubProtocol.self]
    return ServerLoginClient(baseURL: URL(string: "https://\(host)/")!, configuration: config)
}

nonisolated private let startReply = StubProtocol.Reply(status: 200, json: #"{"flowId":"f1","verificationUri":"https://github.com/login/device","userCode":"ABCD-1234","expiresAtMs":1}"#)

// MARK: Credentials

@MainActor
struct CredentialHeaderTests {
    let base = URL(string: "https://devbox.example.com/")!

    @Test(arguments: ["workspace/list", "workspace/sendMessage"])
    func tokenIsABearerOnUnaryCalls(procedure: String) {
        let r = APIClient(baseURL: base, credential: .token("tok")).request(procedure, body: [:])
        #expect(r.value(forHTTPHeaderField: "Authorization") == "Bearer tok")
        #expect(r.value(forHTTPHeaderField: "Cookie") == nil)
    }

    @Test func sessionIsACookieOnUnaryAndStreamRequests() {
        let c = APIClient(baseURL: base, credential: .githubSession("abc123"))
        for r in [c.request("workspace/list", body: nil), c.request("workspace/onChat", body: [:], stream: true)] {
            #expect(r.value(forHTTPHeaderField: "Cookie") == "mux_session=abc123")
            #expect(r.value(forHTTPHeaderField: "Authorization") == nil)
        }
        #expect(c.request("workspace/onChat", body: [:], stream: true).value(forHTTPHeaderField: "Accept") == "text/event-stream")
    }

    @Test func sessionCookieValueIsEncoded() {
        let r = APIClient(baseURL: base, credential: .githubSession("a;b=c")).request("x", body: nil)
        #expect(r.value(forHTTPHeaderField: "Cookie") == "mux_session=a%3Bb%3Dc")
    }

    @Test func noCredentialSendsNoAuth() {
        let r = APIClient(baseURL: base, credential: nil).request("projects/list", body: nil, stream: true)
        #expect(r.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(r.value(forHTTPHeaderField: "Cookie") == nil)
    }
}

// MARK: Set-Cookie

struct SetCookieParsingTests {
    @Test(arguments: [
        ("mux_session=deadbeef; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000", "deadbeef"),
        ("mux_session=deadbeef; Path=/xum/; HttpOnly; Secure", "deadbeef"),
        ("other=1; Path=/, mux_session=cafe; Path=/", "cafe"),
        ("a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT, mux_session=f00d; Max-Age=10", "f00d"),
        ("mux_session=a%2Bb; Path=/", "a+b"),
    ])
    func findsTheSession(header: String, token: String) {
        #expect(ServerLoginClient.sessionToken(fromSetCookie: header) == token)
    }

    @Test(arguments: [nil, "", "other=1; Path=/", "mux_session=; Path=/", "xmux_session=abc"])
    func noSession(header: String?) {
        #expect(ServerLoginClient.sessionToken(fromSetCookie: header) == nil)
    }
}

// MARK: Device flow

@MainActor
struct DeviceFlowTests {
    @Test func startThenWaitStoresTheSession() async throws {
        let host = "flow-ok.test"
        let client = loginClient(host: host) { req, _ in
            switch req.url?.path() {
            case "/auth/server-login/github/start": startReply
            case "/auth/server-login/github/wait":
                .init(status: 200, json: #"{"ok":true}"#, headers: ["Set-Cookie": "mux_session=s3cr3t; Path=/; HttpOnly; SameSite=Strict"])
            default: .init(status: 404, json: "{}")
            }
        }
        let store = makeStore()
        let rec = try store.save(address: ServerAddress(url: URL(string: "https://\(host)/")!), name: "box", version: nil, credential: .token("t"))
        let signIn = GitHubSignIn(client: client)
        await signIn.run { session in
            do { try store.setCredential(.githubSession(session), for: rec.id) } catch { return .keychain }
            return nil
        }

        #expect(signIn.phase == .done)
        #expect(store.credential(for: rec.id) == .githubSession("s3cr3t"))
        #expect(store.server(rec.id)?.credentialKind == .githubSession)
        let wait = try #require(StubProtocol.requests(host: host).last)
        #expect(JSONValue.parse(wait.1)?["flowId"]?.string == "f1")
        #expect(wait.0.httpMethod == "POST")
    }

    @Test func waitingShowsTheCodeAndLink() async throws {
        let client = loginClient(host: "flow-code.test") { _, _ in startReply }
        let code = try await client.start()
        #expect(code == GitHubDeviceCode(flowId: "f1", userCode: "ABCD-1234", verificationURL: URL(string: "https://github.com/login/device")!))
    }

    @Test(arguments: [
        (400, #"{"error":"GitHub authorization was denied."}"#, ServerLoginError.denied),
        (400, #"{"error":"GitHub device code expired. Start login again."}"#, .expired),
        (400, #"{"error":"Timed out waiting for GitHub authorization"}"#, .expired),
        (400, #"{"error":"GitHub user 'x' is not authorized for this server"}"#, .notOwner),
        (500, "not json", .server("GitHub sign-in failed (HTTP 500)")),
        (200, #"{"ok":true}"#, .missingSession),
        (400, #"{"error":"Device flow cancelled"}"#, .interrupted),
        (400, #"{"error":"Device flow not found"}"#, .interrupted),
    ])
    func waitFailures(status: Int, body: String, expected: ServerLoginError) async {
        let host = "wait-\(status)-\(abs(body.hashValue)).test"
        let client = loginClient(host: host) { req, _ in
            req.url?.path() == "/auth/server-login/github/start" ? startReply : .init(status: status, json: body)
        }
        let signIn = GitHubSignIn(client: client)
        var stored: String?
        await signIn.run { stored = $0; return nil }
        #expect(signIn.phase == .failed(expected))
        #expect(stored == nil)
    }

    /// A Keychain that refuses the session fails the sign-in with the device text, not done.
    @Test func keychainFailureFailsTheSignIn() async {
        let host = "flow-keychain.test"
        let client = loginClient(host: host) { req, _ in
            req.url?.path() == "/auth/server-login/github/start" ? startReply
                : .init(status: 200, json: #"{"ok":true}"#, headers: ["Set-Cookie": "mux_session=s; Path=/"])
        }
        let signIn = GitHubSignIn(client: client)
        await signIn.run { _ in .keychain }
        #expect(signIn.phase == .failed(.keychain))
    }

    /// Safari in front can drop the waiting request: the sheet must offer a retry, not go idle.
    @Test func droppedWaitCanBeRetried() async {
        let host = "wait-dropped.test"
        let client = loginClient(host: host) { req, _ in
            req.url?.path() == "/auth/server-login/github/start" ? startReply : .init(status: 0, json: "", failure: .networkConnectionLost)
        }
        let signIn = GitHubSignIn(client: client)
        await signIn.run { _ in Issue.record("no session expected"); return nil }
        #expect(signIn.phase == .failed(.interrupted))
    }

    @Test(arguments: [
        (429, #"{"error":"Too many concurrent GitHub login attempts. Please wait and try again."}"#, ServerLoginError.tooManyAttempts),
        (400, #"{"error":"GitHub owner login is not configured"}"#, .notConfigured),
        (200, #"{"flowId":"f1","verificationUri":"https://github.com/login/device"}"#, .invalidResponse),
        (200, #"{"flowId":"f1","userCode":"C","verificationUri":"javascript:alert(1)"}"#, .invalidResponse),
    ])
    func startFailures(status: Int, body: String, expected: ServerLoginError) async {
        let client = loginClient(host: "start-\(status)-\(abs(body.hashValue)).test") { _, _ in .init(status: status, json: body) }
        let signIn = GitHubSignIn(client: client)
        await signIn.run { _ in Issue.record("no session expected"); return nil }
        #expect(signIn.phase == .failed(expected))
    }

    @Test(arguments: [
        (200, #"{"githubDeviceFlowEnabled":true}"#, true),
        (200, #"{"githubDeviceFlowEnabled":false}"#, false),
        (500, #"{"githubDeviceFlowEnabled":true}"#, nil),
        (200, "nope", nil),
    ] as [(Int, String, Bool?)])
    func options(status: Int, body: String, enabled: Bool?) async {
        let net = fakeNet { $0.url?.path() == "/auth/server-login/options" ? (status, body) : nil }
        #expect(await ServerProbe.offersGitHub(at: URL(string: "https://opt.test/")!, transport: net) == enabled)
    }
}

