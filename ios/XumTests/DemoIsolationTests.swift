import Foundation
import Testing
@testable import Xum

/// The demo stays inside the app: nothing it does reaches the network, the Keychain, Bonjour,
/// notifications, sign-in or a `xum://` link's target.
@MainActor
struct DemoIsolationTests {
    private let workspaceId = "4b1e9a70c2"

    private func entered(_ app: AppModel) async {
        app.enterDemo()
        await demoWait { app.servers.currentStatus?.isConnected == true && app.list?.loaded == true && app.modelsLoaded }
    }

    @Test func aCheckOutsideAClientNeverLooksTheDemoHostUp() async throws {
        await #expect(throws: URLError(.unsupportedURL)) {
            _ = try await APIClient.probeTransport.send(URLRequest(url: ServerAddress.demo.url.appending(path: "version")))
        }
        #expect(await ServerProbe.offersGitHub(at: ServerAddress.demo.url, transport: APIClient.probeTransport) == nil)
    }

    @Test func noSignInCanBeBuiltForTheDemo() async throws {
        let seen = SeenRequests()
        let app = AppModel(servers: demoStore(live: noNetwork(seen)))
        await entered(app)
        let id = try #require(app.servers.currentID)
        #expect(app.signInTarget(id) == nil)
        let target = SignInTarget(name: DemoServer.name, address: .demo, version: nil, serverID: id, bonjourName: nil,
                                  offersGitHub: true, reason: nil, credentialKind: nil)
        #expect(app.gitHubFlow(for: target) == nil)
        #expect(app.gitHubSignIn == nil)
        #expect(seen.all.isEmpty)
    }

    @Test func noBonjourBrowseRunsWhileTheDemoIsCurrent() async throws {
        let app = AppModel(servers: demoStore(live: noNetwork()))
        await entered(app)
        #expect(app.nearby.suspended)
        // A screen that lists nearby servers opens (Servers, Add Server).
        app.nearby.start()
        #expect(!app.nearby.isBrowsing)
        app.nearby.stop()
        app.exitDemo()
        #expect(!app.nearby.suspended && !app.nearby.isBrowsing)
    }

    @Test func theDemosListPostsNoNotificationAndARealServersDoes() async throws {
        let base = "https://real.example.com/"
        let answer = xumServer(base, token: nil)
        let app = AppModel(servers: demoStore(live: fakeNet { answer($0) }))
        let real = try app.servers.save(address: ServerAddress(url: URL(string: base)!), name: "real", version: nil, credential: nil)
        var posted: [String?] = []
        app.postAlert = { _, serverId in posted.append(serverId) }
        let alert = LocalAlert(workspaceId: workspaceId, kind: .finished, title: "Finished", body: "")

        await entered(app)
        try #require(app.list).onAlert(alert)
        #expect(posted.isEmpty)

        app.switchServer(real.id)
        try #require(app.list).onAlert(alert)
        #expect(posted == [real.id])
    }

    @Test func aLinkDoesNotActOnTheDemoOrSelectIt() async throws {
        let base = "https://real.example.com/"
        let answer = xumServer(base, token: nil)
        let app = AppModel(servers: demoStore(live: fakeNet { answer($0) }))
        let real = try app.servers.save(address: ServerAddress(url: URL(string: base)!), name: "real", version: nil, credential: nil)
        await entered(app)
        let demo = try #require(app.servers.currentID)

        for link in ["xum://open?workspace=\(workspaceId)", "xum://sheet/signin", "xum://sheet/detail", "xum://sheet/access",
                     "xum://sheet/share", "xum://sheet/new", "xum://tab/settings", "xum://server/real"] {
            app.handle(url: try #require(URL(string: link)))
        }
        #expect(app.path.isEmpty && app.selectedWorkspaceId == nil)
        #expect(app.sheet == nil && app.serversPath.isEmpty)
        #expect(app.tab == .workspaces)
        #expect(app.servers.currentID == demo)

        // From a real server, a link names servers but never the demo.
        app.switchServer(real.id)
        app.sheet = nil
        app.handle(url: try #require(URL(string: "xum://server/\(DemoServer.name)")))
        app.handle(url: try #require(URL(string: "xum://server/\(demo)")))
        #expect(app.servers.currentID == real.id)
    }
}
