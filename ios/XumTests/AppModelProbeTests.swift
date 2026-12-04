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

    private func twoServers() throws -> (AppModel, x: String, y: String) {
        let servers = store(fakeNet { _ in nil })
        let y = try servers.save(address: ServerAddress(url: URL(string: "https://y.example.com/")!), name: "y", version: nil, credential: nil)
        let x = try servers.save(address: ServerAddress(url: URL(string: "https://x.example.com/")!), name: "x", version: nil, credential: nil)
        return (AppModel(servers: servers), x.id, y.id)
    }

    @Test func forgettingTheServerClosesItsGitHubCodeScreen() throws {
        let (model, x, _) = try twoServers()
        let target = try #require(model.signInTarget(x))
        model.push(.github(target), in: .signIn)
        _ = model.gitHubFlow(for: target.url)
        model.removeServer(x)
        #expect(!model.signInPath.contains { $0.isGitHub })
        #expect(model.gitHubSignIn == nil)
    }

    @Test func aSecondGitHubCodeScreenReplacesTheFirst() throws {
        let (model, x, y) = try twoServers()
        let tx = try #require(model.signInTarget(x))
        let ty = try #require(model.signInTarget(y))
        model.push(.github(tx), in: .signIn)
        _ = model.gitHubFlow(for: tx.url)
        model.push(.github(ty), in: .servers)
        // Only the sheet's code screen is left to ask for a flow, so nothing takes it back.
        #expect(!model.signInPath.contains { $0.isGitHub })
        _ = model.gitHubFlow(for: ty.url)
        model.serversPath = []
        #expect(model.gitHubSignIn == nil)
    }
}
