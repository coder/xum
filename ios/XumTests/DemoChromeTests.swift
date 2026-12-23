import Foundation
import Testing
@testable import Xum

/// What marks the demo on screen, and the ways out of it.
@MainActor
struct DemoChromeTests {
    private let workspaceId = "4b1e9a70c2"

    private func entered(_ app: AppModel) async {
        app.enterDemo()
        await demoWait { app.servers.currentStatus?.isConnected == true && app.list?.loaded == true && app.modelsLoaded }
    }

    @Test func theStatusLinesNameTheDemoInsteadOfAConnection() async throws {
        let app = AppModel(servers: demoStore(live: noNetwork()))
        #expect(!app.inDemo)
        await entered(app)
        let id = try #require(app.servers.currentID)
        #expect(app.inDemo)
        for line in [app.statusLine(for: id), app.menuLine(for: id)] {
            #expect(!line.contains("Connected") && !line.contains(" ms"))
        }
        #expect(app.countsLine(for: id).map { [app.statusLine(for: id), app.menuLine(for: id)] == [$0, $0] } == true)
        app.exitDemo()
        #expect(!app.inDemo)
    }

    @Test func forgettingTheDemoRecordEndsItsSessionAndKeepsTheOtherServer() async throws {
        let base = "https://real.example.com/"
        let answer = xumServer(base, token: nil)
        let app = AppModel(servers: demoStore(live: fakeNet { answer($0) }))
        let real = try app.servers.save(address: ServerAddress(url: URL(string: base)!), name: "real", version: nil, credential: nil)
        await entered(app)
        let demo = try #require(app.servers.currentID)
        #expect(demo != real.id)

        let model = app.defaultModel
        let chat = try #require(app.chatStore(workspaceId))
        await demoWait { chat.caughtUp && chat.draft.loaded }
        try await chat.send("Run the tests", options: ["model": .string(model), "agentId": "exec", "thinkingLevel": "medium"])
        await demoWait { !chat.isStreaming && chat.messages.count == 6 }
        #expect(chat.messages.count == 6)

        app.removeServer(demo)
        #expect(app.servers.servers.map(\.id) == [real.id])
        #expect(app.servers.currentID == real.id)

        await entered(app)
        let again = try #require(app.chatStore(workspaceId))
        await demoWait { again.caughtUp }
        #expect(again.messages.count == 4)
    }
}
