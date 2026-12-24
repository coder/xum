import Foundation
import Synchronization
import Testing
@testable import Xum

@MainActor
struct BackgroundCheckTests {
    /// Answers the poll per host; a missing reply is an unreachable server.
    private final class Net: Sendable {
        let replies = Mutex<[String: (Int, JSONValue)]>([:])
        let sent = Mutex<[(host: String, path: String, body: JSONValue)]>([])

        var polls: [(host: String, path: String, body: JSONValue)] { sent.withLock { $0.filter { $0.path == "/api/workspace/notifications/poll" } } }

        func answer(_ host: String, _ code: Int = 200, _ body: JSONValue) { replies.withLock { $0[host] = (code, body) } }

        var transport: HTTPTransport {
            HTTPTransport { req in
                let host = req.url!.host()!
                self.sent.withLock { $0.append((host, req.url!.path, req.httpBody.flatMap(JSONValue.parse) ?? .null)) }
                guard let (code, body) = self.replies.withLock({ $0[host] }) else { throw URLError(.cannotConnectToHost) }
                return (try! JSONEncoder().encode(body), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!)
            }
        }
    }

    private struct Rig {
        let net = Net()
        let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
        let servers: ServerStore

        @MainActor init(_ hosts: [String]) throws {
            servers = ServerStore(fileURL: FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString).json"),
                                  secrets: MemorySecrets(), defaults: defaults, transport: net.transport, routeClients: true)
            for host in hosts {
                _ = try servers.save(address: ServerAddress(url: URL(string: "https://\(host)/")!), name: host, version: nil, credential: .token("t"))
            }
        }

        func id(_ host: String) -> String { servers.servers.first { $0.name == host }!.id }
    }

    private func item(_ id: String, _ kind: String = "needs_you") -> JSONValue {
        ["workspaceId": .string(id), "kind": .string(kind), "title": "Chat", "body": "Which one?", "at": 1]
    }

    @Test func aCheckAsksEachServerFromItsCursorAndAlertsWhatIsNew() async throws {
        let rig = try Rig(["a.test", "b.test"])
        var posted: [(LocalAlert, String)] = []
        let check = BackgroundCheck(servers: rig.servers, defaults: rig.defaults) { posted.append(($0, $1)) }
        rig.net.answer("a.test", 200, ["cursor": "e:1", "items": []])
        rig.net.answer("b.test", 200, ["cursor": "f:1", "items": []])
        await check.run()
        #expect(rig.net.polls.allSatisfy { $0.body["after"] == nil })

        rig.net.answer("a.test", 200, ["cursor": "e:2", "items": [item("w1"), item("w2", "a_later_kind")]])
        await check.run()
        #expect(rig.net.polls.last { $0.host == "a.test" }?.body["after"]?.string == "e:1")
        // A kind this version does not know is left out, not shown as something else.
        #expect(posted.map(\.0) == [LocalAlert(workspaceId: "w1", kind: .needsYou, title: "Chat", body: "Which one?")])
        #expect(posted.map(\.1) == [rig.id("a.test")])
    }

    @Test func aFailedCheckKeepsTheCursorForTheNextOne() async throws {
        let rig = try Rig(["a.test"])
        let check = BackgroundCheck(servers: rig.servers, defaults: rig.defaults) { _, _ in }
        rig.net.answer("a.test", 200, ["cursor": "e:1", "items": []])
        await check.run()
        // An older server, then one that is down.
        rig.net.answer("a.test", 404, ["error": "Not found"])
        await check.run()
        rig.net.replies.withLock { $0 = [:] }
        await check.run()
        rig.net.answer("a.test", 200, ["cursor": "e:9", "items": []])
        await check.run()
        #expect(rig.net.polls.last?.body["after"]?.string == "e:1")
    }

    @Test func theSettingsDecideWhetherAndWhatItAsks() async throws {
        let rig = try Rig(["a.test"])
        let check = BackgroundCheck(servers: rig.servers, defaults: rig.defaults) { _, _ in }
        rig.net.answer("a.test", 200, ["cursor": "e:1", "items": []])
        rig.defaults.set(false, forKey: AlertKind.finished.settingKey)
        await check.run()
        #expect(Set(rig.net.polls.last?.body["kinds"]?.array?.compactMap(\.string) ?? []) == ["needs_you", "failed"])

        rig.defaults.set(false, forKey: BackgroundCheck.enabledKey)
        await check.run()
        rig.defaults.set(true, forKey: BackgroundCheck.enabledKey)
        AlertKind.allCases.forEach { rig.defaults.set(false, forKey: $0.settingKey) }
        await check.run()
        #expect(rig.net.polls.count == 1)
    }

    @Test func leavingTheAppSetsWhereEachServersNextCheckStarts() async throws {
        let rig = try Rig(["current.test", "known.test", "new.test"])
        rig.servers.currentID = rig.id("current.test")
        for host in ["current.test", "known.test"] { rig.defaults.set("e:1", forKey: BackgroundCheck.cursorKey(rig.id(host))) }
        for host in ["current.test", "known.test", "new.test"] { rig.net.answer(host, 200, ["cursor": "e:5", "items": [item("w1")]]) }
        var posted = 0
        let check = BackgroundCheck(servers: rig.servers, defaults: rig.defaults) { _, _ in posted += 1 }
        await check.setStartingPoints()
        #expect(posted == 0)
        // Live alerts covered the current server; the known one's news still counts.
        let cursors = ["current.test", "known.test", "new.test"].map { rig.defaults.string(forKey: BackgroundCheck.cursorKey(rig.id($0))) }
        #expect(cursors == ["e:5", "e:1", "e:5"])
        #expect(Set(rig.net.polls.map(\.host)) == ["current.test", "new.test"])
    }

    @Test func switchingServersMovesTheOneLeftPastWhatItsLiveAlertsShowed() async throws {
        let rig = try Rig(["a.test", "b.test"])
        rig.servers.currentID = rig.id("a.test")
        let model = AppModel(servers: rig.servers)
        var left: [String] = []
        model.leftServer = { left.append($0) }
        model.connectCurrent()
        #expect(left.isEmpty)
        model.switchServer(rig.id("b.test"))
        #expect(left == [rig.id("a.test")])

        rig.defaults.set("e:1", forKey: BackgroundCheck.cursorKey(rig.id("a.test")))
        rig.net.answer("a.test", 200, ["cursor": "e:5", "items": [item("w1")]])
        var posted = 0
        await BackgroundCheck(servers: rig.servers, defaults: rig.defaults) { _, _ in posted += 1 }.leftServer(rig.id("a.test"))
        #expect(posted == 0)
        #expect(rig.defaults.string(forKey: BackgroundCheck.cursorKey(rig.id("a.test"))) == "e:5")
        model.list?.stop()
    }

    @Test func aServerOutOfReachIsAskedAtItsOtherAddress() async throws {
        let rig = try Rig(["home.test"])
        _ = rig.servers.addAddress(ServerAddress(url: URL(string: "https://away.test/")!), to: rig.id("home.test"))
        let check = BackgroundCheck(servers: rig.servers, defaults: rig.defaults) { _, _ in }
        rig.net.answer("away.test", 200, ["cursor": "e:1", "items": []])
        await check.run()
        #expect(rig.net.polls.map(\.host) == ["home.test", "away.test"])
        #expect(rig.defaults.string(forKey: BackgroundCheck.cursorKey(rig.id("home.test"))) == "e:1")
    }
}
