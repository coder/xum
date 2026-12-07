import Foundation

/// The probe sequence (docs/01 §5): for each address in order, `GET version` without credentials,
/// then an authenticated `projects/list`, and the sign-in options when the server wants a sign-in.
enum ServerProbe {
    static let versionTimeout: TimeInterval = 6
    /// The https attempt for an address typed without a scheme, before plain HTTP is tried.
    static let httpsGuessTimeout: TimeInterval = 3

    enum VersionAnswer: Equatable, Sendable {
        case xum(version: String, latencyMs: Int)
        case notXum
        case noAnswer
        /// Coder's app proxy answered instead of the server.
        case coder(CoderGateError)
    }

    enum AuthAnswer: Equatable, Sendable {
        case ok
        case unauthorized
        /// Answered with something other than 2xx or 401, or the request failed.
        case failed
        case coder(CoderGateError)
    }

    struct Outcome: Equatable, Sendable {
        var status: ServerStatus
        /// The address that answered.
        var activeURL: URL?
        var latency: [URL: Int] = [:]
        /// Answered 200 with no credential: the server runs without auth.
        var authOff = false
        /// Loaded only for Sign-in needed; nil when the request failed.
        var offersGitHub: Bool?
        /// Coder's app proxy answered for the server's Coder address instead of the server.
        var coder: CoderGateError?
    }

    /// Sends a probe request; Coder's own answers come back as errors to tell apart.
    private static func send(_ r: URLRequest, _ transport: HTTPTransport) async -> Result<(Data, URLResponse), CoderGateError>? {
        do { return .success(try await transport.send(r)) } catch let e as CoderGateError { return .failure(e) } catch { return nil }
    }

    static func version(at url: URL, timeout: TimeInterval = versionTimeout, transport: HTTPTransport) async -> VersionAnswer {
        var r = URLRequest(url: url.appending(path: "version"))
        r.timeoutInterval = timeout
        r.setValue(APIClient.userAgent, forHTTPHeaderField: "User-Agent")
        let start = Date()
        let answer = await send(r, transport)
        if case .failure(let e) = answer { return .coder(e) }
        guard case .success(let (data, response)) = answer else { return .noAnswer }
        let ms = max(Int(Date().timeIntervalSince(start) * 1000), 1)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let v = ServerVersion(xumJSON: JSONValue.parse(data)) else { return .notXum }
        return .xum(version: v.short, latencyMs: ms)
    }

    static func auth(at url: URL, credential: ServerCredential?, transport: HTTPTransport) async -> AuthAnswer {
        var r = APIClient(baseURL: url, credential: credential).request("projects/list", body: nil)
        r.timeoutInterval = versionTimeout
        let answer = await send(r, transport)
        if case .failure(let e) = answer { return .coder(e) }
        guard case .success(let (_, response)) = answer else { return .failed }
        switch (response as? HTTPURLResponse)?.statusCode ?? 0 {
        case 200..<300: return .ok
        case 401: return .unauthorized
        default: return .failed
        }
    }

    /// `githubDeviceFlowEnabled` from `GET auth/server-login/options`; nil when it could not be read.
    static func offersGitHub(at url: URL, transport: HTTPTransport) async -> Bool? {
        var r = URLRequest(url: url.appending(path: "auth/server-login/options"))
        r.timeoutInterval = versionTimeout
        r.setValue(APIClient.userAgent, forHTTPHeaderField: "User-Agent")
        guard let (data, response) = try? await transport.send(r), (response as? HTTPURLResponse)?.statusCode == 200,
              let enabled = JSONValue.parse(data)?["githubDeviceFlowEnabled"]?.bool else { return nil }
        return enabled
    }

    static func signInReason(sent: ServerCredential?, sessionCreatedAt: Date?, now: Date) -> SignInReason {
        guard let sent else { return .noCredential }
        if case .githubSession = sent, let created = sessionCreatedAt,
           now.timeIntervalSince(created) > ServerCredential.sessionLifetime { return .expired }
        return .rejected
    }

    static func run(addresses: [ServerAddress], credential: ServerCredential?, sessionCreatedAt: Date?,
                    now: Date = Date(), transport: HTTPTransport) async -> Outcome {
        var latency: [URL: Int] = [:]
        var plainHTTPOnly: URL?
        var coder: CoderGateError?
        for address in addresses {
            let answer = await version(at: address.url, transport: transport)
            if case .coder(let e) = answer { coder = coder ?? e }
            guard case .xum(let version, let ms) = answer else { continue }
            latency[address.url] = ms
            // Plain HTTP the user has not allowed is never used (docs/01 §10): it would receive
            // the credential, and without one, prompts and settings under this server's name
            // from any LAN device that advertises it.
            if !address.mayCarryCredentials {
                plainHTTPOnly = plainHTTPOnly ?? address.url
                continue
            }
            switch await auth(at: address.url, credential: credential, transport: transport) {
            case .ok:
                return Outcome(status: .connected(latencyMs: ms, version: version, degraded: false),
                               activeURL: address.url, latency: latency, authOff: credential == nil)
            case .unauthorized:
                let reason = signInReason(sent: credential, sessionCreatedAt: sessionCreatedAt, now: now)
                let github = await offersGitHub(at: address.url, transport: transport)
                return Outcome(status: .signInNeeded(reason), activeURL: address.url, latency: latency, offersGitHub: github)
            case .failed:
                return Outcome(status: .connected(latencyMs: ms, version: version, degraded: true),
                               activeURL: address.url, latency: latency)
            case .coder(let e):
                coder = coder ?? e
            }
        }
        if coder == .signInNeeded { return Outcome(status: .coderSignInNeeded, latency: latency, coder: coder) }
        return Outcome(status: .offline(since: now, plainHTTPOnly: plainHTTPOnly), latency: latency, coder: coder)
    }

    /// The add path: what the address field holds, checked without any credential except a
    /// link's token, which goes only where the transport protects it or the user allowed it.
    static func inspect(_ input: ServerAddressInput, allowPlainHTTP: Bool, transport: HTTPTransport) async -> AddressCheck {
        var sawSomething = false
        for (i, url) in input.candidates.enumerated() {
            let guessing = !input.schemeGiven && i == 0
            switch await version(at: url, timeout: guessing ? httpsGuessTimeout : versionTimeout, transport: transport) {
            case .noAnswer, .coder: continue
            case .notXum: sawSomething = true; continue
            case .xum(let v, let ms):
                let open = await auth(at: url, credential: nil, transport: transport)
                var offer: SignInOffer
                if open == .ok {
                    offer = .notRequired
                } else {
                    offer = await offersGitHub(at: url, transport: transport) == true ? .gitHubOrToken : .tokenOnly
                }
                var accepted: Bool?
                if let token = input.token, offer != .notRequired, ServerAddress.isProtected(url) || allowPlainHTTP {
                    accepted = await auth(at: url, credential: .token(token), transport: transport) == .ok
                }
                return .found(FoundServer(url: url, version: v, latencyMs: ms, offer: offer, tokenAccepted: accepted))
            }
        }
        return sawSomething ? .notXum : .noAnswer
    }
}
