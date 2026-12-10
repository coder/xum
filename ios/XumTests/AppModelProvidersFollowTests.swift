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
    private var streams: [String: [AsyncThrowingStream<Data, Error>.Continuation]] = [:]

    func setProviders(_ value: String) { lock.withLock { providers = value } }

    var transport: HTTPTransport {
        HTTPTransport(stream: { req in await self.open(req) }, send: { req in await self.answer(req) })
    }

    private func procedure(_ req: URLRequest) -> String { String(req.url!.path.dropFirst("/api/".count)) }

    private func answer(_ req: URLRequest) -> (Data, URLResponse) {
        let body: String
        switch procedure(req) {
        case "providers/getConfig": body = lock.withLock { providers }
        case "config/getConfig": body = "{}"
        case "workspace/list": body = "[]"
        default: body = "{}"
        }
        return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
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

    private func wait(_ until: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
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
}
