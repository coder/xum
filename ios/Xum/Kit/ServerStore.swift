import Foundation
import Observation

struct ServerRecord: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var name: String
    var baseURL: URL
    /// Last four characters of a token credential, for display; empty otherwise.
    var tokenLast4: String
    var addedAt: Date
    var lastVersion: String?
    var credentialKind: CredentialKind

    init(id: String, name: String, baseURL: URL, credentialKind: CredentialKind, tokenLast4: String, addedAt: Date, lastVersion: String?) {
        self.id = id
        self.name = name
        self.baseURL = baseURL
        self.credentialKind = credentialKind
        self.tokenLast4 = tokenLast4
        self.addedAt = addedAt
        self.lastVersion = lastVersion
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, baseURL, tokenLast4, addedAt, lastVersion, credentialKind
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        baseURL = try c.decode(URL.self, forKey: .baseURL)
        tokenLast4 = try c.decodeIfPresent(String.self, forKey: .tokenLast4) ?? ""
        addedAt = try c.decode(Date.self, forKey: .addedAt)
        lastVersion = try c.decodeIfPresent(String.self, forKey: .lastVersion)
        // Records saved before sign-in kinds existed always held a server token.
        credentialKind = try c.decodeIfPresent(CredentialKind.self, forKey: .credentialKind) ?? .token
    }

    /// `devbox.tail4e2c.ts.net:3000`
    var hostLabel: String {
        let h = baseURL.host() ?? baseURL.absoluteString
        if let p = baseURL.port { return "\(h):\(p)" }
        return h
    }
}

enum ServerReachability: Equatable, Sendable {
    case unknown
    case checking
    case online(latencyMs: Int, version: String)
    case unauthorized
    case offline(since: Date)
}

/// Saved servers (JSON in Application Support; secrets only in Keychain) and the current one.
@Observable
final class ServerStore {
    private(set) var servers: [ServerRecord] = []
    var currentID: String? {
        didSet { defaults.set(currentID, forKey: "xum.currentServer") }
    }
    var reachability: [String: ServerReachability] = [:]

    private let fileURL: URL
    private let secrets: SecretStore
    private let defaults: UserDefaults

    init(fileURL: URL? = nil, secrets: SecretStore = KeychainSecretStore(), defaults: UserDefaults = .standard) {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        self.fileURL = fileURL ?? dir.appending(path: "servers.json")
        self.secrets = secrets
        self.defaults = defaults
        if let d = try? Data(contentsOf: self.fileURL), let s = try? JSONDecoder().decode([ServerRecord].self, from: d) {
            servers = s
        }
        let saved = defaults.string(forKey: "xum.currentServer")
        currentID = servers.contains(where: { $0.id == saved }) ? saved : servers.first?.id
    }

    var current: ServerRecord? { servers.first { $0.id == currentID } }

    func server(_ id: String) -> ServerRecord? { servers.first { $0.id == id } }

    /// `nil` when the server has none, also when its Keychain item is gone: a restored backup or
    /// a new device does not carry this-device-only items.
    func credential(for id: String) -> ServerCredential? {
        guard let rec = server(id), let secret = secrets.secret(for: id) else { return nil }
        return ServerCredential(kind: rec.credentialKind, secret: secret)
    }

    func credentialKind(for id: String) -> CredentialKind { credential(for: id)?.kind ?? .none }

    func client(for server: ServerRecord) -> APIClient {
        let credential = credential(for: server.id)
        let id = server.id
        return APIClient(baseURL: server.baseURL, credential: credential) { [weak self] in
            self?.markUnauthorized(id, credential: credential)
        }
    }

    var currentClient: APIClient? { current.map(client(for:)) }

    /// A 401 from a client built before a sign-in must not mark the new credential rejected.
    private func markUnauthorized(_ id: String, credential: ServerCredential?) {
        guard server(id) != nil, self.credential(for: id) == credential else { return }
        reachability[id] = .unauthorized
    }

    /// Adds (or updates, matching on base URL) a server and makes it current. A `nil` credential
    /// keeps the one an existing record has.
    @discardableResult
    func add(baseURL: URL, name: String, version: String?, credential: ServerCredential?) -> ServerRecord {
        let i: Int
        if let existing = servers.firstIndex(where: { $0.baseURL == baseURL }) {
            i = existing
            servers[i].name = name
            servers[i].lastVersion = version ?? servers[i].lastVersion
        } else {
            servers.append(ServerRecord(id: UUID().uuidString, name: name, baseURL: baseURL, credentialKind: .none, tokenLast4: "", addedAt: Date(), lastVersion: version))
            i = servers.count - 1
        }
        if let credential { setCredential(credential, for: servers[i].id) }
        currentID = servers[i].id
        persist()
        return servers[i]
    }

    @discardableResult
    func add(link: ConnectionLink, name: String, version: String?) -> ServerRecord {
        add(baseURL: link.baseURL, name: name, version: version, credential: .token(link.token))
    }

    /// Replaces (or with `nil` clears) the server's credential.
    func setCredential(_ credential: ServerCredential?, for id: String) {
        guard let i = servers.firstIndex(where: { $0.id == id }) else { return }
        if let credential {
            secrets.save(credential.secret, for: id)
            servers[i].credentialKind = credential.kind
            servers[i].tokenLast4 = credential.kind == .token ? String(credential.secret.suffix(4)) : ""
        } else {
            secrets.delete(id)
            servers[i].credentialKind = .none
            servers[i].tokenLast4 = ""
        }
        reachability[id] = .unknown
        persist()
    }

    func rename(_ id: String, to name: String) {
        guard let i = servers.firstIndex(where: { $0.id == id }) else { return }
        servers[i].name = name
        persist()
    }

    enum UpdateError: Error, Equatable { case duplicateURL }

    /// Saves an edited name and base URL; the credential stays (the same server at a new address).
    func update(_ id: String, name: String, baseURL: URL) throws(UpdateError) {
        guard let i = servers.firstIndex(where: { $0.id == id }) else { return }
        if servers.contains(where: { $0.id != id && $0.baseURL == baseURL }) { throw .duplicateURL }
        let moved = servers[i].baseURL != baseURL
        servers[i].name = name
        servers[i].baseURL = baseURL
        if moved {
            servers[i].lastVersion = nil
            reachability[id] = .unknown
        }
        persist()
    }

    func forget(_ id: String) {
        secrets.delete(id)
        servers.removeAll { $0.id == id }
        reachability[id] = nil
        if currentID == id { currentID = servers.first?.id }
        persist()
    }

    /// Signs out: a GitHub session is revoked on the server first (best effort), then the
    /// credential is cleared here.
    func signOut(_ id: String) async {
        if let s = server(id), case .githubSession = credential(for: id) {
            try? await client(for: s).revokeCurrentSession()
        }
        setCredential(nil, for: id)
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

    /// Probes `/version` then an authenticated call, for the status dots and latency chips.
    func refreshReachability(_ server: ServerRecord) async {
        if reachability[server.id] == nil || reachability[server.id] == .unknown { reachability[server.id] = .checking }
        do {
            let (version, ms) = try await APIClient.probe(server.baseURL)
            do {
                _ = try await client(for: server).call("projects/list")
                reachability[server.id] = .online(latencyMs: ms, version: version.short)
                if let i = servers.firstIndex(where: { $0.id == server.id }), servers[i].lastVersion != version.short {
                    servers[i].lastVersion = version.short
                    persist()
                }
            } catch APIError.unauthorized {
                reachability[server.id] = .unauthorized
            }
        } catch {
            if case .offline = reachability[server.id] { return }
            reachability[server.id] = .offline(since: Date())
        }
    }

    func refreshAll() async {
        await withTaskGroup(of: Void.self) { g in
            for s in servers { g.addTask { await self.refreshReachability(s) } }
        }
    }

    private func persist() {
        if let d = try? JSONEncoder().encode(servers) { try? d.write(to: fileURL, options: .atomic) }
    }
}
