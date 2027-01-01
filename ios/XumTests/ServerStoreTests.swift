import Foundation
import Testing
@testable import Xum

nonisolated let xumVersion = #"{"git_describe":"v0.32.3-2-gabc","git_commit":"abc","mode":"server"}"#

/// A Xum server at `base` that accepts `token` (nil: auth off) and may offer GitHub.
nonisolated func xumServer(_ base: String, token: String?, github: Bool? = false, projects: Int = 200) -> @Sendable (URLRequest) -> (Int, String)? {
    { req in
        let url = req.url!.absoluteString
        guard url.hasPrefix(base) else { return nil }
        let path = String(url.dropFirst(base.count))
        switch path {
        case "version": return (200, xumVersion)
        case "api/projects/list":
            if let token, req.value(forHTTPHeaderField: "Authorization") != "Bearer \(token)" { return (401, "{}") }
            return (projects, "[]")
        case "auth/server-login/options":
            guard let github else { return (500, "") }
            return (200, #"{"githubDeviceFlowEnabled":\#(github)}"#)
        default: return (404, "{}")
        }
    }
}

private let v1File = #"[{"id":"s1","name":"devbox","baseURL":"http://192.168.1.20:3000/","tokenLast4":"oken","addedAt":786000000},{"id":"s2","name":"ci","baseURL":"https://ci.example.com/","tokenLast4":"","addedAt":786000001}]"#

@MainActor
struct ServerMigrationTests {
    @Test func v1RecordsBecomeAddressesWithTokenKind() throws {
        let secrets = MemorySecrets()
        secrets.items["s1"] = "old-token"
        let store = makeStore(json: v1File, secrets: secrets)
        let a = try #require(store.server("s1"))
        #expect(a.addresses == [ServerAddress(url: URL(string: "http://192.168.1.20:3000/")!, source: .user, allowsPlainHTTP: true)])
        #expect(a.credentialKind == .token)
        #expect(a.credentialHint == "oken")
        #expect(store.credential(for: "s1") == .token("old-token"))
        let b = try #require(store.server("s2"))
        #expect(b.addresses[0].allowsPlainHTTP == false)
        // No Keychain item: still a token server, which the probe then finds in Sign-in needed.
        #expect(b.credentialKind == .token)
        #expect(store.credential(for: "s2") == nil)
    }

    @Test func migratedFileIsWrittenOnceInTheNewShape() throws {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        _ = makeStore(json: v1File, file: file)
        let written = try #require(JSONValue.parse(try Data(contentsOf: file)))
        #expect(written[0]?["addresses"]?[0]?["url"]?.string == "http://192.168.1.20:3000/")
        let reloaded = makeStore(file: file)
        #expect(reloaded.server("s1")?.addresses.count == 1)
        #expect(reloaded.server("s1")?.decodedFromV1 == false)
    }

    /// The record of the build before v2 (origin/main), decoded the way that build does.
    private struct PreviousBuildRecord: Codable {
        var id: String
        var name: String
        var baseURL: URL
        var tokenLast4: String
        var addedAt: Date
        var lastVersion: String?
    }

    @Test func thePreviousBuildStillReadsTheFile() throws {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        let store = makeStore(json: v1File, file: file)
        try store.save(address: ServerAddress(url: URL(string: "https://new.example.com/")!), name: "new", version: nil, credential: .githubSession("s"))
        let old = try JSONDecoder().decode([PreviousBuildRecord].self, from: Data(contentsOf: file))
        #expect(old.map(\.baseURL.absoluteString) == ["http://192.168.1.20:3000/", "https://ci.example.com/", "https://new.example.com/"])
        #expect(old.map(\.tokenLast4) == ["oken", "", ""])
    }

    @Test func noMissingNameEverLoadsEmpty() throws {
        let store = makeStore(json: #"[{"id":"s1","name":"  ","baseURL":"https://devbox.example.com/","addedAt":1}]"#)
        #expect(store.server("s1")?.name == "devbox")
    }
}

@MainActor
struct ServerSaveTests {
    let a = ServerAddress(url: URL(string: "https://a.example.com/")!)

    @Test func savingAMatchingAddressUpdatesTheRecord() throws {
        let store = makeStore()
        let rec = try store.save(address: a, name: "a", version: nil, credential: .token("t1"))
        let again = try store.save(address: a, name: "other", version: "v1", credential: .token("t2"))
        #expect(again.id == rec.id)
        #expect(store.servers.count == 1)
        #expect(store.credential(for: rec.id) == .token("t2"))
    }

    @Test func aBonjourNameMatchesAcrossPorts() throws {
        let store = makeStore()
        let rec = try store.save(address: ServerAddress(url: URL(string: "http://10.0.0.5:51234/")!), name: "mac", version: nil,
                                 credential: nil, bonjourName: "xum-mac")
        let moved = ServerAddress(url: URL(string: "http://10.0.0.5:51877/")!, source: .bonjour)
        #expect(store.servers.match(url: moved.url, bonjourName: "xum-mac")?.id == rec.id)
        #expect(store.servers.match(url: moved.url) == nil)
    }

    @Test func keychainFailureSavesNothing() {
        let secrets = MemorySecrets()
        secrets.failSaves = true
        let store = makeStore(secrets: secrets)
        #expect(throws: ServerStore.SaveError.keychain) {
            try store.save(address: a, name: "a", version: nil, credential: .token("t"))
        }
        #expect(store.servers.isEmpty)
    }

    @Test func keychainFailureKeepsTheOldCredential() throws {
        let secrets = MemorySecrets()
        let store = makeStore(secrets: secrets)
        let rec = try store.save(address: a, name: "a", version: nil, credential: .token("old"))
        secrets.failSaves = true
        #expect(throws: ServerStore.SaveError.keychain) { try store.setCredential(.githubSession("s"), for: rec.id) }
        #expect(store.credential(for: rec.id) == .token("old"))
        #expect(store.server(rec.id)?.credentialKind == .token)
    }

    @Test func sessionRecordsItsStartForTheEndDate() throws {
        let start = Date(timeIntervalSince1970: 1_000_000)
        let store = makeStore(now: { start })
        let rec = try store.save(address: a, name: "a", version: nil, credential: .githubSession("s"))
        #expect(rec.sessionEndsAt == start.addingTimeInterval(30 * 86400))
        #expect(rec.credentialHint == nil)
    }

    @Test func theLastAddressStays() throws {
        let store = makeStore()
        let rec = try store.save(address: a, name: "a", version: nil, credential: nil)
        store.removeAddress(a.url, from: rec.id)
        #expect(store.server(rec.id)?.addresses.count == 1)
        #expect(store.addAddress(ServerAddress(url: URL(string: "https://b.example.com/")!), to: rec.id))
        store.removeAddress(a.url, from: rec.id)
        #expect(store.server(rec.id)?.addresses.map(\.url.host) == ["b.example.com"])
    }

    @Test func anotherServersAddressIsRefused() throws {
        let store = makeStore()
        let one = try store.save(address: a, name: "a", version: nil, credential: nil)
        let b = ServerAddress(url: URL(string: "https://b.example.com/")!)
        _ = try store.save(address: b, name: "b", version: nil, credential: nil)
        #expect(!store.addAddress(b, to: one.id))
    }

    @Test func reportedPlainHTTPAddressesNeedConsent() throws {
        let store = makeStore()
        let rec = try store.save(address: a, name: "a", version: nil, credential: .token("t"))
        store.addReported([URL(string: "http://192.168.1.20:3000/")!], to: rec.id)
        let reported = try #require(store.server(rec.id)?.addresses.last)
        #expect(reported.source == .reported)
        #expect(!reported.mayCarryCredentials)
    }

    /// What a client for the server would send: its address and whether it carries the credential.
    private func sent(_ store: ServerStore, _ id: String) throws -> (host: String?, credential: Bool) {
        let rec = try #require(store.server(id))
        let r = store.client(for: rec).request("projects/list", body: nil)
        return (r.url?.host(), r.value(forHTTPHeaderField: "Authorization") != nil || r.value(forHTTPHeaderField: "Cookie") != nil)
    }

    @Test func removingTheHTTPSAddressDoesNotSendTheTokenOverUnallowedPlainHTTP() throws {
        let store = makeStore()
        let rec = try store.save(address: a, name: "a", version: nil, credential: .token("t"))
        store.addReported([URL(string: "http://192.168.1.20:3000/")!], to: rec.id)
        store.removeAddress(a.url, from: rec.id)
        let out = try sent(store, rec.id)
        #expect(out.host == "192.168.1.20")
        #expect(!out.credential)
    }

    @Test func aBonjourMoveToUnallowedPlainHTTPKeepsCallsOnTheAllowedAddress() throws {
        let store = makeStore()
        let rec = try store.save(address: a, name: "mac", version: nil, credential: .githubSession("s"), bonjourName: "xum-mac")
        store.noteNearby(name: "xum-mac", url: URL(string: "http://10.0.0.5:51877/")!)
        let out = try sent(store, rec.id)
        #expect(out.host == a.url.host())
        #expect(out.credential)
    }

    @Test(arguments: [false, true])
    func sessionsDecodeCurrentDeviceAndSkipRowsWithoutIDs(wrapped: Bool) async throws {
        let rows = #"[{"label":"Missing ID"},{"id":"s","isCurrent":true,"lastUsedAtMs":1500}]"#
        let client = APIClient(baseURL: a.url, credential: nil, transport: fakeNet { _ in
            (200, wrapped ? #"{"sessions":\#(rows)}"# : rows)
        })
        let sessions = try await client.serverSessions()
        #expect(sessions.map(\.id) == ["s"])
        #expect(sessions.first(where: \.isCurrent)?.lastUsedAt == Date(timeIntervalSince1970: 1.5))
    }

    @Test func signOutKeepsACredentialStoredWhileTheRevokeWasInFlight() async throws {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        let defaults = UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!
        let box = StoreBox()
        let net = HTTPTransport { req in
            let path = req.url?.path() ?? ""
            let body = path.hasSuffix("listSessions") ? #"[{"id":"x","isCurrent":true}]"# : "{}"
            // The user signs in again with a token while the revoke is on the wire.
            if path.hasSuffix("revokeSession") { await MainActor.run { try? box.store?.setCredential(.token("new"), for: box.id) } }
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let store = ServerStore(fileURL: file, secrets: MemorySecrets(), defaults: defaults, transport: net, routeClients: true)
        let rec = try store.save(address: a, name: "a", version: nil, credential: .githubSession("old"))
        box.store = store
        box.id = rec.id
        #expect(await store.signOut(rec.id))
        #expect(store.credential(for: rec.id) == .token("new"))
        #expect(store.status[rec.id]?.signInReason == nil)
    }

    @Test func aBonjourMoveGoesFirst() throws {
        let store = makeStore()
        let old = ServerAddress(url: URL(string: "http://10.0.0.5:51234/")!, allowsPlainHTTP: true)
        let rec = try store.save(address: old, name: "mac", version: nil, credential: .token("t"), bonjourName: "xum-mac")
        let id = store.noteNearby(name: "xum-mac", url: URL(string: "http://10.0.0.5:51877/")!)
        #expect(id == rec.id)
        let first = try #require(store.server(rec.id)?.addresses.first)
        #expect(first.url.port == 51877)
        #expect(first.source == .bonjour)
        // Anyone on the LAN can advertise the same name: the consent was for the old port only.
        #expect(!first.allowsPlainHTTP)
        #expect(store.movedNearby[rec.id] == .init(oldPort: 51234, newPort: 51877))
    }

    @Test func aBonjourMoveToANewPlainHTTPPortGetsNoCredentialUntilAllowed() async throws {
        let moved = "http://10.0.0.5:51877/"
        let seen = LockedLog()
        let answer = xumServer(moved, token: "t")
        let net = HTTPTransport { req in
            if req.url?.absoluteString.hasPrefix(moved) == true { seen.append(req.value(forHTTPHeaderField: "Authorization")) }
            guard let (code, body) = answer(req) else { throw URLError(.cannotConnectToHost) }
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
        let store = makeStore(transport: net)
        let old = ServerAddress(url: URL(string: "http://10.0.0.5:51234/")!, allowsPlainHTTP: true)
        let rec = try store.save(address: old, name: "mac", version: nil, credential: .token("t"), bonjourName: "xum-mac")
        store.noteNearby(name: "xum-mac", url: URL(string: moved)!)
        await store.refresh(rec.id)
        guard case .offline(_, let plain?)? = store.status[rec.id] else { Issue.record("not offline"); return }
        #expect(plain.absoluteString == moved)
        #expect(seen.values.allSatisfy { $0 == nil })
        store.allowPlainHTTP(plain, for: rec.id)
        await store.refresh(rec.id)
        guard case .connected? = store.status[rec.id] else { Issue.record("not connected"); return }
        #expect(seen.values.contains("Bearer t"))
    }
}

nonisolated final class LockedLog: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [String?] = []
    var values: [String?] { lock.withLock { stored } }
    func append(_ v: String?) { lock.withLock { stored.append(v) } }
}

nonisolated final class LockedFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var stored = false
    var value: Bool {
        get { lock.withLock { stored } }
        set { lock.withLock { stored = newValue } }
    }
}

@MainActor
final class StoreBox {
    var store: ServerStore?
    var id = ""
}

@MainActor
struct ServerProbeTests {
    private func probe(_ store: ServerStore, _ id: String) async -> ServerStatus? {
        await store.refresh(id)
        return store.status[id]
    }

    @Test func acceptedTokenIsConnected() async throws {
        let store = makeStore(transport: fakeNet(xumServer("https://a.example.com/", token: "t")))
        let rec = try store.save(address: ServerAddress(url: URL(string: "https://a.example.com/")!), name: "a", version: nil, credential: .token("t"))
        guard case .connected(_, "v0.32.3", false)? = await probe(store, rec.id) else { Issue.record("not connected"); return }
        #expect(store.server(rec.id)?.lastVersion == "v0.32.3")
    }

    @Test(arguments: [
        (true as Bool?, true as Bool?),
        (false, false),
        (nil, nil),
    ])
    func rejectedTokenNeedsSignInAndReadsTheOptions(github: Bool?, offered: Bool?) async throws {
        let store = makeStore(transport: fakeNet(xumServer("https://a.example.com/", token: "new", github: github)))
        let rec = try store.save(address: ServerAddress(url: URL(string: "https://a.example.com/")!), name: "a", version: nil, credential: .token("old"))
        #expect(await probe(store, rec.id) == .signInNeeded(.rejected))
        #expect(store.offersGitHub[rec.id] == offered)
    }

    @Test func noStoredCredentialIsNoCredential() async throws {
        let store = makeStore(json: v1File, transport: fakeNet(xumServer("https://ci.example.com/", token: "t")))
        #expect(await probe(store, "s2") == .signInNeeded(.noCredential))
    }

    @Test func anOldSessionIsExpired() async throws {
        var clock = Date(timeIntervalSince1970: 1_000_000)
        let store = makeStore(transport: fakeNet(xumServer("https://a.example.com/", token: "t")), now: { clock })
        let rec = try store.save(address: ServerAddress(url: URL(string: "https://a.example.com/")!), name: "a", version: nil,
                                 credential: .githubSession("s"))
        clock = clock.addingTimeInterval(31 * 86400)
        #expect(await probe(store, rec.id) == .signInNeeded(.expired))
    }

    @Test func authOffBecomesNoSignIn() async throws {
        let store = makeStore(json: v1File, transport: fakeNet(xumServer("https://ci.example.com/", token: nil)))
        guard case .connected? = await probe(store, "s2") else { Issue.record("not connected"); return }
        #expect(store.server("s2")?.credentialKind == CredentialKind.none)
    }

    @Test func a5xxWithVersionIsDegradedNotOffline() async throws {
        let store = makeStore(transport: fakeNet(xumServer("https://a.example.com/", token: "t", projects: 503)))
        let rec = try store.save(address: ServerAddress(url: URL(string: "https://a.example.com/")!), name: "a", version: nil, credential: .token("t"))
        guard case .connected(_, _, true)? = await probe(store, rec.id) else { Issue.record("not degraded"); return }
    }

    @Test func nothingAnsweringIsOfflineAndKeepsTheFirstSince() async throws {
        var clock = Date(timeIntervalSince1970: 1_000_000)
        let store = makeStore(now: { clock })
        let rec = try store.save(address: ServerAddress(url: URL(string: "https://a.example.com/")!), name: "a", version: nil, credential: .token("t"))
        #expect(await probe(store, rec.id) == .offline(since: clock, plainHTTPOnly: nil))
        let first = clock
        clock = clock.addingTimeInterval(60)
        #expect(await probe(store, rec.id) == .offline(since: first, plainHTTPOnly: nil))
    }

    @Test func notXumOnVersionTriesTheNextAddress() async throws {
        let net = fakeNet { req in
            if req.url!.host() == "a.example.com" { return (200, "<html>") }
            return xumServer("https://b.example.com/", token: "t")(req)
        }
        let store = makeStore(transport: net)
        let rec = try store.save(address: ServerAddress(url: URL(string: "https://a.example.com/")!), name: "a", version: nil, credential: .token("t"))
        store.addAddress(ServerAddress(url: URL(string: "https://b.example.com/")!), to: rec.id)
        guard case .connected? = await probe(store, rec.id) else { Issue.record("not connected"); return }
        #expect(store.activeURL[rec.id]?.host() == "b.example.com")
        #expect(store.url(for: store.server(rec.id)!).host() == "b.example.com")
    }

    /// A credential never goes over plain HTTP the user did not allow (docs/01 §10).
    @Test func onlyAnUnallowedPlainHTTPAddressStaysOffline() async throws {
        let net = fakeNet(xumServer("http://192.168.1.20:3000/", token: "t"))
        let store = makeStore(transport: net)
        let rec = try store.save(address: ServerAddress(url: URL(string: "https://a.example.com/")!), name: "a", version: nil, credential: .token("t"))
        store.addReported([URL(string: "http://192.168.1.20:3000/")!], to: rec.id)
        guard case .offline(_, let plain?)? = await probe(store, rec.id) else { Issue.record("not offline"); return }
        #expect(plain.host() == "192.168.1.20")
        store.allowPlainHTTP(plain, for: rec.id)
        guard case .connected? = await probe(store, rec.id) else { Issue.record("not connected"); return }
    }

    @Test func aCancelledProbeLeavesTheStatusAsItWas() async throws {
        let hang = LockedFlag()
        let answer = xumServer("https://a.example.com/", token: "t")
        let net = HTTPTransport { req in
            // Waits until cancelled, as URLSession does for a request in flight.
            if hang.value { try await Task.sleep(for: .seconds(30)) }
            guard let (code, body) = answer(req) else { throw URLError(.cannotConnectToHost) }
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
        let store = makeStore(transport: net)
        let rec = try store.save(address: ServerAddress(url: URL(string: "https://a.example.com/")!), name: "a", version: nil, credential: .token("t"))
        hang.value = true
        let first = Task { await store.refresh(rec.id) }
        while store.status[rec.id] != .checking { await Task.yield() }
        first.cancel()
        await first.value
        #expect(store.status[rec.id] == nil)
        hang.value = false
        guard case .connected? = await probe(store, rec.id) else { Issue.record("not connected"); return }
        hang.value = true
        let second = Task { await store.refresh(rec.id) }
        try await Task.sleep(for: .milliseconds(50))
        second.cancel()
        await second.value
        guard case .connected? = store.status[rec.id] else { Issue.record("\(String(describing: store.status[rec.id]))"); return }
    }

    @Test(arguments: [nil, "t"] as [String?])
    func anUnallowedPlainHTTPAddressIsNeverMadeActive(token: String?) async throws {
        let fake = "http://10.0.0.66:51877/"
        // The lookalike answers like a Xum server without auth; the saved address is down.
        let secrets = MemorySecrets()
        let store = makeStore(secrets: secrets, transport: fakeNet(xumServer(fake, token: nil)))
        let saved = ServerAddress(url: URL(string: "http://10.0.0.5:51234/")!, allowsPlainHTTP: true)
        let rec = try store.save(address: saved, name: "mac", version: nil, credential: token.map(ServerCredential.token), bonjourName: "xum-mac")
        // A token server whose Keychain item did not survive a restore.
        if token != nil { secrets.delete(rec.id) }
        store.noteNearby(name: "xum-mac", url: URL(string: fake)!)
        await store.refresh(rec.id)
        guard case .offline(_, let plain?)? = store.status[rec.id] else { Issue.record("\(String(describing: store.status[rec.id]))"); return }
        #expect(plain.absoluteString == fake)
        let server = try #require(store.server(rec.id))
        #expect(store.url(for: server) == saved.url)
        store.allowPlainHTTP(plain, for: rec.id)
        await store.refresh(rec.id)
        #expect(store.status[rec.id]?.isConnected == true)
        #expect(store.url(for: try #require(store.server(rec.id))).absoluteString == fake)
    }

    @Test func aCallThatLosesTheServerProbesIt() async throws {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        let defaults = UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!
        let store = ServerStore(fileURL: file, secrets: MemorySecrets(), defaults: defaults,
                                transport: fakeNet { _ in nil }, routeClients: true)
        let rec = try store.save(address: ServerAddress(url: URL(string: "https://a.example.com/")!), name: "a", version: nil, credential: .token("t"))
        _ = try? await store.client(for: rec).call("workspace/list")
        for _ in 0..<50 where store.status[rec.id]?.isOffline != true { try await Task.sleep(for: .milliseconds(20)) }
        #expect(store.status[rec.id]?.isOffline == true)
    }

    @Test func a401OnAnyCallMarksSignInUnlessTheCredentialChanged() async throws {
        let store = makeStore()
        let rec = try store.save(address: ServerAddress(url: URL(string: "https://a.example.com/")!), name: "a", version: nil, credential: .token("old"))
        let stale = store.client(for: rec)
        try store.setCredential(.githubSession("new"), for: rec.id)
        stale.onUnauthorized?()
        #expect(store.status[rec.id]?.signInReason == nil)
        store.client(for: rec).onUnauthorized?()
        #expect(store.status[rec.id] == .signInNeeded(.rejected))
    }
}

struct AddressInputTests {
    @Test(arguments: [
        ("devbox.tail4e2c.ts.net:3000", ["https://devbox.tail4e2c.ts.net:3000/", "http://devbox.tail4e2c.ts.net:3000/"], nil as String?),
        ("https://xum.example.com/", ["https://xum.example.com/"], nil),
        ("http://192.168.1.20:3000/mux", ["http://192.168.1.20:3000/mux/"], nil),
        ("http://10.0.0.2:3000/proxy/?token=a%2Bb%2Fc", ["http://10.0.0.2:3000/proxy/"], "a+b/c"),
        ("HTTP://Host.Example:3000/?token=abc#x", ["http://host.example:3000/"], "abc"),
        ("100.100.16.68:3000", ["https://100.100.16.68:3000/", "http://100.100.16.68:3000/"], nil),
    ])
    func parses(raw: String, candidates: [String], token: String?) throws {
        let input = try #require(ServerAddressInput.parse(raw))
        #expect(input.candidates.map(\.absoluteString) == candidates)
        #expect(input.token == token)
    }

    @Test(arguments: ["", "hello world", "ftp://host", "http://", ":3000", "xum://connect?url=x&token=t", "..", "12345"])
    func rejects(raw: String) {
        #expect(ServerAddressInput.parse(raw) == nil)
    }

    @Test(arguments: [
        ("https://192.168.1.20:3000", true),
        ("http://127.0.0.1:3000", true),
        ("http://localhost:3000", true),
        ("http://[::1]:3000", true),
        ("http://[fd7a:115c:a1e0::1]:3000", false),
        ("http://devbox.tail4e2c.ts.net:3000", false),
        ("http://devbox.local:3000", false),
        ("http://100.100.16.68:3000", false),
        ("http://192.168.1.20:3000", false),
        ("http://127.attacker.example:3000", false),
        ("http://4555--main--dev--alice.localhost:3000", true),
        ("http://localhost.attacker.example:3000", false),
        ("http://evillocalhost:3000", false),
    ])
    func protectedTransport(raw: String, protected: Bool) {
        #expect(ServerAddress.isProtected(URL(string: raw)!) == protected)
    }

    @Test func httpsIsTriedBeforeHTTPAndTheAnswerWins() async {
        let net = fakeNet(xumServer("http://devbox.lan:3000/", token: nil))
        let check = await ServerProbe.inspect(ServerAddressInput.parse("devbox.lan:3000")!, allowPlainHTTP: false, transport: net)
        guard case .found(let f) = check else { Issue.record("not found: \(check)"); return }
        #expect(f.url.absoluteString == "http://devbox.lan:3000/")
        #expect(f.offer == .notRequired)
    }

    @Test(arguments: [
        (true as Bool?, SignInOffer.gitHubOrToken),
        (false, .tokenOnly),
        (nil, .tokenOnly),
    ])
    func theSignInRowFollowsTheOptions(github: Bool?, offer: SignInOffer) async {
        let net = fakeNet(xumServer("https://a.example.com/", token: "t", github: github))
        guard case .found(let f) = await ServerProbe.inspect(ServerAddressInput.parse("https://a.example.com")!, allowPlainHTTP: false, transport: net) else {
            Issue.record("not found"); return
        }
        #expect(f.offer == offer)
    }

    @Test func aLinksTokenIsCheckedOnlyWhereItMayGo() async {
        let net = fakeNet(xumServer("http://192.168.1.20:3000/", token: "t"))
        let input = ServerAddressInput.parse("http://192.168.1.20:3000/?token=t")!
        guard case .found(let held) = await ServerProbe.inspect(input, allowPlainHTTP: false, transport: net),
              case .found(let sent) = await ServerProbe.inspect(input, allowPlainHTTP: true, transport: net) else {
            Issue.record("not found"); return
        }
        #expect(held.tokenAccepted == nil)
        #expect(sent.tokenAccepted == true)
    }

    @Test(arguments: [
        ("<html></html>", 200, AddressCheck.notXum),
        (#"{"status":"ok"}"#, 200, .notXum),
    ])
    func somethingElseAnswering(body: String, status: Int, expected: AddressCheck) async {
        let net = fakeNet { _ in (status, body) }
        #expect(await ServerProbe.inspect(ServerAddressInput.parse("https://a.example.com")!, allowPlainHTTP: false, transport: net) == expected)
    }

    @Test func nothingAnswering() async {
        let net = fakeNet { _ in nil }
        #expect(await ServerProbe.inspect(ServerAddressInput.parse("a.example.com")!, allowPlainHTTP: false, transport: net) == .noAnswer)
    }
}

struct ProbeScheduleTests {
    @Test func offlineBacksOffThenStaysAt30() {
        let delays = (0..<7).map {
            ProbeSchedule.next(currentOffline: true, offlineAttempts: $0, serverScreensOpen: false, sinceAllChecked: 0)?.delay
        }
        #expect(delays == [2, 4, 8, 15, 30, 30, 30])
    }

    @Test func serverScreensCheckEveryServerEvery30s() {
        #expect(ProbeSchedule.next(currentOffline: false, offlineAttempts: 0, serverScreensOpen: true, sinceAllChecked: 10)
                == .init(delay: 20, target: .all))
        #expect(ProbeSchedule.next(currentOffline: false, offlineAttempts: 0, serverScreensOpen: false, sinceAllChecked: 10) == nil)
    }

    @Test func anAllCheckDueFirstCoversTheOfflineServer() {
        #expect(ProbeSchedule.next(currentOffline: true, offlineAttempts: 4, serverScreensOpen: true, sinceAllChecked: 25)
                == .init(delay: 5, target: .all))
        #expect(ProbeSchedule.next(currentOffline: true, offlineAttempts: 0, serverScreensOpen: true, sinceAllChecked: 25)
                == .init(delay: 2, target: .current))
    }
}

struct LoginErrorTextTests {
    @Test(arguments: [
        ("GitHub user 'x' is not authorized for this server", 400, ServerLoginError.notOwner),
        ("Timed out waiting for GitHub authorization", 400, .expired),
        ("GitHub authorization was denied", 400, .denied),
        ("Device flow cancelled", 400, .interrupted),
        ("Device flow not found", 400, .interrupted),
        ("Too many concurrent GitHub login attempts. Please wait.", 429, .tooManyAttempts),
        ("GitHub owner login is not configured", 400, .notConfigured),
        ("Something new", 400, .server("Something new")),
    ])
    func mapsTheServersWording(message: String, status: Int, expected: ServerLoginError) {
        #expect(ServerLoginError.from(status: status, message: message) == expected)
    }
}

struct KeychainTests {
    @Test func savingAgainReplacesTheSecret() {
        let id = "test-\(UUID().uuidString)"
        let keychain = KeychainSecretStore()
        defer { keychain.delete(id) }
        #expect(keychain.save("old", for: id))
        #expect(keychain.save("new", for: id))
        #expect(keychain.secret(for: id) == "new")
    }
}

@MainActor
struct AddressCheckerTests {
    @Test func continueWaitsForTheCheckOfTheTextOnScreen() async throws {
        let a = xumServer("https://a.example.com/", token: "ta")
        let b = xumServer("https://b.example.com/", token: "tb")
        let checker = AddressChecker(text: "https://a.example.com/?token=ta", transport: fakeNet { a($0) ?? b($0) })
        for _ in 0..<100 where !checker.canContinue { try await Task.sleep(for: .milliseconds(20)) }
        #expect(checker.found?.tokenAccepted == true)
        checker.text = "https://b.example.com/?token=tb"
        // a's result is still on screen, but Continue would save a with b's token.
        #expect(!checker.canContinue)
        for _ in 0..<100 where !checker.canContinue { try await Task.sleep(for: .milliseconds(20)) }
        #expect(checker.found?.url.host() == "b.example.com")
    }

    @Test func plainHTTPConsentWithoutATokenEnablesContinue() async throws {
        let checker = AddressChecker(text: "http://192.168.1.20:3000/", transport: fakeNet(xumServer("http://192.168.1.20:3000/", token: "t")))
        for _ in 0..<100 where checker.found == nil { try await Task.sleep(for: .milliseconds(20)) }
        #expect(!checker.canContinue)
        checker.allowPlainHTTP = true
        #expect(checker.canContinue)
    }

    @Test func plainHTTPConsentDoesNotCarryOverToAnotherAddress() async throws {
        let a = xumServer("http://192.168.1.20:3000/", token: "t")
        let b = xumServer("http://192.168.1.30:3000/", token: "t")
        let checker = AddressChecker(text: "http://192.168.1.20:3000/", transport: fakeNet { a($0) ?? b($0) })
        for _ in 0..<100 where checker.found == nil { try await Task.sleep(for: .milliseconds(20)) }
        checker.allowPlainHTTP = true
        checker.text = "http://192.168.1.30:3000/"
        #expect(!checker.allowPlainHTTP)
        for _ in 0..<100 where checker.found?.url.host() != "192.168.1.30" { try await Task.sleep(for: .milliseconds(20)) }
        #expect(!checker.canContinue)
    }
}
