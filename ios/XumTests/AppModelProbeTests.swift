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
        _ = model.gitHubFlow(for: target)
        model.removeServer(x)
        #expect(!model.signInPath.contains { $0.isGitHub })
        #expect(model.gitHubSignIn == nil)
    }

    @Test func aSecondGitHubCodeScreenReplacesTheFirst() throws {
        let (model, x, y) = try twoServers()
        let tx = try #require(model.signInTarget(x))
        let ty = try #require(model.signInTarget(y))
        model.push(.github(tx), in: .signIn)
        _ = model.gitHubFlow(for: tx)
        model.push(.github(ty), in: .servers)
        // Only the sheet's code screen is left to ask for a flow, so nothing takes it back.
        #expect(!model.signInPath.contains { $0.isGitHub })
        _ = model.gitHubFlow(for: ty)
        model.serversPath = []
        #expect(model.gitHubSignIn == nil)
    }

    private func tokenSignIn(leaveFirst: Bool) async throws -> AppModel {
        let base = "https://n.example.com/"
        let answer = xumServer(base, token: "t")
        let net = HTTPTransport { req in
            // The reply is already on its way when the user leaves: the wait ignores cancellation.
            await withCheckedContinuation { c in DispatchQueue.global().asyncAfter(deadline: .now() + 0.2) { c.resume() } }
            guard let (code, body) = answer(req) else { throw URLError(.cannotConnectToHost) }
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
        let model = AppModel(servers: store(fakeNet { _ in nil }))
        let target = SignInTarget(name: "n", address: ServerAddress(url: URL(string: base)!), version: "v1", serverID: nil,
                                  bonjourName: nil, offersGitHub: false, reason: nil, rejectedToken: nil, credentialKind: nil)
        let check = TokenCheck()
        let task = check.start(.token("t"), at: target.url, transport: net) { answer in
            if answer == .ok { _ = model.completeSignIn(target, credential: .token("t")) }
        }
        if leaveFirst { check.cancel() }
        await task.value
        return model
    }

    @Test func leavingTheTokenFormDuringItsCheckSavesNothing() async throws {
        #expect(try await tokenSignIn(leaveFirst: true).servers.servers.isEmpty)
        #expect(try await tokenSignIn(leaveFirst: false).servers.servers.map(\.name) == ["n"])
    }

    /// A token server whose Keychain item is gone (a restored backup), with an https address and
    /// a reported plain-HTTP one the user never allowed.
    private func serverWithoutItsSecret(answering: String) async throws -> (AppModel, String) {
        let secrets = MemorySecrets()
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        let defaults = UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!
        let servers = ServerStore(fileURL: file, secrets: secrets, defaults: defaults,
                                  transport: fakeNet(xumServer(answering, token: "t", github: true)), routeClients: true)
        let rec = try servers.save(address: ServerAddress(url: URL(string: "https://a.example.com/")!), name: "a", version: nil, credential: .token("t"))
        servers.addReported([URL(string: "http://192.168.1.20:3000/")!], to: rec.id)
        secrets.delete(rec.id)
        // Only the plain-HTTP address answers, so the probe makes it the address in use.
        await servers.refresh(rec.id)
        return (AppModel(servers: servers), rec.id)
    }

    @Test func gitHubSignInPrefersAnAddressThatMayCarryTheSession() async throws {
        let (model, id) = try await serverWithoutItsSecret(answering: "http://192.168.1.20:3000/")
        let target = try #require(model.signInTarget(id))
        #expect(target.address.mayCarryCredentials)
        #expect(model.gitHubFlow(for: target)?.serverURL.scheme == "https")
    }

    @Test func gitHubSignInIsNotStartedOverUnallowedPlainHTTP() async throws {
        let (model, id) = try await serverWithoutItsSecret(answering: "http://192.168.1.20:3000/")
        model.servers.removeAddress(URL(string: "https://a.example.com/")!, from: id)
        let target = try #require(model.signInTarget(id))
        #expect(!target.address.mayCarryCredentials)
        #expect(model.gitHubFlow(for: target) == nil)
        #expect(model.gitHubSignIn == nil)
        model.servers.allowPlainHTTP(target.url, for: id)
        let allowed = try #require(model.signInTarget(id))
        #expect(allowed.address.mayCarryCredentials)
        #expect(model.gitHubFlow(for: allowed) != nil)
    }
}
