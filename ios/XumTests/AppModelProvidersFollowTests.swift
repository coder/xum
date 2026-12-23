import Foundation
import Testing
@testable import Xum

/// Server a's providers: `providers/getConfig` answers the current catalog and the
/// `providers/onConfigChanged` stream stays open; `push` writes an event as another
/// client's provider write would.
@MainActor
private final class ProvidersBackend: @unchecked Sendable {
    private let lock = NSLock()
    private var providers = #"{"openai":{"wireFormat":"responses"}}"#
    /// `providers/searchModelCatalog`; nil answers as a server without the route.
    private var catalog: String?
    private var streams: [String: [AsyncThrowingStream<Data, Error>.Continuation]] = [:]

    func setProviders(_ value: String) { lock.withLock { providers = value } }

    /// `extra` adds the fields of a server that describes its built-ins, aliases and levels included.
    func setBuiltIns(_ models: [(id: String, window: Int, extra: String)], defaultModel: String? = nil) {
        let rows = models.map { m in
            #"{"id":"\#(m.id)","provider":"\#(ModelName.provider(m.id))","providerModelId":"\#(ModelName.modelPart(m.id))","contextWindowTokens":\#(m.window),"builtIn":true\#(m.extra)}"#
        }
        let d = defaultModel.map { #","defaultModel":"\#($0)""# } ?? ""
        lock.withLock { catalog = #"{"models":[\#(rows.joined(separator: ","))],"total":\#(rows.count),"nextOffset":null\#(d)}"# }
    }

    var transport: HTTPTransport {
        HTTPTransport(stream: { req in await self.open(req) }, send: { req in await self.answer(req) })
    }

    private func procedure(_ req: URLRequest) -> String { String(req.url!.path.dropFirst("/api/".count)) }

    private func answer(_ req: URLRequest) -> (Data, URLResponse) {
        let body: String
        var status = 200
        switch procedure(req) {
        case "providers/searchModelCatalog":
            let reply = lock.withLock { catalog }
            body = reply ?? "{}"
            status = reply == nil ? 404 : 200
        case "providers/getConfig": body = lock.withLock { providers }
        case "config/getConfig": body = "{}"
        case "workspace/list": body = "[]"
        default: body = "{}"
        }
        return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }

    private func open(_ req: URLRequest) -> (AsyncThrowingStream<Data, Error>, URLResponse) {
        let p = procedure(req)
        let (body, c) = AsyncThrowingStream<Data, Error>.makeStream()
        c.onTermination = { _ in Task { @MainActor in self.closed(p) } }
        lock.withLock { streams[p, default: []].append(c) }
        return (body, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!)
    }

    private func closed(_ p: String) {
        lock.withLock { streams[p]?.removeLast() }
    }

    /// Ends the open streams, as a server restart does.
    func dropStreams() {
        for c in lock.withLock({ streams.values.flatMap { $0 } }) { c.finish() }
    }

    /// Writes an event to the newest stream of `procedure` as an SSE message.
    func push(_ procedure: String = "providers/onConfigChanged") {
        lock.withLock { streams[procedure]?.last?.yield(Data("event: message\ndata: null\n\n".utf8)) }
    }
}

@MainActor
struct AppModelProvidersFollowTests {
    private static let one = #"[{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000}]"#

    private func model(_ backend: ProvidersBackend) -> AppModel {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        try? Data(Self.one.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                transport: backend.transport, routeClients: true)
        store.currentID = "a"
        return AppModel(servers: store)
    }

    private func wait(_ seconds: TimeInterval = 5, _ until: () -> Bool) async {
        let end = Date().addingTimeInterval(seconds)
        while !until(), Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
    }

    /// The web keeps its providers catalog fresh with a live `providers.onConfigChanged`
    /// subscription (ProvidersConfigStore.runConfigChangedSubscription): a wireFormat change
    /// made elsewhere reaches a chat that is already open, without a relaunch (#8502).
    @Test func aProvidersChangeMadeElsewhereReachesTheComposerAtOnce() async throws {
        let backend = ProvidersBackend()
        let m = model(backend)
        m.connectCurrent()
        await wait { m.modelsLoaded }
        #expect(m.modelsLoaded)
        #expect(m.providersConfig?["openai"]?["wireFormat"]?.string == "responses")

        backend.setProviders(#"{"openai":{"wireFormat":"chatCompletions"}}"#)
        backend.push()
        await wait { m.providersConfig?["openai"]?["wireFormat"]?.string == "chatCompletions" }
        #expect(m.providersConfig?["openai"]?["wireFormat"]?.string == "chatCompletions")
    }

    /// #3832, #3843: a server update can add built-in models that this app build was not compiled with.
    @Test func aServerUpdateShowsItsNewBuiltInModelsAfterReconnecting() async throws {
        try await ModelInfo.$shared.withValue(ModelInfo()) { try await updateShowsNewBuiltIns() }
    }

    private func updateShowsNewBuiltIns() async throws {
        let backend = ProvidersBackend()
        backend.setProviders(#"{"anthropic":{"isConfigured":true}}"#)
        backend.setBuiltIns([("anthropic:claude-opus-5-6", 1_000_000, ""), ("anthropic:claude-haiku-5-5", 1_000_000, "")])
        let m = model(backend)
        m.connectCurrent()
        await wait { m.modelChoices == ["anthropic:claude-opus-5-6", "anthropic:claude-haiku-5-5"] }
        #expect(m.modelChoices == ["anthropic:claude-opus-5-6", "anthropic:claude-haiku-5-5"])

        let nova = "anthropic:claude-nova-9"
        #expect(ModelName.knownContextWindow(nova) == nil)
        backend.setBuiltIns([(nova, 2_000_000, #","aliases":["nova"],"thinkingLevels":["low","high","xhigh","max"]"#),
                             ("anthropic:claude-opus-5-6", 1_000_000, #","aliases":["opus"]"#),
                             ("anthropic:claude-haiku-5-5", 1_000_000, "")])
        backend.dropStreams()
        await wait(10) { m.modelChoices.contains(nova) }
        #expect(m.modelChoices == [nova, "anthropic:claude-opus-5-6", "anthropic:claude-haiku-5-5"])
        #expect(CompactionSettings.contextLimit(nova, providers: m.providersConfig, use1M: false) == 2_000_000)
        #expect(ModelIdentity.normalizeModelInput("nova") == nova)
        #expect(ThinkingPolicy.allowedLevels(for: nova) == [.low, .high, .xhigh, .max])
        #expect(ThinkingPolicy.clamp(.off, for: nova) == .low)
        #expect(ThinkingPolicy.optionLabel(.xhigh, model: nova) != ThinkingPolicy.optionLabel(.max, model: nova))
    }

    @Test func aServerWithoutAConfiguredDefaultUsesItsBuiltInOne() async {
        await ModelInfo.$shared.withValue(ModelInfo()) { await builtInDefault() }
    }

    private func builtInDefault() async {
        let backend = ProvidersBackend()
        backend.setProviders(#"{"anthropic":{"isConfigured":true}}"#)
        backend.setBuiltIns([("anthropic:claude-nova-9", 2_000_000, ""), ("anthropic:claude-opus-5-6", 1_000_000, "")],
                            defaultModel: "anthropic:claude-nova-9")
        let m = model(backend)
        #expect(await m.loadModels())
        #expect(m.defaultModel == "anthropic:claude-nova-9")
    }

    @Test func aServerWithoutTheCatalogKeepsTheBuiltInsOfTheApp() async {
        let backend = ProvidersBackend()
        backend.setProviders(#"{"anthropic":{"isConfigured":true}}"#)
        let m = model(backend)
        #expect(await m.loadModels())
        #expect(m.modelChoices == ModelName.builtIn.filter { $0.hasPrefix("anthropic:") })
    }
}
