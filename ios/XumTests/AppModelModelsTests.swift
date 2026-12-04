import Foundation
import Testing
@testable import Xum

@MainActor
struct AppModelModelsTests {
    private static let two = #"[{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000},{"id":"b","name":"B","baseURL":"http://b.test/","tokenLast4":"oken","addedAt":786000001}]"#

    /// A answers with its own default; B has no usable model and no default.
    private func model() -> AppModel {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        try? Data(Self.two.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        secrets.items["b"] = "token"
        let net = fakeNet { req in
            let url = req.url?.absoluteString ?? ""
            if url == "http://a.test/api/providers/getConfig" { return (200, #"{"anthropic":{"isConfigured":true}}"#) }
            if url == "http://b.test/api/providers/getConfig" { return (200, "{}") }
            if url == "http://a.test/api/config/getConfig" {
                return (200, #"{"defaultModel":"openai:gpt-6-luna","hiddenModels":["anthropic:claude-haiku-5-5"]}"#)
            }
            if url == "http://b.test/api/config/getConfig" { return (200, "{}") }
            return (404, "{}")
        }
        let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                transport: net, routeClients: true)
        store.currentID = "a"
        return AppModel(servers: store)
    }

    @Test func serverWithoutModelsDoesNotKeepThePreviousServersDefault() async {
        let m = model()
        #expect(await m.loadModels())
        #expect(m.defaultModel == "openai:gpt-6-luna")
        m.switchServer("b")
        #expect(await m.loadModels())
        #expect(m.modelsLoaded)
        #expect(m.defaultModel != "openai:gpt-6-luna")
    }

    @Test func composerLeavesHiddenModelsBehindShowAll() async {
        let m = model()
        #expect(await m.loadModels())
        #expect(m.modelChoices.contains("anthropic:claude-haiku-5-5"))
        #expect(!m.composerModels.contains("anthropic:claude-haiku-5-5"))
        #expect(m.composerHiddenModels == ["anthropic:claude-haiku-5-5"])
        m.switchServer("b")
        #expect(await m.loadModels())
        #expect(m.composerHiddenModels.isEmpty)
    }
}
