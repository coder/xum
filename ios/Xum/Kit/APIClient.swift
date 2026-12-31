import Foundation
import Synchronization

typealias RPCCall = @MainActor (String, JSONValue?) async throws -> JSONValue
typealias RPCSubscribe = @MainActor (String, JSONValue?) -> AsyncThrowingStream<JSONValue, Error>

/// Keep a batch of independent workspace or settings calls from flooding one server.
func forEachRPC<Item: Sendable>(_ items: [Item], _ run: @escaping @MainActor @Sendable (Item) async -> Void) async {
    await withTaskGroup(of: Void.self) { group in
        for (index, item) in items.enumerated() {
            if index >= 4 { await group.next() }
            guard group.addTaskUnlessCancelled(operation: { await run(item) }) else { break }
        }
    }
}

/// The transport returns the entire Result. Only callers that handle refusals themselves
/// (for example, an MCP auth challenge) should use `callRaw` instead of `call`.
protocol RPCClient {
    func callRaw(_ procedure: String, _ body: JSONValue?) async throws -> JSONValue
}

extension RPCClient {
    @discardableResult
    func call(_ procedure: String, _ body: JSONValue? = nil) async throws -> JSONValue {
        let result = try await callRaw(procedure, body)
        if result["success"]?.bool == false { throw APIError.rejected(APIClient.resultError(result["error"])) }
        return result
    }
}

enum APIError: Error, LocalizedError, Equatable {
    case unauthorized
    case http(Int, String)
    case transport(String)
    case decoding
    /// A 2xx `{ success: false, error }` result: the server refused the operation.
    case rejected(String)

    var errorDescription: String? {
        switch self {
        case .unauthorized: "Sign-in required"
        // A raw JSON or HTML body means nothing to a reader: the status says more.
        case .http(let code, _): Self.plainMessage(self) ?? "Server error \(code)"
        case .transport(let m): m
        case .decoding: "Unexpected response"
        case .rejected(let m): m
        }
    }

    /// What the server said, when it said it in words: a JSON body yields only its string
    /// `message` or `error`, never the body itself.
    static func plainMessage(_ error: Error) -> String? {
        let text: String?
        switch error as? APIError {
        case .http(_, let body)?:
            if let json = JSONValue.parse(Data(body.utf8)) { text = json.string ?? json["message"]?.string ?? json["error"]?.string }
            else { text = body.contains("<") ? nil : body }
        case .rejected(let m)?, .transport(let m)?: text = m
        default: text = nil
        }
        guard let t = text?.trimmed, !t.isEmpty, t.count <= 200, !t.contains("\n"), !t.hasPrefix("{") else { return nil }
        return t
    }

    /// An oRPC validation failure's structured match: the HTTP body's `code` plus the schema
    /// issue's `path` (data.issues survives serialization to the client, unlike its localized
    /// `message`, which is always "Input validation failed").
    static func validationIssue(_ error: Error, path: [String]) -> Bool {
        guard case .http(_, let body)? = error as? APIError, let json = JSONValue.parse(Data(body.utf8)),
              json["code"]?.string == "BAD_REQUEST", let issues = json["data"]?["issues"]?.array else { return false }
        return issues.contains { issue in
            let p = issue["path"]?.array ?? []
            return p.count == path.count && zip(p, path).allSatisfy { $0.string == $1 }
        }
    }
}

/// Sends one request. Tests pass a stub; the app uses its URLSessions.
struct HTTPTransport: Sendable {
    typealias Stream = @Sendable (URLRequest) async throws -> (AsyncThrowingStream<Data, Error>, URLResponse)

    let send: @Sendable (URLRequest) async throws -> (Data, URLResponse)
    /// Opens an event stream and yields its body as it arrives. `nil`: the stream URLSession,
    /// which is what every real server gets.
    let stream: Stream?

    nonisolated init(stream: Stream? = nil, send: @escaping @Sendable (URLRequest) async throws -> (Data, URLResponse)) {
        self.send = send
        self.stream = stream
    }
}

/// "iPhone" or "iPad", for copy and for the User-Agent the server labels sessions from.
enum DeviceNoun {
    /// Read from the model identifier rather than `UIDevice` (main-actor only), so error text
    /// built off the main actor can use it too.
    nonisolated static let current: String = {
        var info = utsname()
        uname(&info)
        let machine = withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        let model = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? machine
        return model.hasPrefix("iPad") ? "iPad" : "iPhone"
    }()
}

/// Talks to one Xum server over its OpenAPI REST surface: `POST /api/<ns>/<proc>` with JSON, and
/// event-iterator procedures as Server-Sent Events. The app sends no `Origin` header, which the
/// server's origin check allows for native clients.
struct APIClient: RPCClient, Sendable {
    let baseURL: URL
    /// `nil` for a server saved by URL alone: a server without auth accepts that, others answer 401.
    let credential: ServerCredential?
    /// Runs on every 401, so the app can offer sign-in wherever the call came from.
    var onUnauthorized: (@MainActor @Sendable () -> Void)?
    /// `nil`: the shared URLSessions below.
    var transport: HTTPTransport?
    /// Runs when a call or stream loses the server, so the app can check whether it went Offline
    /// instead of waiting for the next scheduled probe.
    var onTransportFailure: (@MainActor @Sendable () -> Void)?
    /// Shorter than the session's own limit, for a caller with little time.
    var timeout: TimeInterval?
    /// Set for a server reached through Coder's app proxy: adds the Coder credential to its requests.
    var coder: CoderGate?
    /// The saved provider options (ModelSettings.sendProviderOptions) for every send and resume,
    /// as the web's send options carry them; `nil` until the server's config is loaded.
    var providerOptions: (@MainActor @Sendable () -> JSONValue?)?

    init(baseURL: URL, credential: ServerCredential?, transport: HTTPTransport? = nil, onUnauthorized: (@MainActor @Sendable () -> Void)? = nil) {
        self.baseURL = baseURL
        self.credential = credential
        self.transport = transport
        self.onUnauthorized = onUnauthorized
    }

    /// The server names a GitHub session after the User-Agent of its sign-in request, so it must
    /// hold the device noun and must not hold `Safari/` (src/node/services/serverAuthService.ts).
    nonisolated static var userAgent: String {
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0"
        return "Xum-iOS/\(version) (\(DeviceNoun.current))"
    }

    init(baseURL: URL, token: String) {
        self.init(baseURL: baseURL, credential: .token(token))
    }

    /// Auth travels only in the headers the credential sets: a cookie jar would add a stored
    /// session to requests for a server that was signed out or edited.
    nonisolated private static func configuration() -> URLSessionConfiguration {
        let c = URLSessionConfiguration.default
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        return c
    }

    nonisolated static var probeSession: URLSession { session }

    /// The sessions in use. HTTP/2 sends every request to a host over one connection, so when that
    /// one goes silent each retry went to it too, until the system gave it up minutes later (and
    /// `URLSession.flush` does not leave it). New sessions open new connections.
    private struct Sessions {
        var plain = makeSession(), turn = makeTurnSession(), stream = makeStreamSession()
        var generation = 0
    }
    nonisolated private static let sessions = Mutex(Sessions())
    nonisolated private static var session: URLSession { sessions.withLock { $0.plain } }
    nonisolated private static var turnSession: URLSession { sessions.withLock { $0.turn } }
    nonisolated private static var streamSession: URLSession { sessions.withLock { $0.stream } }

    /// Names the connections a stream was opened on, for `leaveConnections`.
    nonisolated static var connectionGeneration: Int { sessions.withLock { $0.generation } }

    /// Makes later requests open new connections; what already runs is left to end by itself.
    /// Does nothing when another stream already left the connections of `generation`.
    nonisolated static func leaveConnections(of generation: Int) {
        // Not invalidated: a request that took a session just before would raise when it starts.
        sessions.withLock { if $0.generation == generation { $0 = Sessions(generation: generation + 1) } }
    }

    nonisolated private static func makeSession() -> URLSession {
        let c = configuration()
        c.timeoutIntervalForRequest = 20
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }

    /// `sendMessage` and `resumeStream` answer only when the turn ends, with nothing before that.
    /// Their reply is not what decides a send (ComposerDraft asks the backend for the send id), but
    /// a 20-second idle timeout would still cut every longer turn's request.
    /// OAuth waits likewise answer only once the user finishes signing in in the browser.
    private static let turnProcedures: Set<String> = [
        "workspace/sendMessage", "workspace/resumeStream",
        "mcpOauth/waitForServerFlow", "copilotOauth/waitForDeviceFlow", "codexOauth/waitForDeviceFlow",
        "coderOauth/waitForDesktopFlow",
        // Plugin previews, installs and update checks clone git repositories, which can stay
        // silent longer than the default idle timeout.
        "agentPlugins/preview", "agentPlugins/install", "agentPlugins/previewUpdate", "agentPlugins/update",
        "agentPlugins/checkUpdates", "agentPlugins/signOutPluginServers",
        // /dream answers only after its LLM pass, and a /workflow start waits for the running
        // turn to end.
        "memory/consolidate", "workflows/start",
        // Waits for a new workspace to finish setup, then writes the file to its (remote) checkout.
        "workspace/stageAttachment",
        // These wait on a remote repository or an MCP server before answering.
        "backup/validate", "backup/preview", "backup/push", "backup/restore", "mcp/test",
    ]
    nonisolated private static func makeTurnSession() -> URLSession {
        let c = configuration()
        c.timeoutIntervalForRequest = 24 * 3600
        c.timeoutIntervalForResource = 24 * 3600
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }

    nonisolated private static func makeStreamSession() -> URLSession {
        let c = configuration()
        c.timeoutIntervalForRequest = 24 * 3600
        c.timeoutIntervalForResource = 7 * 24 * 3600
        // Every stream holds its connection open for good. Over HTTP/1.1 the default per-host
        // limit (6) is reached by the list's two streams plus a few open chats (each also follows
        // its draft), and the next chat's replay then waits forever for a free connection.
        c.httpMaximumConnectionsPerHost = 32
        return URLSession(configuration: c)
    }

    func url(_ procedure: String) -> URL {
        baseURL.appending(path: "api/" + procedure)
    }

    func request(_ procedure: String, body: JSONValue?, stream: Bool = false) -> URLRequest {
        var r = URLRequest(url: url(procedure))
        r.httpMethod = "POST"
        r.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
        credential?.authorize(&r)
        if stream { r.setValue("text/event-stream", forHTTPHeaderField: "Accept") }
        if let timeout { r.timeoutInterval = timeout }
        if let body {
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.httpBody = try? JSONEncoder().encode(body)
        }
        return r
    }

    /// Each send procedure's key for its send options; a workflow's continuation is a send too.
    private static let sendProcedures: [String: String] = [
        "workspace/sendMessage": "options", "workspace/resumeStream": "options", "workflows/start": "continuationOptions",
    ]

    /// A send body with its options' `providerOptions`, unless its caller set its own.
    static func withProviderOptions(_ procedure: String, _ body: JSONValue?, _ providerOptions: JSONValue?) -> JSONValue? {
        guard let key = sendProcedures[procedure], let providerOptions, var b = body?.object, var options = b[key]?.object,
              options["providerOptions"] == nil else { return body }
        options["providerOptions"] = providerOptions
        b[key] = .object(options)
        return .object(b)
    }

    /// Pass `nil` for void-input procedures (they reject `{}`).
    func callRaw(_ procedure: String, _ body: JSONValue?) async throws -> JSONValue {
        let data: Data
        let response: URLResponse
        do {
            let session = Self.turnProcedures.contains(procedure) ? Self.turnSession : Self.session
            let send = sender(transport?.send ?? Self.live(session, followRedirects: coder == nil))
            let saved = Self.sendProcedures[procedure] != nil ? providerOptions?() : nil
            let body = Self.withProviderOptions(procedure, body, saved)
            (data, response) = try await send(request(procedure, body: body))
        } catch {
            if !Self.isCancellation(error) { onTransportFailure?() }
            throw APIError.transport(error.localizedDescription)
        }
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 {
            onUnauthorized?()
            throw APIError.unauthorized
        }
        guard (200..<300).contains(code) else { throw APIError.http(code, String(decoding: data, as: UTF8.self)) }
        if data.isEmpty { return .null }
        guard let v = JSONValue.parse(data) else { throw APIError.decoding }
        return v
    }

    /// "Login with Coder" from a browser or phone: a plain GET on the server's own origin, since
    /// only the HTTP request carries the public host the OAuth redirect must return to
    /// (ProvidersSection.tsx startCoderServerFlow). Returns `{flowId, authorizeUrl}`.
    func startCoderServerFlow(deploymentUrl: String, flowId: String) async throws -> (flowId: String, authorizeUrl: String) {
        var c = URLComponents(url: baseURL.appending(path: "auth/coder/start"), resolvingAgainstBaseURL: false)
        c?.queryItems = [URLQueryItem(name: "deploymentUrl", value: deploymentUrl), URLQueryItem(name: "flowId", value: flowId)]
        guard let url = c?.url else { throw APIError.decoding }
        var r = URLRequest(url: url)
        r.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
        credential?.authorize(&r)
        let data: Data
        let response: URLResponse
        do {
            let send = sender(transport?.send ?? Self.live(Self.session, followRedirects: coder == nil))
            (data, response) = try await send(r)
        } catch {
            throw APIError.transport(error.localizedDescription)
        }
        let http = response as? HTTPURLResponse
        let contentType = http?.value(forHTTPHeaderField: "Content-Type") ?? ""
        guard contentType.contains("application/json"), let json = JSONValue.parse(data) else {
            let prefix = String(String(decoding: data, as: UTF8.self).trimmed.prefix(80))
            throw APIError.rejected("Unexpected response from /auth/coder/start (expected JSON, got \(contentType.isEmpty ? "unknown" : contentType)): \(prefix)")
        }
        guard let code = http?.statusCode, (200..<300).contains(code) else {
            throw APIError.rejected(json["error"]?.string ?? "HTTP \(http?.statusCode ?? 0)")
        }
        guard let id = json["flowId"]?.string, let authorize = json["authorizeUrl"]?.string else {
            throw APIError.rejected("Invalid response from /auth/coder/start")
        }
        return (id, authorize)
    }

    /// Wraps `base` in the Coder gate of a Coder-hosted server, as every call here is.
    func sender(_ base: @escaping @Sendable (URLRequest) async throws -> (Data, URLResponse))
        -> @Sendable (URLRequest) async throws -> (Data, URLResponse) {
        guard let coder else { return base }
        return { try await coder.send($0, via: base) }
    }

    /// A Coder app's requests refuse redirects, so the gate sees Coder's sign-in redirect.
    nonisolated static func live(_ session: @autoclosure @escaping @Sendable () -> URLSession, followRedirects: Bool) -> @Sendable (URLRequest) async throws -> (Data, URLResponse) {
        let delegate: NoRedirect? = followRedirects ? nil : .shared
        return { @Sendable r in try await session().data(for: r, delegate: delegate) }
    }

    /// The stream session's body in chunks of up to a line, for a transport that wraps the stream.
    nonisolated static func liveStream(followRedirects: Bool) -> HTTPTransport.Stream {
        { request in
            let (bytes, response) = try await streamSession.bytes(for: request, delegate: followRedirects ? nil : NoRedirect.shared)
            let chunks = AsyncThrowingStream<Data, Error> { continuation in
                let task = Task {
                    do {
                        var line = Data()
                        for try await byte in bytes {
                            line.append(byte)
                            // Not only at line ends: an event is one line, and a large one must
                            // still show progress.
                            if byte == 0x0A || line.count == 16 * 1024 { continuation.yield(line); line.removeAll(keepingCapacity: true) }
                        }
                        if !line.isEmpty { continuation.yield(line) }
                        continuation.finish()
                    } catch {
                        continuation.finish(throwing: error)
                    }
                }
                continuation.onTermination = { _ in task.cancel() }
            }
            return (chunks, response)
        }
    }

    /// A Result's `error` is a string or a typed object (SendMessageError and friends) whose
    /// text is in `message`, `raw` or `reason`, else only its type and provider.
    static func resultError(_ e: JSONValue?) -> String {
        if let s = e?.string ?? e?["message"]?.string ?? e?["raw"]?.string ?? e?["reason"]?.string { return s }
        guard let type = e?["type"]?.string else { return "The server refused the request" }
        let readable = type.replacingOccurrences(of: "_", with: " ")
        return e?["provider"]?.string.map { "\(readable): \($0)" } ?? readable
    }

    /// Subscription: yields each SSE `data:` payload as JSON. Ends when the server closes the
    /// stream or the consuming task is cancelled. `opened` runs once the server accepted it,
    /// before any event is read.
    /// `progress` runs as bytes arrive, also in the middle of an event: on a slow link one large
    /// row takes longer than the silence that counts as a dead connection.
    /// `buffering` bounds the events waiting for a slow consumer; the default keeps them all.
    func subscribe(_ procedure: String, _ body: JSONValue? = nil,
                   buffering: AsyncThrowingStream<JSONValue, Error>.Continuation.BufferingPolicy = .unbounded,
                   progress: (@Sendable () -> Void)? = nil,
                   opened: (@MainActor @Sendable () async -> Void)? = nil) -> AsyncThrowingStream<JSONValue, Error> {
        let req = request(procedure, body: body, stream: true)
        let session = Self.streamSession
        let open: HTTPTransport.Stream? = if let coder {
            { [stream = transport?.stream ?? Self.liveStream(followRedirects: false)] r in
                try await coder.stream(r, via: stream)
            }
        } else {
            transport?.stream
        }
        let onUnauthorized = onUnauthorized
        let onTransportFailure = onTransportFailure
        return AsyncThrowingStream(bufferingPolicy: buffering) { continuation in
            // Off the main actor: with several chats streaming, reading and decoding every SSE
            // line there competed with rendering.
            let task = Task.detached {
                do {
                    let accept: (URLResponse) async throws -> Void = { response in
                        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                        if code == 401 {
                            await onUnauthorized?()
                            throw APIError.unauthorized
                        }
                        guard (200..<300).contains(code) else { throw APIError.http(code, "") }
                        progress?()
                        await opened?()
                    }
                    if let open {
                        let (chunks, response) = try await open(req)
                        try await accept(response)
                        try await Self.readEvents(chunks: chunks, progress: progress) { continuation.yield($0) }
                    } else {
                        let (bytes, response) = try await session.bytes(for: req)
                        try await accept(response)
                        try await Self.readEvents(bytes, progress: progress) { continuation.yield($0) }
                    }
                    // A stream the server closed can mean it went away.
                    if !Task.isCancelled { await onTransportFailure?() }
                    continuation.finish()
                } catch {
                    if !Task.isCancelled, !(error is APIError), !Self.isCancellation(error) { await onTransportFailure?() }
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Yields each SSE event's JSON payload from a response body.
    nonisolated static func readEvents<Bytes: AsyncSequence>(_ bytes: Bytes, progress: (@Sendable () -> Void)? = nil, _ yield: (JSONValue) -> Void) async throws where Bytes.Element == UInt8 {
        var decoder = SSEDecoder()
        var read = 0
        for try await byte in bytes {
            read &+= 1
            if read & 0x3FF == 0 { progress?() }
            if let v = decoder.feed(byte) { yield(v) }
        }
    }

    /// The same for a body that arrives in chunks.
    nonisolated static func readEvents<Chunks: AsyncSequence>(chunks: Chunks, progress: (@Sendable () -> Void)? = nil, _ yield: (JSONValue) -> Void) async throws where Chunks.Element == Data {
        var decoder = SSEDecoder()
        for try await chunk in chunks {
            progress?()
            for byte in chunk { if let v = decoder.feed(byte) { yield(v) } }
        }
    }

    /// Signs this GitHub session out on the server (the session cannot name itself, so find it
    /// among the sessions the server lists as current for this cookie).
    func revokeCurrentSession() async throws {
        guard case .githubSession = credential else { return }
        guard let current = try await serverSessions().first(where: \.isCurrent) else { return }
        try await revokeSession(id: current.id)
    }

    static let liveTransport = HTTPTransport { try await session.data(for: $0) }

    /// For requests made outside a saved server's client (address and sign-in checks): the live
    /// transport, except that the demo's reserved host is refused here and never looked up.
    static let probeTransport = HTTPTransport { request in
        guard request.url?.host() != DemoServer.host else { throw URLError(.unsupportedURL) }
        return try await liveTransport.send(request)
    }

    nonisolated static func isCancellation(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled
    }
}

struct ServerVersion: Codable, Hashable, Sendable {
    var gitDescribe: String
    var gitCommit: String
    init(json: JSONValue) {
        gitDescribe = json["git_describe"]?.string ?? "unknown"
        gitCommit = json["git_commit"]?.string ?? ""
    }

    /// Xum's `/version` answers `{ git_commit, git_describe, buildTime, mode }`; anything without a
    /// `git_describe` string is some other server.
    init?(xumJSON json: JSONValue?) {
        guard let d = json?["git_describe"]?.string, !d.isEmpty else { return nil }
        gitDescribe = d
        gitCommit = json?["git_commit"]?.string ?? ""
    }
    /// Short label for UI: `v0.32.3` from `v0.32.3-nightly.42-2-g70ab64f4d`.
    var short: String {
        let parts = gitDescribe.split(separator: "-")
        return parts.first.map(String.init) ?? gitDescribe
    }
}
