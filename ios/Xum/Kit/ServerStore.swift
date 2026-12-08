import Foundation
import Observation

/// A saved server (docs/01 §3): its addresses and how this device signs in. The secret itself is
/// only in Keychain.
struct ServerRecord: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var name: String
    /// Never empty; the user's order of preference.
    var addresses: [ServerAddress]
    var credentialKind: CredentialKind
    /// Last four of a token; nil for a session or no sign-in.
    var credentialHint: String?
    /// GitHub session only: the server ends it 30 days later.
    var sessionCreatedAt: Date?
    /// The Bonjour instance name last seen for this server.
    var bonjourName: String?
    var addedAt: Date
    var lastVersion: String?
    var lastConnectedAt: Date?
    /// Set for a server added with "Connect with Coder": reached through that workspace app.
    var coder: CoderLink?

    init(id: String = UUID().uuidString, name: String, addresses: [ServerAddress], credentialKind: CredentialKind,
         credentialHint: String? = nil, sessionCreatedAt: Date? = nil, bonjourName: String? = nil,
         addedAt: Date = Date(), lastVersion: String? = nil, lastConnectedAt: Date? = nil, coder: CoderLink? = nil) {
        self.id = id
        self.name = name
        self.addresses = addresses
        self.credentialKind = credentialKind
        self.credentialHint = credentialHint
        self.sessionCreatedAt = sessionCreatedAt
        self.bonjourName = bonjourName
        self.addedAt = addedAt
        self.lastVersion = lastVersion
        self.lastConnectedAt = lastConnectedAt
        self.coder = coder
    }

    /// The preferred address.
    var baseURL: URL { addresses[0].url }
    var hostLabel: String { addresses[0].label }
    var sessionEndsAt: Date? { sessionCreatedAt?.addingTimeInterval(ServerCredential.sessionLifetime) }

    func address(_ url: URL) -> ServerAddress? { addresses.first { $0.url == url } }

    private enum CodingKeys: String, CodingKey {
        case id, name, addresses, credentialKind, credentialHint, sessionCreatedAt, bonjourName, addedAt, lastVersion, lastConnectedAt
        // Optional, so older builds ignore it; the Coder address itself is saved as a `user`
        // address, which those builds can still decode.
        case coder
        // v1 (`baseURL`, `tokenLast4`): read from a v1 file, and written for the previous build.
        case baseURL, tokenLast4
    }

    /// Whether this came from the v1 shape, so the store writes the migrated file once.
    private(set) var decodedFromV1 = false

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        addedAt = try c.decode(Date.self, forKey: .addedAt)
        lastVersion = try c.decodeIfPresent(String.self, forKey: .lastVersion)
        if let addresses = try c.decodeIfPresent([ServerAddress].self, forKey: .addresses), !addresses.isEmpty {
            self.addresses = addresses
            credentialKind = try c.decode(CredentialKind.self, forKey: .credentialKind)
            credentialHint = try c.decodeIfPresent(String.self, forKey: .credentialHint)
            sessionCreatedAt = try c.decodeIfPresent(Date.self, forKey: .sessionCreatedAt)
            bonjourName = try c.decodeIfPresent(String.self, forKey: .bonjourName)
            lastConnectedAt = try c.decodeIfPresent(Date.self, forKey: .lastConnectedAt)
            coder = try? c.decodeIfPresent(CoderLink.self, forKey: .coder)
        } else {
            let url = try c.decode(URL.self, forKey: .baseURL)
            // The user consented to plain HTTP when they added an http server.
            addresses = [ServerAddress(url: url, source: .user, allowsPlainHTTP: url.scheme?.lowercased() == "http")]
            // Records from before sign-in kinds existed always held a server token.
            credentialKind = try c.decodeIfPresent(CredentialKind.self, forKey: .credentialKind) ?? .token
            let last4 = try c.decodeIfPresent(String.self, forKey: .tokenLast4) ?? ""
            credentialHint = credentialKind == .token && !last4.isEmpty ? last4 : nil
            decodedFromV1 = true
        }
        let decodedName = try c.decode(String.self, forKey: .name).trimmingCharacters(in: .whitespaces)
        name = decodedName.isEmpty ? ServerAddress.suggestedName(for: addresses[0].url) : decodedName
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(name, forKey: .name)
        try c.encode(addresses, forKey: .addresses)
        try c.encode(credentialKind, forKey: .credentialKind)
        try c.encodeIfPresent(credentialHint, forKey: .credentialHint)
        try c.encodeIfPresent(sessionCreatedAt, forKey: .sessionCreatedAt)
        try c.encodeIfPresent(bonjourName, forKey: .bonjourName)
        try c.encode(addedAt, forKey: .addedAt)
        try c.encodeIfPresent(lastVersion, forKey: .lastVersion)
        try c.encodeIfPresent(lastConnectedAt, forKey: .lastConnectedAt)
        try c.encodeIfPresent(coder, forKey: .coder)
        // The build before v2 requires these to decode the file at all: written so a rollback
        // keeps the saved servers.
        try c.encode(baseURL, forKey: .baseURL)
        try c.encode(credentialHint ?? "", forKey: .tokenLast4)
    }

    static func == (a: ServerRecord, b: ServerRecord) -> Bool {
        a.id == b.id && a.name == b.name && a.addresses == b.addresses && a.credentialKind == b.credentialKind
            && a.credentialHint == b.credentialHint && a.sessionCreatedAt == b.sessionCreatedAt && a.bonjourName == b.bonjourName
            && a.addedAt == b.addedAt && a.lastVersion == b.lastVersion && a.lastConnectedAt == b.lastConnectedAt && a.coder == b.coder
    }

    func hash(into h: inout Hasher) { h.combine(id) }
}

extension ServerRecord {
    /// Whether a pasted Xum link is for this server. In a Coder workspace `xum server` prints its
    /// link with the workspace's own address (`http://localhost:4555/?token=...`), never the Coder
    /// URL, so there a loopback link counts too.
    func owns(_ link: ServerAddressInput) -> Bool {
        let known = addresses.map(\.url)
        return link.candidates.contains { url in
            known.contains(url) || (coder != nil && url.scheme == "http" && ServerAddress.isProtected(url))
        }
    }
}

extension Array where Element == ServerRecord {
    /// The saved server an address (same scheme, host, port and path) or a Bonjour name belongs to.
    func match(url: URL, bonjourName: String? = nil) -> ServerRecord? {
        if let hit = first(where: { $0.address(url) != nil }) { return hit }
        if let bonjourName { return first { $0.bonjourName == bonjourName } }
        return nil
    }
}

/// The pre-v2 status, kept read-only so screens written against it still build.
enum ServerReachability: Equatable, Sendable {
    case unknown
    case checking
    case online(latencyMs: Int, version: String)
    case unauthorized
    case offline(since: Date)
}

/// Saved servers (JSON in Application Support; secrets only in Keychain), the current one, and
/// what the last probe of each found.
@Observable
final class ServerStore {
    private(set) var servers: [ServerRecord] = []
    var currentID: String? {
        didSet { defaults.set(currentID, forKey: "xum.currentServer") }
    }
    private(set) var status: [String: ServerStatus] = [:]
    /// The address that answered the last probe, per server.
    private(set) var activeURL: [String: URL] = [:]
    /// Last `/version` round trip per address.
    private(set) var latency: [URL: Int] = [:]
    private(set) var lastChecked: [String: Date] = [:]
    /// Whether the server offers GitHub sign-in, from its options; in memory only.
    private(set) var offersGitHub: [String: Bool] = [:]
    /// A saved server Bonjour found again on another port (docs/01 §9).
    private(set) var movedNearby: [String: MovedAddress] = [:]
    /// Called after a probe changes a server's status or the address in use.
    var onProbe: ((_ id: String, _ before: ServerStatus?, _ activeChanged: Bool) -> Void)?

    struct MovedAddress: Equatable, Sendable {
        var oldPort: Int?
        var newPort: Int?
    }

    var reachability: [String: ServerReachability] {
        status.mapValues { s in
            switch s {
            case .checking: .checking
            case .connected(let ms, let v, _): .online(latencyMs: ms, version: v)
            case .signInNeeded, .coderSignInNeeded: .unauthorized
            case .offline(let since, _): .offline(since: since)
            case .workspaceStopped, .workspaceStarting: .unknown
            }
        }
    }

    private let fileURL: URL
    private let secrets: SecretStore
    /// Shared with AppModel, so its per-server device state uses the same (test) suite.
    let defaults: UserDefaults
    let transport: HTTPTransport
    /// Tests route the store's API clients through `transport` too.
    private let clientTransport: HTTPTransport?
    /// Answers every request for the demo record in process; no other server reaches it.
    @ObservationIgnored private(set) var demo: DemoServer
    private let now: () -> Date
    /// The Coder deployments servers added with "Connect with Coder" are reached through.
    let coderAccounts: CoderAccounts
    /// What a Coder server's probes go over before the gate: redirects refused, so Coder's
    /// sign-in redirect reaches the gate.
    private let coderTransport: HTTPTransport

    enum SaveError: Error, Equatable, LocalizedError {
        case keychain
        var errorDescription: String? { "Could not save the sign-in on this \(DeviceNoun.current)." }
    }

    init(fileURL: URL? = nil, secrets: SecretStore = KeychainSecretStore(), defaults: UserDefaults = .standard,
         transport: HTTPTransport = APIClient.liveTransport, routeClients: Bool = false, demo: DemoServer = DemoServer(),
         coderAccounts: CoderAccounts? = nil, now: @escaping () -> Date = Date.init) {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        self.fileURL = fileURL ?? dir.appending(path: "servers.json")
        self.secrets = secrets
        self.defaults = defaults
        self.transport = transport
        clientTransport = routeClients ? transport : nil
        self.demo = demo
        self.now = now
        // Beside a given servers file (tests), so stores never share accounts.
        let accountsFile = fileURL.map { $0.deletingPathExtension().appendingPathExtension("coder-accounts.json") }
        self.coderAccounts = coderAccounts ?? CoderAccounts(fileURL: accountsFile, secrets: secrets, transport: routeClients ? transport : APIClient.probeTransport)
        coderTransport = routeClients ? transport : HTTPTransport(send: APIClient.live(APIClient.probeSession, followRedirects: false))
        if let d = try? Data(contentsOf: self.fileURL), let s = try? JSONDecoder().decode([ServerRecord].self, from: d) {
            servers = s
            if s.contains(where: \.decodedFromV1) { persist() }
        }
        let saved = defaults.string(forKey: "xum.currentServer")
        currentID = servers.contains(where: { $0.id == saved }) ? saved : servers.first?.id
    }

    var current: ServerRecord? { servers.first { $0.id == currentID } }
    var currentStatus: ServerStatus? { currentID.flatMap { status[$0] } }

    func server(_ id: String) -> ServerRecord? { servers.first { $0.id == id } }

    /// `nil` for a server without auth, and when the Keychain item is gone: a restored backup or a
    /// new device does not carry this-device-only items.
    func credential(for id: String) -> ServerCredential? {
        guard let rec = server(id), !rec.isDemo, let secret = secrets.secret(for: id) else { return nil }
        return ServerCredential(kind: rec.credentialKind, secret: secret)
    }

    func credentialKind(for id: String) -> CredentialKind { server(id)?.credentialKind ?? .none }

    /// The address calls go to: the one that last answered, else the first, skipping plain HTTP
    /// the user has not allowed (docs/01 §10) unless no other address is left.
    func url(for server: ServerRecord) -> URL {
        let candidates = (activeURL[server.id].flatMap(server.address).map { [$0] } ?? []) + server.addresses
        return (candidates.first(where: \.mayCarryCredentials) ?? candidates[0]).url
    }

    func client(for server: ServerRecord) -> APIClient {
        let url = url(for: server)
        // No address may carry it: call without it, which a server with auth answers with 401.
        let credential = server.address(url)?.mayCarryCredentials == true ? credential(for: server.id) : nil
        let id = server.id
        var c = APIClient(baseURL: url, credential: credential, transport: server.isDemo ? demo.transport : clientTransport) { [weak self] in
            self?.markUnauthorized(id, credential: credential)
        }
        c.coder = coderGate(for: server)
        c.onTransportFailure = { [weak self] in self?.lostConnection(id) }
        c.providerOptions = { [weak self] in self?.providerOptions?(id) }
        return c
    }

    /// Adds the Coder credential to a Coder server's requests; nil for any other server.
    func coderGate(for server: ServerRecord) -> CoderGate? {
        server.coder.map(coderGate(for:))
    }

    func coderGate(for link: CoderLink) -> CoderGate {
        let accounts = coderAccounts
        return CoderGate(link: link, token: { await accounts.accessToken(for: link.deployment) },
                         refresh: { await accounts.renew(link.deployment, rejected: $0) })
    }

    /// Whether a workspace app or port answers `/version` as a Xum server, for the Connect
    /// with Coder picker. Only orders the list, so it gives up quickly.
    func answersAsXum(_ link: CoderLink, timeout: TimeInterval = 3) async -> Bool {
        if case .xum = await ServerProbe.version(at: link.appURL, timeout: timeout, transport: coderGate(for: link).wrap(coderTransport)) {
            return true
        }
        return false
    }

    /// Requests that must see a redirect instead of following it (Coder deployment discovery).
    var noRedirectTransport: HTTPTransport { coderTransport }

    /// What requests made for a server outside its APIClient (probes, sign-in checks) go over.
    func transport(for server: ServerRecord) -> HTTPTransport {
        if server.isDemo { return demo.transport }
        return coderGate(for: server)?.wrap(coderTransport) ?? transport
    }

    /// The saved provider options of a server, by id (AppModel's server config).
    var providerOptions: ((String) -> JSONValue?)?

    private var probing: Set<String> = []

    /// A call lost the server: probe it now (once at a time, at most every few seconds), so a
    /// server that went away turns Offline while its list is on screen (docs/01 §7.7).
    func lostConnection(_ id: String) {
        guard !probing.contains(id), lastChecked[id].map({ now().timeIntervalSince($0) > 3 }) ?? true else { return }
        probing.insert(id)
        Task {
            await refresh(id)
            probing.remove(id)
        }
    }

    var currentClient: APIClient? { current.map(client(for:)) }

    /// Any 401 moves the server to Sign-in needed at once. One from a client built before a
    /// sign-in must not mark the new credential rejected.
    func markUnauthorized(_ id: String, credential: ServerCredential?) {
        guard let rec = server(id), self.credential(for: id) == credential else { return }
        let reason = ServerProbe.signInReason(sent: credential, sessionCreatedAt: rec.sessionCreatedAt, now: now())
        let before = status[id]
        guard before != .signInNeeded(reason) else { return }
        status[id] = .signInNeeded(reason)
        onProbe?(id, before, false)
    }

    // MARK: Adding and signing in

    /// Saves a server once sign-in succeeded (or none is needed) and makes it current. An address
    /// or Bonjour name a saved server already has updates that server instead of adding another.
    /// Throws, and saves nothing, when Keychain refuses the credential.
    @discardableResult
    func save(address: ServerAddress, name: String, version: String?, credential: ServerCredential?,
              bonjourName: String? = nil, coder: CoderLink? = nil) throws(SaveError) -> ServerRecord {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        let finalName = trimmed.isEmpty ? ServerAddress.suggestedName(for: address.url) : trimmed
        if let existing = servers.match(url: address.url, bonjourName: bonjourName),
           let i = servers.firstIndex(where: { $0.id == existing.id }) {
            if let credential { try store(credential, at: i) }
            if let j = servers[i].addresses.firstIndex(where: { $0.url == address.url }) {
                servers[i].addresses[j].allowsPlainHTTP = servers[i].addresses[j].allowsPlainHTTP || address.allowsPlainHTTP
            } else {
                servers[i].addresses.insert(address, at: 0)
            }
            // A Coder app URL without a token says nothing about the server's sign-in.
            if credential == nil, coder == nil { setNoAuth(at: i) }
            servers[i].lastVersion = version ?? servers[i].lastVersion
            servers[i].bonjourName = bonjourName ?? servers[i].bonjourName
            servers[i].coder = coder ?? servers[i].coder
            currentID = servers[i].id
            status[servers[i].id] = nil
            persist()
            return servers[i]
        }
        let id = UUID().uuidString
        if let credential, !secrets.save(credential.secret, for: id) { throw .keychain }
        var rec = ServerRecord(id: id, name: finalName, addresses: [address], credentialKind: credential?.kind ?? .none,
                               bonjourName: bonjourName, lastVersion: version, coder: coder)
        if let credential { apply(credential, to: &rec) }
        servers.append(rec)
        currentID = id
        persist()
        return rec
    }

    /// Replaces the server's credential after a sign-in. Throws when Keychain refuses it; the old
    /// one stays.
    func setCredential(_ credential: ServerCredential, for id: String) throws(SaveError) {
        guard let i = servers.firstIndex(where: { $0.id == id }) else { return }
        try store(credential, at: i)
        status[id] = nil
        persist()
    }

    private func store(_ credential: ServerCredential, at i: Int) throws(SaveError) {
        guard secrets.save(credential.secret, for: servers[i].id) else { throw .keychain }
        apply(credential, to: &servers[i])
    }

    private func apply(_ credential: ServerCredential, to rec: inout ServerRecord) {
        rec.credentialKind = credential.kind
        rec.credentialHint = credential.hint
        rec.sessionCreatedAt = credential.kind == .githubSession ? now() : nil
    }

    private func setNoAuth(at i: Int) {
        guard servers[i].credentialKind != .none || secrets.secret(for: servers[i].id) != nil else { return }
        secrets.delete(servers[i].id)
        servers[i].credentialKind = .none
        servers[i].credentialHint = nil
        servers[i].sessionCreatedAt = nil
    }

    /// Removes this device's credential; the server then needs a sign-in.
    func clearCredential(_ id: String) {
        guard let i = servers.firstIndex(where: { $0.id == id }) else { return }
        secrets.delete(id)
        servers[i].credentialHint = nil
        servers[i].sessionCreatedAt = nil
        if servers[i].credentialKind == .githubSession { servers[i].credentialKind = .token }
        status[id] = .signInNeeded(.noCredential)
        persist()
    }

    /// Signs out (docs/01 §6.3): revoke this device's GitHub session on the server, then forget it
    /// here either way. Returns false when the revoke did not reach the server.
    @discardableResult
    func signOut(_ id: String) async -> Bool {
        var revoked = true
        let signedOut = credential(for: id)
        if let s = server(id), case .githubSession = signedOut {
            revoked = (try? await client(for: s).revokeCurrentSession()) != nil
        }
        // A sign-in that finished during the revoke stored a newer credential: keep it.
        if credential(for: id) == signedOut { clearCredential(id) }
        return revoked
    }

    // MARK: Editing

    func rename(_ id: String, to name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty, let i = servers.firstIndex(where: { $0.id == id }) else { return }
        servers[i].name = trimmed
        persist()
    }

    /// Adds an address unless the server has it; another saved server's address is refused.
    @discardableResult
    func addAddress(_ address: ServerAddress, to id: String, first: Bool = false) -> Bool {
        // The demo's reserved host joins no record, and the demo record takes no other address:
        // either would let a server's reported addresses change which transport a record uses.
        guard address.url.host() != DemoServer.host, let i = servers.firstIndex(where: { $0.id == id }), !servers[i].isDemo,
              servers.match(url: address.url) == nil || servers[i].address(address.url) != nil else { return false }
        if let j = servers[i].addresses.firstIndex(where: { $0.url == address.url }) {
            if first { servers[i].addresses.insert(servers[i].addresses.remove(at: j), at: 0) }
        } else if first {
            servers[i].addresses.insert(address, at: 0)
        } else {
            servers[i].addresses.append(address)
        }
        persist()
        return true
    }

    /// Never removes the last address.
    func removeAddress(_ url: URL, from id: String) {
        guard let i = servers.firstIndex(where: { $0.id == id }), servers[i].addresses.count > 1 else { return }
        servers[i].addresses.removeAll { $0.url == url }
        if activeURL[id] == url { activeURL[id] = nil }
        persist()
    }

    func allowPlainHTTP(_ url: URL, for id: String) {
        guard let i = servers.firstIndex(where: { $0.id == id }),
              let j = servers[i].addresses.firstIndex(where: { $0.url == url }) else { return }
        servers[i].addresses[j].allowsPlainHTTP = true
        persist()
    }

    func forget(_ id: String) {
        if server(id)?.isDemo != true { secrets.delete(id) }
        servers.removeAll { $0.id == id }
        status[id] = nil
        activeURL[id] = nil
        if currentID == id { currentID = servers.first?.id }
        persist()
    }

    /// Leaving the demo drops what its session changed: the next one gets a new server, and the
    /// old one ends its turns and streams.
    func endDemoSession() {
        let ended = demo
        demo = DemoServer(pace: ended.pace)
        Task { await ended.reset() }
    }

    /// Removes the server at once; a GitHub session is revoked on the server in the background,
    /// so an offline server does not hold up the removal.
    func remove(_ id: String) {
        let revoke = server(id).flatMap { s -> APIClient? in
            guard case .githubSession = credential(for: id) else { return nil }
            return client(for: s)
        }
        forget(id)
        if let revoke { Task { try? await revoke.revokeCurrentSession() } }
    }

    /// Addresses the server reports (`server.getApiServerStatus().networkBaseUrls`), saved as
    /// `reported` and never used over plain HTTP until the user allows it.
    func addReported(_ urls: [URL], to id: String) {
        // A workspace's own addresses (its localhost) are not reachable from here.
        guard server(id)?.coder == nil else { return }
        for url in urls where !ServerAddress.isProtected(url) || url.scheme == "https" {
            if server(id)?.address(url) == nil, servers.match(url: url) == nil {
                addAddress(ServerAddress(url: url, source: .reported), to: id)
            }
        }
    }

    /// A Bonjour service. A saved server with this instance name at another port gets the new
    /// address first (the desktop app picks a new port on every launch).
    /// Returns the server that moved.
    @discardableResult
    func noteNearby(name: String, url: URL) -> String? {
        guard let rec = servers.first(where: { $0.bonjourName == name }), rec.address(url) == nil else { return nil }
        let old = rec.addresses.first { $0.url.host() == url.host() }?.url ?? rec.baseURL
        // Plain-HTTP consent is for one exact URL: any device on the LAN can advertise this name,
        // so the new port carries no credential until the user allows it (PlainHTTPOnlyRow).
        guard addAddress(ServerAddress(url: url, source: .bonjour), to: rec.id, first: true) else { return nil }
        movedNearby[rec.id] = MovedAddress(oldPort: old.port, newPort: url.port)
        activeURL[rec.id] = nil
        return rec.id
    }

    func rememberBonjourName(_ name: String, for id: String) {
        guard let i = servers.firstIndex(where: { $0.id == id }), servers[i].bonjourName != name else { return }
        servers[i].bonjourName = name
        persist()
    }

    // MARK: Probe

    /// Runs the probe sequence for one server. A server that already has a status keeps showing
    /// it while the probe runs.
    func refresh(_ id: String) async {
        await refresh(id, rereadCoderToken: true)
    }

    private func refresh(_ id: String, rereadCoderToken: Bool) async {
        guard let rec = server(id) else { return }
        let firstCheck = status[id] == nil
        if firstCheck { status[id] = .checking }
        let credential = credential(for: id)
        let addresses = activeFirst(rec)
        var outcome = await ServerProbe.run(addresses: addresses, credential: credential, sessionCreatedAt: rec.sessionCreatedAt,
                                            now: now(), transport: transport(for: rec))
        if let link = rec.coder, !Task.isCancelled {
            if case .unavailable = outcome.coder { outcome.status = await workspaceStatus(link) ?? outcome.status }
            // The workspace's template may have given the server a new token: read it once
            // before asking for a sign-in.
            if rereadCoderToken, case .signInNeeded = outcome.status, credential?.kind != .githubSession,
               let token = await xumToken(link), token != credential?.secret, self.credential(for: id) == credential {
                try? setCredential(.token(token), for: id)
                return await refresh(id, rereadCoderToken: false)
            }
        }
        // Cancelling fails the requests in flight, which reads as no answer: not a sign of Offline.
        if Task.isCancelled {
            if firstCheck, status[id] == .checking { status[id] = nil }
            return
        }
        // Forgotten, or signed in again, while the probe ran.
        guard let i = servers.firstIndex(where: { $0.id == id }), self.credential(for: id) == credential else { return }
        apply(outcome, at: i)
    }

    // MARK: Coder

    /// What the workspace behind a Coder app that did not answer is doing; nil when it runs
    /// (the server itself is down) or Coder could not tell.
    private func workspaceStatus(_ link: CoderLink) async -> ServerStatus? {
        do {
            let w = try await coderAccounts.withClient(link.deployment) { c throws(CoderClient.Failure) in try await c.workspace(link.workspaceID) }
            switch w.state {
            case .starting: return .workspaceStarting
            case .stopping, .stopped, .failed: return .workspaceStopped
            case .running, .other: return nil
            }
        } catch .unauthorized {
            return .coderSignInNeeded
        } catch {
            return nil
        }
    }

    /// The Xum token in the workspace app's URL (the `coder/xum` module puts it there).
    func xumToken(_ link: CoderLink) async -> String? {
        let w = try? await coderAccounts.withClient(link.deployment) { c throws(CoderClient.Failure) in try await c.workspace(link.workspaceID) }
        let app = w?.agents.first { $0.name == link.agentName }?.apps.first { $0.slug == link.appSlug }
        return app.flatMap { CoderAppURL.xumToken(fromAppURL: $0.url) }
    }

    /// Starts a Coder server's stopped workspace, then waits until its app answers (at most
    /// `timeout`) and probes it.
    func startWorkspace(_ id: String, poll: Duration = .seconds(3), timeout: Duration = .seconds(600)) async throws(CoderClient.Failure) {
        guard let link = server(id)?.coder else { return }
        try await coderAccounts.withClient(link.deployment) { c throws(CoderClient.Failure) in try await c.start(link.workspaceID) }
        let before = status[id]
        status[id] = .workspaceStarting
        onProbe?(id, before, false)
        let clock = ContinuousClock()
        let deadline = clock.now + timeout
        while clock.now < deadline, !Task.isCancelled {
            try? await Task.sleep(for: poll)
            guard let w = try? await coderAccounts.withClient(link.deployment, { c throws(CoderClient.Failure) in try await c.workspace(link.workspaceID) })
            else { continue }
            if w.state == .failed || w.state == .stopped { break }
            let agent = w.agents.first { $0.name == link.agentName }
            let health = agent?.apps.first { $0.slug == link.appSlug }?.health ?? ""
            if w.state == .running, agent?.status == "connected", ["healthy", "disabled", ""].contains(health) { break }
        }
        await refresh(id)
    }

    /// Whether any saved server is still reached through this deployment.
    func usesCoder(_ deployment: URL) -> Bool { servers.contains { $0.coder?.deployment == deployment } }

    /// Keeps the address that answered last in front, so a working one is not retried after a
    /// dead one on every probe.
    private func activeFirst(_ rec: ServerRecord) -> [ServerAddress] {
        guard let active = activeURL[rec.id], let a = rec.address(active) else { return rec.addresses }
        return [a] + rec.addresses.filter { $0.url != active }
    }

    private func apply(_ outcome: ServerProbe.Outcome, at i: Int) {
        let id = servers[i].id
        let before = status[id]
        var next = outcome.status
        if case .offline(_, let only) = next, case .offline(let since, _) = before { next = .offline(since: since, plainHTTPOnly: only) }
        for (url, ms) in outcome.latency { latency[url] = ms }
        let activeChanged = outcome.activeURL != nil && outcome.activeURL != activeURL[id]
        if let url = outcome.activeURL { activeURL[id] = url }
        if let github = outcome.offersGitHub { offersGitHub[id] = github }
        lastChecked[id] = now()
        var dirty = false
        if outcome.authOff, servers[i].credentialKind != .none {
            setNoAuth(at: i)
            dirty = true
        }
        if case .connected(_, let version, false) = next {
            if servers[i].lastVersion != version { servers[i].lastVersion = version; dirty = true }
            if servers[i].lastConnectedAt.map({ now().timeIntervalSince($0) > 300 }) ?? true {
                servers[i].lastConnectedAt = now()
                dirty = true
            }
            movedNearby[id] = nil
        }
        if dirty { persist() }
        status[id] = next
        if before != next || activeChanged { onProbe?(id, before, activeChanged) }
    }

    func refreshAll() async {
        await withTaskGroup(of: Void.self) { g in
            for s in servers { g.addTask { await self.refresh(s.id) } }
        }
    }

    /// Kept for screens that still call it by record.
    func refreshReachability(_ server: ServerRecord) async { await refresh(server.id) }

    private func persist() {
        if let d = try? JSONEncoder().encode(servers) { try? d.write(to: fileURL, options: .atomic) }
    }
}
