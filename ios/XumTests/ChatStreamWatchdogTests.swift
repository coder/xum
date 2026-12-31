import Foundation
import Testing
@testable import Xum

/// `workspace/onChat` streams the test writes to: each subscribe opens the next one, and none
/// ends unless the client lets go of it.
@MainActor
private final class ChatStreams {
    private var streams: [AsyncThrowingStream<Data, Error>.Continuation] = []
    private(set) var closed = 0
    var opened: Int { streams.count }

    var transport: HTTPTransport {
        HTTPTransport(stream: { req in await self.open(req) }, send: { req in
            (Data("{}".utf8), HTTPURLResponse(url: req.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!)
        })
    }

    private func open(_ req: URLRequest) -> (AsyncThrowingStream<Data, Error>, URLResponse) {
        let (body, c) = AsyncThrowingStream<Data, Error>.makeStream()
        c.onTermination = { _ in Task { @MainActor in self.closed += 1 } }
        streams.append(c)
        let response = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!
        return (body, response)
    }

    /// Writes events to the newest stream as SSE messages.
    func send(_ events: JSONValue...) {
        for ev in events {
            let json = String(decoding: (try? JSONEncoder().encode(ev)) ?? Data(), as: UTF8.self)
            streams.last?.yield(Data("event: message\ndata: \(json)\n\n".utf8))
        }
    }
}

@MainActor
struct ChatStreamWatchdogTests {
    private func store(_ streams: ChatStreams, _ clock: ManualClock, _ server: FakeServer = FakeServer()) -> ChatStore {
        let client = APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, credential: .token("t"), transport: streams.transport)
        let s = ChatStore(workspaceId: "ws", client: client, call: { try await server.call($0, $1) }, clock: clock.clock)
        s.draft.retryDelay = { _ in .milliseconds(1) }
        return s
    }

    /// Waits for the stream's hops off the main actor; the clock never moves on its own.
    private func until(_ done: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !done(), Date() < end { try? await Task.sleep(nanoseconds: 5_000_000) }
        await settle()
    }

    /// Lets events already written reach the store.
    private func settle() async {
        try? await Task.sleep(nanoseconds: 20_000_000)
        for _ in 0..<20 { await Task.yield() }
    }

    private func row(_ id: String, _ role: String, _ text: String, seq: Int, sendIds: [String] = []) -> JSONValue {
        ["type": "message", "id": .string(id), "role": .string(role), "parts": [["type": "text", "text": .string(text)]],
         "metadata": ["historySequence": .number(Double(seq)), "sendIds": .array(sendIds.map { .string($0) })]]
    }

    private let heartbeat: JSONValue = ["type": "heartbeat"]

    /// Opens the chat and replays one row with a heartbeat, as a current server does.
    private func openChat(_ s: ChatStore, _ streams: ChatStreams, heartbeats: Bool = true) async {
        s.start()
        await until { streams.opened == 1 }
        streams.send(row("u0", "user", "earlier", seq: 0))
        if heartbeats { streams.send(heartbeat) }
        streams.send(["type": "caught-up"])
        await until { s.caughtUp }
    }

    /// Moves the clock in heartbeat-sized steps, letting the watchdog run at each.
    private func pass(_ seconds: Int, _ clock: ManualClock, every step: Int = 5, beat: (() -> Void)? = nil) async {
        for _ in 0..<(seconds / step) {
            clock.advance(TimeInterval(step))
            await settle()
            beat?()
            await settle()
        }
    }

    /// No answer at all, not even that the request was taken: the reader is waiting, so the
    /// retry comes sooner, and each attempt gets longer in case the link is only slow.
    @Test func aRequestWithoutAnAnswerIsMadeAgainSooner() async {
        var asked = 0
        let transport = HTTPTransport(stream: { _ in
            await MainActor.run { asked += 1 }
            try await Task.sleep(for: .seconds(60))
            throw URLError(.timedOut)
        }, send: { _ in throw URLError(.notConnectedToInternet) })
        let clock = ManualClock()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, credential: .token("t"), transport: transport),
                          call: { _, _ in .null }, clock: clock.clock)
        s.start()
        await until { asked == 1 }
        await pass(4, clock, every: 1)
        #expect(s.reconnectAttempt == 0)
        await pass(1, clock, every: 1)
        await until { s.reconnectAttempt == 1 }
        #expect(s.reconnectAttempt == 1)
        await pass(1, clock, every: 1)
        await until { asked == 2 }
        await pass(9, clock, every: 1)
        #expect(s.reconnectAttempt == 1)
        await pass(1, clock, every: 1)
        await until { s.reconnectAttempt == 2 }
        #expect(s.reconnectAttempt == 2)
        s.stop()
    }

    /// Opened while the network was down: the request hangs, also once the network is back.
    @Test func aFirstAttemptThatNeverAnswersIsMadeAgain() async {
        let streams = ChatStreams()
        let clock = ManualClock()
        let s = store(streams, clock)
        s.start()
        await until { streams.opened == 1 }
        let connections = APIClient.connectionGeneration
        await pass(10, clock)
        #expect(streams.opened == 1)
        await pass(5, clock)
        await until { streams.closed == 1 }
        // Over HTTP/2 a retry on the same connections would reach the dead one again.
        #expect(APIClient.connectionGeneration > connections)
        clock.advance(1)
        await until { streams.opened == 2 }
        #expect(streams.opened == 2)
        streams.send(row("u0", "user", "earlier", seq: 0), ["type": "caught-up"])
        await until { s.caughtUp }
        #expect(s.messages.map(\.text) == ["earlier"])
        s.stop()
    }

    @Test func aStalledStreamReconnectsAndReplaysWhatItMissedKeepingTheSendingRow() async throws {
        let streams = ChatStreams()
        let clock = ManualClock()
        let server = FakeServer()
        let s = store(streams, clock, server)
        await openChat(s, streams)

        // The connection goes silent; a send made meanwhile still reaches the server.
        s.draft.setText("hello")
        let sending = Task { try await s.send("hello", attachments: [], options: ["model": "m", "agentId": "exec"]) }
        try await sending.value
        let id = try #require(server.bodies("drafts/beginSend").first?["pendingSend"]?["sendId"]?.string)
        #expect(s.sendingMessages.count == 1)

        await pass(10, clock)
        #expect(streams.opened == 1)
        await pass(5, clock)
        await until { streams.closed == 1 }
        #expect(streams.closed == 1)
        #expect(s.reconnectAttempt == 1)
        clock.advance(1)
        await until { streams.opened == 2 }
        #expect(streams.opened == 2)

        streams.send(row("u0", "user", "earlier", seq: 0))
        await until { !s.caughtUp }
        #expect(s.messages.map(\.text) == ["earlier"])
        #expect(s.sendingMessages.map(\.text) == ["hello"])
        streams.send(row("u1", "user", "hello", seq: 1, sendIds: [id]), row("a1", "assistant", "Mock response: hello", seq: 2),
                     ["type": "caught-up"])
        await until { s.caughtUp }
        #expect(s.messages.map(\.text) == ["earlier", "hello", "Mock response: hello"])
        #expect(s.sendingMessages.isEmpty)
        #expect(s.reconnectAttempt == 0)
        s.stop()
        server.finishSend()
    }

    @Test func heartbeatsKeepAQuietStreamOpen() async {
        let streams = ChatStreams()
        let clock = ManualClock()
        let s = store(streams, clock)
        await openChat(s, streams)
        await pass(60, clock) { streams.send(heartbeat) }
        #expect(streams.opened == 1)
        #expect(streams.closed == 0)
        #expect(s.reconnectAttempt == 0)
        s.stop()
    }

    /// An older server sends no heartbeats, so its silence says nothing about the connection.
    @Test func aStreamWithoutHeartbeatsIsNeverCutOff() async {
        let streams = ChatStreams()
        let clock = ManualClock()
        let s = store(streams, clock)
        await openChat(s, streams, heartbeats: false)
        await pass(60, clock)
        #expect(streams.opened == 1)
        #expect(streams.closed == 0)
        s.stop()
    }

    /// Back in the foreground, a stream that went silent while the app was away reconnects at
    /// once instead of at the watchdog's next check; one that is still within its time stays.
    @Test func theForegroundCheckReconnectsOnlyAStaleStream() async {
        let streams = ChatStreams()
        let clock = ManualClock()
        let s = store(streams, clock)
        await openChat(s, streams)

        clock.jump(10)
        s.checkStream()
        await settle()
        #expect(streams.closed == 0)

        clock.jump(20)
        s.checkStream()
        await until { streams.closed == 1 }
        #expect(streams.closed == 1)
        clock.advance(1)
        await until { streams.opened == 2 }
        #expect(streams.opened == 2)
        s.stop()
    }
}
