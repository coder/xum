import Foundation
import Testing
@testable import Xum

@MainActor
struct AppModelProbeTests {
    private func store(_ net: HTTPTransport) -> ServerStore {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        let defaults = UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!
        return ServerStore(fileURL: file, secrets: MemorySecrets(), defaults: defaults, transport: net, routeClients: true)
    }

    @Test func theFirstProbeAnswerDoesNotCloseTheOpenChat() async throws {
        let base = "http://127.0.0.1:9/"
        let servers = store(fakeNet(xumServer(base, token: nil)))
        let rec = try servers.save(address: ServerAddress(url: URL(string: base)!), name: "a", version: nil, credential: nil)
        let model = AppModel(servers: servers)
        model.path = ["w1"]
        await servers.refresh(rec.id)
        #expect(servers.status[rec.id]?.isConnected == true)
        #expect(model.path == ["w1"])
    }
}
