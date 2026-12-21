import Foundation
import Testing
@testable import Xum

/// A new chat's server: `workspace/create` answers at once, the first `sendMessage` waits for
/// `reply`, and the chat's event stream sends what `emit` gives it.
private final class CreationBackend: @unchecked Sendable {
    private let lock = NSLock()
    private var sent: JSONValue?
    private var replied = false
    private let replies = AsyncStream<String>.makeStream()
    private let chat = AsyncThrowingStream<Data, Error>.makeStream()
    /// How long `workspace/create` takes: the first send's tap comes before it.
    var createDelay: Duration = .zero

    private var requests: [(path: String, body: JSONValue?)] = []
    var sendId: String? { lock.withLock { sent?["options"]?["sendId"]?.string } }
    /// Every call, in the order it arrived.
    var calls: [(path: String, body: JSONValue?)] { lock.withLock { requests } }
    var answered: Bool { lock.withLock { replied } }

    func reply(_ body: String) { replies.continuation.yield(body) }

    func emit(_ ev: JSONValue) {
        let json = String(decoding: (try? JSONEncoder().encode(ev)) ?? Data(), as: UTF8.self)
        chat.continuation.yield(Data("data: \(json)\n\n".utf8))
    }

    nonisolated func stream(_ req: URLRequest) -> (AsyncThrowingStream<Data, Error>, URLResponse) {
        let response = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!
        if req.url?.path == "/api/workspace/onChat" { return (chat.stream, response) }
        return (AsyncThrowingStream { _ in }, response)
    }

    func answer(_ req: URLRequest) async -> (Int, String) {
        lock.withLock { requests.append((req.url?.path ?? "", req.httpBody.flatMap { JSONValue.parse($0) })) }
        switch req.url?.path {
        case "/api/workspace/create":
            try? await Task.sleep(for: createDelay)
            return (200, #"{"success":true,"metadata":{"id":"ws1","name":"ws1","projectPath":"/p/app","projectName":"app"}}"#)
        case "/api/workspace/sendMessage":
            lock.withLock { sent = req.httpBody.flatMap { JSONValue.parse($0) } }
            for await r in replies.stream {
                lock.withLock { replied = true }
                return (200, r)
            }
            return (200, #"{"success":true}"#)
        case "/api/drafts/get":
            return (200, #"{"revision":1,"text":"","attachments":[],"pendingSends":[]}"#)
        default:
            return (404, "{}")
        }
    }
}

/// The first message of a new chat, from the chat opening until the server's row for it.
@MainActor
struct FirstSendRowTests {
    private static let server = #"[{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000}]"#

    private func model(_ backend: CreationBackend) -> AppModel {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        try? Data(Self.server.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        let net = HTTPTransport(stream: { backend.stream($0) }, send: { req in
            let (code, body) = await backend.answer(req)
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        })
        let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                transport: net, routeClients: true)
        store.currentID = "a"
        return AppModel(servers: store)
    }

    private func wait(_ until: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !until(), Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
    }

    private func create(_ app: AppModel) async throws -> String {
        try await app.createWorkspace(projectPath: "/p/app", runtimeConfig: ["type": "local"], trunk: nil, send: .init(message: "Fix the flaky test",
                                      model: "m", agentId: "exec", thinking: .medium))
    }

    /// What the transcript lists, in order.
    private func transcript(_ s: ChatStore) -> [(text: String, sending: Bool)] {
        (s.messages + s.sendingMessages).map { ($0.text, $0.sendingId != nil) }
    }

    private func userRow(_ sendId: String) -> JSONValue {
        ["type": "message", "id": "u1", "role": "user", "parts": [["type": "text", "text": "Fix the flaky test"]],
         "metadata": ["historySequence": 1, "sendIds": [.string(sendId)]]]
    }

    /// The reply to sendMessage comes at turn end, and on a slow link before the row: the row
    /// stays through the replay's end and that reply, and the server's row takes its place.
    @Test func theFirstMessageShowsAsSendingUntilItsRowArrives() async throws {
        let backend = CreationBackend()
        let app = model(backend)
        let id = try await create(app)
        let chat = try #require(app.chatStore(id))
        #expect(transcript(chat).map(\.text) == ["Fix the flaky test"])
        #expect(transcript(chat).map(\.sending) == [true])
        await wait { backend.sendId != nil }
        let sendId = try #require(backend.sendId)
        backend.emit(["type": "caught-up"])
        await wait { chat.caughtUp }
        #expect(transcript(chat).map(\.sending) == [true])
        backend.reply(#"{"success":true}"#)
        await wait { backend.answered }
        try await Task.sleep(for: .milliseconds(100))
        #expect(transcript(chat).map(\.sending) == [true])
        backend.emit(userRow(sendId))
        await wait { !chat.messages.isEmpty }
        #expect(transcript(chat).map(\.text) == ["Fix the flaky test"])
        #expect(transcript(chat).map(\.sending) == [false])
    }

    /// A replay that already holds the row (the chat opened after the server took the message)
    /// swaps it in when it catches up, with no second copy.
    @Test func aReplayedRowReplacesTheSendingRowOnce() async throws {
        let backend = CreationBackend()
        let app = model(backend)
        let id = try await create(app)
        let chat = try #require(app.chatStore(id))
        await wait { backend.sendId != nil }
        backend.emit(userRow(try #require(backend.sendId)))
        backend.emit(["type": "caught-up"])
        await wait { chat.caughtUp }
        #expect(transcript(chat).map(\.text) == ["Fix the flaky test"])
        #expect(transcript(chat).map(\.sending) == [false])
    }

    /// The status line says "Starting…" from the Send tap, as for a composer send, and the
    /// server's turn keeps that start (TurnClockTests): the label never jumps or counts back.
    @Test func theStatusLineCountsFromTheTapThroughTheServersTurn() async throws {
        let backend = CreationBackend()
        backend.createDelay = .milliseconds(300)
        let app = model(backend)
        let tapped = Date()
        let id = try await create(app)
        let created = Date()
        let chat = try #require(app.chatStore(id))
        #expect(chat.isStreaming)
        let start = try #require(chat.turnStartedAt)
        #expect(start >= tapped && start < created.addingTimeInterval(-0.2))
        await wait { backend.sendId != nil }
        let sendId = try #require(backend.sendId)
        backend.emit(["type": "caught-up"])
        await wait { chat.caughtUp }
        #expect(chat.isStreaming && chat.turnStartedAt == start)
        backend.emit(userRow(sendId))
        await wait { !chat.messages.isEmpty }
        #expect(chat.isStreaming && chat.turnStartedAt == start)
        backend.emit(["type": "stream-lifecycle", "phase": "preparing", "hadAnyOutput": false])
        await wait { chat.preparing }
        #expect(chat.turnStartedAt == start)
        backend.emit(["type": "stream-start", "messageId": "a1", "model": "m", "historySequence": 2,
                      "startTime": .number(Date().timeIntervalSince1970 * 1000)])
        await wait { chat.streamingMessageId != nil }
        #expect(chat.isStreaming && chat.turnStartedAt == start)
        backend.emit(["type": "stream-end", "messageId": "a1", "metadata": [:]])
        backend.emit(["type": "stream-lifecycle", "phase": "idle", "hadAnyOutput": true])
        await wait { !chat.isStreaming }
        #expect(chat.turnStartedAt == nil)
    }

    /// Stop while the first message is on its way: it is looked up before the interrupt goes out
    /// (refused for good if it has not arrived), so it cannot start the turn after the Stop.
    @Test func stopFencesThePendingFirstMessageBeforeTheInterrupt() async throws {
        let backend = CreationBackend()
        let app = model(backend)
        let id = try await create(app)
        let chat = try #require(app.chatStore(id))
        await wait { backend.sendId != nil }
        let sendId = try #require(backend.sendId)
        try? await chat.interrupt()
        let calls = backend.calls
        let fence = calls.firstIndex { $0.path == "/api/workspace/getSendStatus" && $0.body?["sendIds"]?.array?.contains(.string(sendId)) == true }
        let stop = try #require(calls.firstIndex { $0.path == "/api/workspace/interruptStream" })
        #expect(fence.map { $0 < stop } == true)
        backend.reply(#"{"success":true}"#)
    }

    @Test func aRefusedFirstMessageLeavesTheTranscriptForTheComposer() async throws {
        let backend = CreationBackend()
        let app = model(backend)
        let id = try await create(app)
        let chat = try #require(app.chatStore(id))
        backend.emit(["type": "caught-up"])
        await wait { chat.caughtUp && backend.sendId != nil }
        #expect(transcript(chat).map(\.sending) == [true])
        #expect(chat.isStreaming)
        backend.reply(#"{"success":false,"error":"Model not available"}"#)
        await wait { chat.sendingMessages.isEmpty }
        #expect(transcript(chat).isEmpty)
        #expect(!chat.isStreaming && chat.turnStartedAt == nil)
        let unsent = try #require(app.takeUnsentFirstMessage(id))
        #expect(unsent.text == "Fix the flaky test" && unsent.reason == "Model not available")
    }
}
