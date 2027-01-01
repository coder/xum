import Foundation
import Testing
@testable import Xum

/// Servers a and b. Server a's archive preflight waits until the test releases it; every
/// request is recorded by URL.
private final class TwoServers: @unchecked Sendable {
    private let lock = NSLock()
    private var held: CheckedContinuation<(Int, String), Never>?
    private var urls: [String] = []

    func sent(_ url: String) -> Int { lock.withLock { urls.filter { $0 == url }.count } }
    var preflightHeld: Bool { lock.withLock { held != nil } }

    func releasePreflight(_ body: String) {
        lock.withLock { held }?.resume(returning: (200, body))
        lock.withLock { held = nil }
    }

    func answer(_ req: URLRequest) async -> (Int, String) {
        let url = req.url?.absoluteString ?? ""
        lock.withLock { urls.append(url) }
        switch url {
        case "http://a.test/api/workspace/preflightArchive":
            return await withCheckedContinuation { c in lock.withLock { held = c } }
        case "http://a.test/api/workspace/archive", "http://b.test/api/workspace/archive":
            return (200, #"{"success":true,"data":{"kind":"archived"}}"#)
        default:
            return (404, "{}")
        }
    }
}

@MainActor
@Suite(.timeLimit(.minutes(1)))
struct AppModelRoutingTests {
    private static let two = #"[{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000},{"id":"b","name":"B","baseURL":"http://b.test/","tokenLast4":"oken","addedAt":786000001}]"#

    private func model(_ backend: TwoServers) -> AppModel {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        try? Data(Self.two.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        secrets.items["b"] = "token"
        let net = fakeNet { await backend.answer($0) }
        let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                transport: net, routeClients: true)
        store.currentID = "a"
        return AppModel(servers: store)
    }

    private func wait(_ until: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !until(), Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
    }

    @Test func aRemovedServersNotificationOpensNothing() {
        let m = model(TwoServers())
        m.removeServer("b")
        m.openNotification("w1", serverId: "b")
        #expect(m.servers.currentID == "a")
        #expect(m.path.isEmpty)
        #expect(m.selectedWorkspaceId == nil)
    }

    @Test func aSavedServersNotificationOpensItsWorkspaceThere() {
        let m = model(TwoServers())
        m.openNotification("w1", serverId: "b")
        #expect(m.servers.currentID == "b")
        #expect(m.path == ["w1"])
    }

    @Test func anArchiveStartedBeforeASwitchFinishesOnItsOwnServer() async throws {
        let backend = TwoServers()
        let m = model(backend)
        let w = try #require(Workspace(json: workspaceJSON("w1")))
        let archive = Task { await m.requestArchive(w) }
        await wait { backend.preflightHeld }
        m.switchServer("b")
        backend.releasePreflight(#"{"success":true,"data":{"kind":"ready"}}"#)
        await archive.value
        #expect(backend.sent("http://a.test/api/workspace/archive") == 1)
        #expect(backend.sent("http://b.test/api/workspace/archive") == 0)
    }

    @Test func runningSubagentsAreConfirmedBeforeTheArchive() async throws {
        let backend = TwoServers()
        let m = model(backend)
        let w = try #require(Workspace(json: workspaceJSON("w1")))
        let archive = Task { await m.requestArchive(w) }
        await wait { backend.preflightHeld }
        backend.releasePreflight(#"{"success":true,"data":{"kind":"ready","runningSubagents":[{"workspaceId":"s1","title":"Verifier"}]}}"#)
        await archive.value
        guard case .archive(let asked, _, _, _)? = m.workspaceDialog else { Issue.record("no archive dialog"); return }
        #expect(asked.id == "w1")
        #expect(backend.sent("http://a.test/api/workspace/archive") == 0)
    }

    @Test func aLatePreflightAsksNothingOnTheNewServer() async throws {
        let backend = TwoServers()
        let m = model(backend)
        let w = try #require(Workspace(json: workspaceJSON("w1")))
        let archive = Task { await m.requestArchive(w) }
        await wait { backend.preflightHeld }
        m.switchServer("b")
        backend.releasePreflight(#"{"success":true,"data":{"kind":"confirm-lossy-untracked-files","paths":["a.txt"]}}"#)
        await archive.value
        // Its Archive button would act on server b.
        #expect(m.workspaceDialog == nil)
    }

    @Test func switchingServersClosesTheWorkspaceDialog() throws {
        let m = model(TwoServers())
        m.workspaceDialog = .delete(try #require(Workspace(json: workspaceJSON("w1"))))
        m.switchServer("b")
        #expect(m.workspaceDialog == nil)
    }

    @Test func aServerSheetOpensOnItsRootAfterAnotherSheetReplacedIt() {
        let m = model(TwoServers())
        m.openServers(.detail(serverID: "a"))
        m.sheet = .newChat(projectPath: nil)
        m.sheet = nil
        m.sheet = .servers
        #expect(m.serversPath.isEmpty)
        m.sheet = .signIn(serverID: "a")
        m.signInSheetPath = [.access(serverID: "a")]
        m.sheet = .signIn(serverID: "b")
        #expect(m.signInSheetPath.isEmpty)
    }
}
