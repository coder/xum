import Foundation

/// Why Coder's app proxy did not pass a request on to the Xum server.
nonisolated enum CoderGateError: Error, Equatable, LocalizedError {
    /// No Coder credential, or one Coder no longer accepts (and a refresh did not help).
    case signInNeeded
    /// Coder answered for the app itself: workspace stopped, agent offline, app down.
    case unavailable(status: Int)
    /// The token could not be refreshed for now (network); the next probe tries again.
    case refreshFailed

    var errorDescription: String? {
        switch self {
        case .signInNeeded: "Sign in to Coder again."
        case .unavailable: "The Coder workspace is not reachable."
        case .refreshFailed: "Could not reach Coder to renew the sign-in."
        }
    }
}

/// What renewing a Coder token after a rejection gave.
nonisolated enum CoderRefresh: Equatable, Sendable {
    case token(String)
    case signInNeeded
    case failed
}

/// The one place the Coder credential is added: every request to a server saved through Coder
/// goes through here, and the token is attached only to URLs under that server's app address.
nonisolated struct CoderGate: Sendable {
    let link: CoderLink
    /// The current access token (renewed first when it is about to expire); nil when signed out.
    let token: @Sendable () async -> String?
    /// Renews after Coder rejected `rejected`; concurrent callers share one renewal.
    let refresh: @Sendable (_ rejected: String?) async -> CoderRefresh

    static let header = "Coder-Session-Token"

    /// Sends `request` with the Coder token when its URL is under the app address; any other URL
    /// is sent as it is. Coder's own answers become `CoderGateError`s; a rejected token is
    /// renewed and the request sent once more.
    func send<Body>(_ request: URLRequest, via send: (URLRequest) async throws -> (Body, URLResponse),
                    body: (Body) -> Data?) async throws -> (Body, URLResponse) {
        guard let url = request.url, link.covers(url) else { return try await send(request) }
        let sent = await token()
        var answer = try await send(Self.with(request, token: sent))
        if Self.classify(answer.1, body: body(answer.0)) == .signInNeeded {
            switch await refresh(sent) {
            case .token(let t):
                answer = try await send(Self.with(request, token: t))
            case .signInNeeded: throw CoderGateError.signInNeeded
            case .failed: throw CoderGateError.refreshFailed
            }
        }
        switch Self.classify(answer.1, body: body(answer.0)) {
        case .passed: return answer
        case .signInNeeded: throw CoderGateError.signInNeeded
        case .unavailable(let status): throw CoderGateError.unavailable(status: status)
        }
    }

    func send(_ request: URLRequest, via send: (URLRequest) async throws -> (Data, URLResponse)) async throws -> (Data, URLResponse) {
        try await self.send(request, via: send, body: { $0 })
    }

    /// Opens an event stream through the gate. An error answer's body is read first: Coder's
    /// JSON rejection is told apart from Xum's only by it.
    func stream(_ request: URLRequest, via open: HTTPTransport.Stream) async throws -> (AsyncThrowingStream<Data, Error>, URLResponse) {
        let (body, response) = try await send(request, via: { r -> (StreamBody, URLResponse) in
            let (chunks, response) = try await open(r)
            guard let code = (response as? HTTPURLResponse)?.statusCode, !(200..<300).contains(code) else { return (.live(chunks), response) }
            var data = Data()
            for try await chunk in chunks {
                data.append(chunk)
                if data.count >= 65_536 { break }
            }
            return (.read(data), response)
        }, body: { if case .read(let d) = $0 { d } else { nil } })
        switch body {
        case .live(let chunks): return (chunks, response)
        case .read(let data):
            return (AsyncThrowingStream { $0.yield(data); $0.finish() }, response)
        }
    }

    private enum StreamBody {
        case live(AsyncThrowingStream<Data, Error>)
        case read(Data)
    }

    /// An HTTPTransport that sends every request through this gate.
    func wrap(_ base: HTTPTransport) -> HTTPTransport {
        let gate = self
        let open = base.stream ?? APIClient.liveStream(followRedirects: false)
        return HTTPTransport(stream: { r in try await gate.stream(r, via: open) },
                             send: { r in try await gate.send(r, via: base.send) })
    }

    private static func with(_ request: URLRequest, token: String?) -> URLRequest {
        var r = request
        r.setValue(token, forHTTPHeaderField: header)
        return r
    }

    enum Answer: Equatable { case passed, signInNeeded, unavailable(Int) }

    /// Tells Coder's answers from the Xum server's. Without a usable credential the proxy
    /// redirects to the app sign-in (`/api/v2/applications/auth-redirect`) or the dashboard login;
    /// a credential it refuses outright gets a 401 or 403 from Coder's API key check, which sets
    /// `WWW-Authenticate: Bearer realm="coder"` and answers `{message, detail}`; a workspace,
    /// agent or app it cannot reach gets one of its HTML error pages. Xum answers in JSON.
    static func classify(_ response: URLResponse, body: Data?) -> Answer {
        guard let http = response as? HTTPURLResponse else { return .passed }
        let code = http.statusCode
        if (300..<400).contains(code) {
            let location = http.value(forHTTPHeaderField: "Location").flatMap { URL(string: $0) }?.path() ?? ""
            return location.hasSuffix("/api/v2/applications/auth-redirect") || location.hasSuffix("/login") ? .signInNeeded : .passed
        }
        if code == 401 || code == 403 {
            let realm = http.value(forHTTPHeaderField: "WWW-Authenticate")?.lowercased().contains("realm=\"coder\"") == true
            if realm || isCoderError(body) { return .signInNeeded }
            return .passed
        }
        if !(200..<300).contains(code), http.value(forHTTPHeaderField: "Content-Type")?.lowercased().hasPrefix("text/html") == true {
            return .unavailable(code)
        }
        return .passed
    }

    /// Coder's `codersdk.Response`: a `message` without the `code` of an oRPC error or the
    /// `error` of the Xum server's auth check.
    private static func isCoderError(_ body: Data?) -> Bool {
        guard let o = body.flatMap(JSONValue.parse)?.object, o["message"]?.string != nil else { return false }
        return o["code"] == nil && o["error"] == nil
    }
}

/// Refuses redirects, so a Coder sign-in redirect reaches the gate as a 3xx instead of ending
/// on the login page's HTML as a 200.
nonisolated final class NoRedirect: NSObject, URLSessionTaskDelegate, Sendable {
    static let shared = NoRedirect()

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
