import Foundation
import Observation

/// A Coder deployment this device is signed in to, shared by every server reached through it.
/// The tokens live only in Keychain.
nonisolated struct CoderAccount: Codable, Hashable, Sendable {
    enum Method: String, Codable, Sendable {
        /// Signed in through Coder's OAuth2 provider: the token renews itself.
        case oauth
        /// A session token pasted from `/cli-auth`: it cannot be renewed.
        case pastedToken
    }

    /// The deployment's base URL, ending in "/".
    var deployment: URL
    var userID: String
    var username: String
    var method: Method
    /// OAuth only: the client this app registered on the deployment, and its endpoints.
    var clientID: String?
    var tokenEndpoint: URL?
    var revocationEndpoint: URL?
    /// The deployment's wildcard app host as last read (empty: none), so a pasted app URL can
    /// be matched to this account without asking anyone.
    var appHost: String?

    var label: String { ServerAddress.label(deployment) }
}

/// Coder's REST API on one deployment, with a Coder token.
nonisolated struct CoderClient: Sendable {
    let deployment: URL
    let transport: HTTPTransport
    let token: String?

    enum Failure: Error, Equatable, LocalizedError {
        case unauthorized
        case forbidden(String)
        case http(Int, String)
        case transport(String)
        case decoding

        var errorDescription: String? {
            switch self {
            case .unauthorized: "Coder did not accept the sign-in."
            case .forbidden(let m): m.isEmpty ? "Coder did not allow this." : m
            case .http(let code, let m): m.isEmpty ? "Coder answered \(code)." : m
            case .transport(let m): m
            case .decoding: "Unexpected answer from Coder."
            }
        }
    }

    func get(_ path: String) async throws(Failure) -> JSONValue {
        try await send(request(path))
    }

    func post(_ path: String, _ body: JSONValue) async throws(Failure) -> JSONValue {
        var r = request(path)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try? JSONEncoder().encode(body)
        return try await send(r)
    }

    private func request(_ path: String) -> URLRequest {
        var r = URLRequest(url: URL(string: path, relativeTo: deployment)?.absoluteURL ?? deployment)
        r.timeoutInterval = 15
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        r.setValue(APIClient.userAgent, forHTTPHeaderField: "User-Agent")
        if let token { r.setValue(token, forHTTPHeaderField: CoderGate.header) }
        return r
    }

    private func send(_ r: URLRequest) async throws(Failure) -> JSONValue {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await transport.send(r)
        } catch {
            throw .transport(error.localizedDescription)
        }
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        let json = JSONValue.parse(data)
        let message = json?["message"]?.string ?? ""
        switch code {
        case 200..<300: return json ?? .null
        case 401: throw .unauthorized
        case 403: throw .forbidden(message)
        default: throw .http(code, message)
        }
    }

    // MARK: Routes

    /// `oauth2_provider` from the unauthenticated `GET /api/v2/buildinfo`; nil when the
    /// address is not a Coder deployment.
    func providerEnabled() async throws(Failure) -> Bool? {
        let info = try await get("api/v2/buildinfo")
        guard info["version"]?.string != nil else { return nil }
        return info["oauth2_provider"]?.bool ?? false
    }

    func metadata() async -> CoderOAuth.Metadata? {
        guard let (data, response) = try? await transport.send(CoderOAuth.metadataRequest(deployment: deployment)),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return CoderOAuth.Metadata(json: JSONValue.parse(data))
    }

    func me() async throws(Failure) -> (id: String, username: String) {
        let me = try await get("api/v2/users/me")
        guard let id = me["id"]?.string, let name = me["username"]?.string else { throw .decoding }
        return (id, name)
    }

    /// Every page of the user's workspaces.
    func workspaces(pageSize: Int = 100) async throws(Failure) -> [CoderWorkspace] {
        var all: [JSONValue] = []
        while true {
            let page = try await get("api/v2/workspaces?q=owner:me&limit=\(pageSize)&offset=\(all.count)")
            let rows = page["workspaces"]?.array ?? []
            all += rows
            guard !rows.isEmpty, all.count < page["count"]?.int ?? 0 else { break }
        }
        return all.compactMap(CoderWorkspace.init(json:))
    }

    func workspace(_ id: String) async throws(Failure) -> CoderWorkspace {
        guard let w = CoderWorkspace(json: try await get("api/v2/workspaces/\(id)")) else { throw .decoding }
        return w
    }

    /// The wildcard app host (`*.apps.example.com`); empty when the deployment has none.
    func appHost() async throws(Failure) -> String {
        try await get("api/v2/applications/host")["host"]?.string ?? ""
    }

    func workspace(owner: String, name: String) async throws(Failure) -> CoderWorkspace {
        let path = "api/v2/users/\(Self.segment(owner))/workspace/\(Self.segment(name))"
        guard let w = CoderWorkspace(json: try await get(path)) else { throw .decoding }
        return w
    }

    /// The TCP ports a running agent sees listening, apart from the template's own apps.
    func listeningPorts(agentID: String) async throws(Failure) -> [(port: Int, process: String)] {
        var r = request("api/v2/workspaceagents/\(Self.segment(agentID))/listening-ports")
        // Coder waits up to 30 s for an agent it cannot reach.
        r.timeoutInterval = 5
        let list = try await send(r)
        return (list["ports"]?.array ?? []).compactMap { p in
            guard let port = p["port"]?.int, p["network"]?.string ?? "tcp" == "tcp" else { return nil }
            return (port, p["process_name"]?.string ?? "")
        }
    }

    private static func segment(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? s
    }

    func start(_ id: String) async throws(Failure) {
        _ = try await post("api/v2/workspaces/\(id)/builds", ["transition": "start"])
    }
}

/// The Coder deployments this device is signed in to (JSON in Application Support, tokens in
/// Keychain), and the one place their tokens are renewed.
@Observable
final class CoderAccounts {
    private(set) var accounts: [CoderAccount] = []

    private let fileURL: URL
    private let secrets: SecretStore
    let transport: HTTPTransport
    private let now: () -> Date
    /// One renewal per deployment at a time: Coder rotates the refresh token on every use and
    /// refuses the second of two concurrent renewals with the same one.
    @ObservationIgnored private var renewing: [String: Task<CoderRefresh, Never>] = [:]
    /// Bumped by each sign-out, so a renewal that answers afterwards stores nothing.
    @ObservationIgnored private var signOuts: [String: Int] = [:]

    /// Renew this long before the access token expires.
    static let renewalMargin: TimeInterval = 5 * 60

    init(fileURL: URL? = nil, secrets: SecretStore = KeychainSecretStore(), transport: HTTPTransport = APIClient.probeTransport,
         now: @escaping () -> Date = Date.init) {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        self.fileURL = fileURL ?? dir.appending(path: "coder-accounts.json")
        self.secrets = secrets
        self.transport = transport
        self.now = now
        if let d = try? Data(contentsOf: self.fileURL), let a = try? JSONDecoder().decode([CoderAccount].self, from: d) {
            accounts = a
        }
    }

    static func key(_ deployment: URL) -> String { deployment.absoluteString }
    private static func tokensID(_ deployment: URL) -> String { "coder-tokens:" + key(deployment) }
    private static func clientID(_ deployment: URL) -> String { "coder-client:" + key(deployment) }

    func account(for deployment: URL) -> CoderAccount? { accounts.first { $0.deployment == deployment } }

    func tokens(for deployment: URL) -> CoderOAuth.Tokens? {
        secrets.secret(for: Self.tokensID(deployment)).flatMap { try? JSONDecoder().decode(CoderOAuth.Tokens.self, from: Data($0.utf8)) }
    }

    /// The registered OAuth client, kept across sign-outs so the next sign-in reuses it.
    func client(for deployment: URL) -> CoderOAuth.Client? {
        secrets.secret(for: Self.clientID(deployment)).flatMap { try? JSONDecoder().decode(CoderOAuth.Client.self, from: Data($0.utf8)) }
    }

    func saveClient(_ client: CoderOAuth.Client, for deployment: URL) {
        if let d = try? JSONEncoder().encode(client) { _ = secrets.save(String(decoding: d, as: UTF8.self), for: Self.clientID(deployment)) }
    }

    func forgetClient(for deployment: URL) { secrets.delete(Self.clientID(deployment)) }

    /// Stores a sign-in. Throws, and changes nothing, when Keychain refuses the tokens.
    func save(_ account: CoderAccount, tokens: CoderOAuth.Tokens) throws(ServerStore.SaveError) {
        guard store(tokens, for: account.deployment) else { throw .keychain }
        accounts.removeAll { $0.deployment == account.deployment }
        accounts.append(account)
        persist()
    }

    private func store(_ tokens: CoderOAuth.Tokens, for deployment: URL) -> Bool {
        guard let d = try? JSONEncoder().encode(tokens) else { return false }
        return secrets.save(String(decoding: d, as: UTF8.self), for: Self.tokensID(deployment))
    }

    /// The access token to send, renewed first when it expires within `renewalMargin`. A failed
    /// renewal sends the old one: Coder extends a token that is in use, so it may still work.
    func accessToken(for deployment: URL) async -> String? {
        guard account(for: deployment) != nil, let t = tokens(for: deployment) else { return nil }
        if let expires = t.expiresAt, expires.timeIntervalSince(now()) < Self.renewalMargin, t.refresh != nil {
            if case .token(let renewed) = await renew(deployment, rejected: t.access) { return renewed }
        }
        return t.access
    }

    /// Renews after Coder rejected `rejected`. When another renewal already replaced that token,
    /// the newer token is returned without renewing again.
    func renew(_ deployment: URL, rejected: String?) async -> CoderRefresh {
        let key = Self.key(deployment)
        if let running = renewing[key] { return await running.value }
        guard let account = account(for: deployment), let current = tokens(for: deployment) else { return .signInNeeded }
        if let rejected, current.access != rejected { return .token(current.access) }
        guard account.method == .oauth, let refresh = current.refresh, let endpoint = account.tokenEndpoint,
              let clientID = account.clientID else { return .signInNeeded }
        let transport = transport
        let request = CoderOAuth.refreshRequest(endpoint: endpoint, clientID: clientID, refreshToken: refresh)
        let generation = signOuts[key, default: 0]
        let task = Task { [weak self] () -> CoderRefresh in
            guard let (data, response) = try? await transport.send(request) else { return .failed }
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            let json = JSONValue.parse(data)
            guard let self else { return .failed }
            guard self.signOuts[key, default: 0] == generation else { return .signInNeeded }
            if code == 200, let renewed = CoderOAuth.tokens(fromResponse: json, now: self.now()) {
                // Stored before anyone uses it: the old refresh token is already spent.
                var next = renewed
                if next.refresh == nil { next.refresh = refresh }
                return self.store(next, for: deployment) ? .token(next.access) : .failed
            }
            if (400..<500).contains(code), ["invalid_grant", "invalid_client"].contains(json?["error"]?.string) {
                return .signInNeeded
            }
            return .failed
        }
        renewing[key] = task
        let result = await task.value
        if renewing[key] == task { renewing[key] = nil }
        return result
    }

    func apiClient(_ deployment: URL) async -> CoderClient {
        CoderClient(deployment: deployment, transport: transport, token: await accessToken(for: deployment))
    }

    /// Runs `call` with the account's token, and once more after a renewal if Coder answered 401.
    func withClient<T>(_ deployment: URL, _ call: (CoderClient) async throws(CoderClient.Failure) -> T) async throws(CoderClient.Failure) -> T {
        let client = await apiClient(deployment)
        do {
            return try await call(client)
        } catch .unauthorized {
            guard case .token(let t) = await renew(deployment, rejected: client.token) else { throw .unauthorized }
            return try await call(CoderClient(deployment: deployment, transport: transport, token: t))
        }
    }

    func workspace(_ id: String, on deployment: URL) async throws(CoderClient.Failure) -> CoderWorkspace {
        try await withClient(deployment) { c throws(CoderClient.Failure) in try await c.workspace(id) }
    }

    /// The picker needs all agents connected; a saved server waits only for its own app.
    func startWorkspace(_ id: String, on deployment: URL, poll: Duration, timeout: Duration,
                        onStarted: () -> Void = {}, ready: ([CoderWorkspace.Agent]) -> Bool) async throws(CoderClient.Failure) {
        try await withClient(deployment) { c throws(CoderClient.Failure) in try await c.start(id) }
        onStarted()
        let deadline = ContinuousClock.now + timeout
        while ContinuousClock.now < deadline, !Task.isCancelled {
            do { try await Task.sleep(for: poll) } catch { return }
            guard let w = try? await workspace(id, on: deployment) else { continue }
            if w.state == .failed || w.state == .stopped { return }
            if w.state == .running, ready(w.agents) { return }
        }
    }

    /// Reads the deployment's wildcard app host and keeps it on the account.
    func appHost(_ deployment: URL) async throws(CoderClient.Failure) -> String {
        let host = try await withClient(deployment) { c throws(CoderClient.Failure) in try await c.appHost() }
        if let i = accounts.firstIndex(where: { $0.deployment == deployment }), accounts[i].appHost != host {
            accounts[i].appHost = host
            persist()
        }
        return host
    }

    /// The signed-in deployment a pasted app URL belongs to: its wildcard app host matches the
    /// URL's host, or the URL is on the deployment itself (a path app).
    func signedInDeployment(for pasted: CoderPastedURL) -> URL? {
        accounts.first { a in
            if let host = a.appHost, let pattern = CoderHostPattern(host), pattern.match(pasted.url.host() ?? "") != nil { return true }
            return pasted.address(appHost: "", deployment: a.deployment) != nil
        }?.deployment
    }

    /// Signs out: revokes an OAuth sign-in on the deployment, then forgets it here either way.
    func signOut(_ deployment: URL) async {
        signOuts[Self.key(deployment), default: 0] += 1
        renewing[Self.key(deployment)] = nil
        if let account = account(for: deployment), account.method == .oauth, let endpoint = account.revocationEndpoint,
           let clientID = account.clientID, let t = tokens(for: deployment) {
            _ = try? await transport.send(CoderOAuth.revokeRequest(endpoint: endpoint, clientID: clientID, token: t.refresh ?? t.access))
        }
        secrets.delete(Self.tokensID(deployment))
        accounts.removeAll { $0.deployment == deployment }
        persist()
    }

    private func persist() {
        if let d = try? JSONEncoder().encode(accounts) { try? d.write(to: fileURL, options: .atomic) }
    }
}
