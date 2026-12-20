import Foundation
import Testing
@testable import Xum

/// Server a's config, which the test changes as another client would.
nonisolated private final class ConfigBackend: @unchecked Sendable {
    private let lock = NSLock()
    private var flat = false
    func setFlat(_ value: Bool) { lock.withLock { flat = value } }

    func answer(_ req: URLRequest) -> (Int, String) {
        if req.url?.absoluteString == "http://a.test/api/config/updateUserPreferences" {
            let patch = req.httpBody.flatMap { JSONValue.parse($0) }?["patches"]?.array?.first
            if let v = patch?["ui"]?["sidebarFlatMode"]?.bool { setFlat(v) }
            return (200, "null")
        }
        guard req.url?.absoluteString == "http://a.test/api/config/getConfig" else { return (404, "{}") }
        return (200, lock.withLock { #"{"userPreferences":{"ui":{"sidebarFlatMode":\#(flat)}}}"# })
    }
}

@MainActor
struct AppModelListPreferencesTests {
    private static let one = #"[{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000}]"#

    private func model(_ backend: ConfigBackend) -> AppModel {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        try? Data(Self.one.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        let net = HTTPTransport { req in
            let (code, body) = backend.answer(req)
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
        let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                transport: net, routeClients: true)
        store.currentID = "a"
        return AppModel(servers: store)
    }

    private func wait(_ until: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !until(), Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
    }

    @Test func fallbackSelectionFollowsThePublishedListOrder() async throws {
        let m = model(ConfigBackend())
        let list = try #require(m.list)
        list.stop()
        list.preferences.flat = true
        for id in ["a", "b"] { list.upsert(try #require(Workspace(json: workspaceJSON(id)))) }
        #expect(m.shownWorkspaceId == "a")

        // Activity arrives before the list publishes the new row order.
        await list.applyActivity(["type": "activity", "workspaceId": "b", "activity": ["recency": 1, "streaming": false]])
        #expect(m.shownWorkspaceId == "a")
        list.syncRows()
        #expect(m.shownWorkspaceId == "b")
    }

    @Test func aConfigChangeMadeElsewhereReachesTheListAndSettings() async throws {
        let backend = ConfigBackend()
        let m = model(backend)
        await m.serverSettings.load(serverID: "a")
        #expect(m.list?.preferences.flat == false)

        backend.setFlat(true)
        let client = try #require(m.servers.currentClient)
        await m.reloadConfig(client, serverID: "a")
        await wait { m.list?.preferences.flat == true }
        #expect(m.list?.preferences.flat == true)
        #expect(m.serverSettings.preference(["ui", "sidebarFlatMode"])?.bool == true)
    }

    @Test func aSettingsEditReachesTheListAtOnce() async throws {
        let m = model(ConfigBackend())
        await m.serverSettings.load(serverID: "a")
        await m.serverSettings.setPreference(["ui", "sidebarFlatMode"], true)
        await wait { m.list?.preferences.flat == true }
        #expect(m.list?.preferences.flat == true)
    }
}
