import Foundation
import Testing
@testable import Xum

@MainActor
struct AppModelModelsTests {
    private static let two = #"[{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000},{"id":"b","name":"B","baseURL":"http://b.test/","tokenLast4":"oken","addedAt":786000001}]"#

    /// A answers with its own default; B has no usable model and no default.
    /// Server A's `providers.getConfig` reply, which a Settings write can change.
    nonisolated final class Reply: @unchecked Sendable {
        private let lock = NSLock()
        private var value: String
        init(_ value: String = #"{"anthropic":{"isConfigured":true}}"#) { self.value = value }
        var body: String {
            get { lock.withLock { value } }
            set { lock.withLock { value = newValue } }
        }
    }

    private static let aConfig = #"{"defaultModel":"openai:gpt-6-luna","hiddenModels":["anthropic:claude-haiku-5-5"],"userPreferences":{"ai":{"globalDefaults":{"agentId":" Plan "}}}}"#

    private func model(_ aProviders: Reply = Reply(), aConfig: Reply = Reply(AppModelModelsTests.aConfig), aCatalog: String? = nil) -> AppModel {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        try? Data(Self.two.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        secrets.items["b"] = "token"
        let net = fakeNet { req in
            let url = req.url?.absoluteString ?? ""
            if url == "http://a.test/api/providers/getConfig" { return (200, aProviders.body) }
            if url == "http://b.test/api/providers/getConfig" { return (200, "{}") }
            if url == "http://a.test/api/providers/searchModelCatalog", let aCatalog { return (200, aCatalog) }
            if url == "http://a.test/api/config/getConfig" {
                return (200, aConfig.body)
            }
            if url == "http://b.test/api/config/getConfig" { return (200, "{}") }
            if url == "http://a.test/api/config/updateUserPreferences" { return (200, "null") }
            return (404, "{}")
        }
        let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                transport: net, routeClients: true)
        store.currentID = "a"
        return AppModel(servers: store)
    }

    @Test func reconnectUsesTheSameServersNewDefault() async {
        let config = Reply(Self.aConfig)
        let m = model(aConfig: config)
        #expect(await m.loadModels())
        config.body = #"{"defaultModel":"anthropic:custom"}"#
        m.connectCurrent()
        #expect(await m.loadModels())
        #expect(m.defaultModel == "anthropic:custom")
    }

    @Test func failedCustomModelSaveKeepsTheCommandForRetry() async throws {
        let m = model()
        #expect(await m.loadModels())
        let session = try #require(ChatViewModel(workspaceId: "w", model: m))
        defer { session.store.close() }
        let typed = "/model anthropic:custom"
        session.store.draft.setText(typed)
        #expect(await !session.prepareModelSelection("anthropic:custom", typed: typed, model: m))
        #expect(session.store.draft.text == typed)
        #expect(session.store.lastError != nil)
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

    /// B has no catalog route: `/opus` there must not send the model A gave that alias.
    @Test func switchingServersDropsThePreviousServersAliases() async {
        await ModelInfo.$shared.withValue(ModelInfo()) {
            let m = model(aCatalog: #"{"models":[{"id":"anthropic:claude-opus-9","provider":"anthropic","providerModelId":"claude-opus-9","contextWindowTokens":2000000,"builtIn":true,"aliases":["opus"]}]}"#)
            #expect(await m.loadModels())
            #expect(ModelIdentity.normalizeModelInput("opus") == "anthropic:claude-opus-9")
            m.switchServer("b")
            #expect(await m.loadModels())
            #expect(ModelIdentity.normalizeModelInput("opus") == ModelIdentity.compiledAliases["opus"])
            #expect(ModelName.knownContextWindow("anthropic:claude-opus-9") == 2_000_000)
        }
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

    /// The composer and agent pickers read the shared catalog: a custom model added (or a
    /// provider turned off) in Settings reaches them once the page re-reads the providers.
    @Test func aSettingsProvidersReloadUpdatesTheSharedCatalog() async {
        let reply = Reply()
        let m = model(reply)
        #expect(await m.loadModels())
        reply.body = #"{"anthropic":{"isConfigured":true,"models":[{"id":"team-opus"}]}}"#
        await ProvidersModel().load(m.serverSettings)
        #expect(m.modelChoices.contains("anthropic:team-opus"))
        reply.body = #"{"anthropic":{"isConfigured":true,"isEnabled":false}}"#
        await ProvidersModel().load(m.serverSettings)
        #expect(!m.modelChoices.contains("anthropic:team-opus"))
        #expect(m.modelChoices == ["openai:gpt-6-luna"])
    }

    /// useDraftWorkspaceSettings: new chats start on the Settings default agent (trimmed and
    /// lowercased), Exec when unset; a removed built-in falls back to Exec (agentIds.ts).
    @Test func newChatsStartOnTheSettingsDefaultAgent() async {
        let m = model()
        #expect(m.defaultAgent == "exec")
        #expect(await m.loadModels())
        #expect(m.defaultAgent == "plan")
        m.switchServer("b")
        #expect(await m.loadModels())
        #expect(m.defaultAgent == "exec")
        #expect(AgentChoices.resolveDefaultAgent("auto") == "exec")
        #expect(AgentChoices.resolveDefaultAgent("  ") == "exec")
        #expect(AgentChoices.resolveDefaultAgent("Review") == "review")
    }

    @Test func switchingServersDropsUnsentPicksForTheSameWorkspaceID() {
        let m = model()
        m.composerChoices.picks["w"] = .init(agent: "plan", model: "m", thinking: .medium)
        m.switchServer("b")
        #expect(m.composerChoices.picks["w"] == nil)
    }

    /// A change in Settings reaches the next new chat without reconnecting.
    @Test func aSettingsChangeOfTheDefaultAgentAppliesAtOnce() async {
        let config = Reply(Self.aConfig)
        let m = model(aConfig: config)
        #expect(await m.loadModels())
        await m.serverSettings.load(serverID: m.servers.currentID)
        config.body = #"{"userPreferences":{"ai":{"globalDefaults":{"agentId":"review"}}}}"#
        await m.serverSettings.setPreference(["ai", "globalDefaults", "agentId"], "review")
        #expect(m.defaultAgent == "review")
    }
}
