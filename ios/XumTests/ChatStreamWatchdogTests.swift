import Foundation
import Testing
@testable import Xum

/// Time that moves only when a test says so. `advance` wakes the sleepers it passes; `jump` does
/// not, like an app that iOS suspended while time went on.
@MainActor
private final class ManualClock {
    private(set) var now = Date(timeIntervalSince1970: 1_000_000)
    private var sleepers: [(id: UUID, until: Date, wake: CheckedContinuation<Void, Never>)] = []

    var clock: StreamClock { StreamClock(now: { self.now }, sleep: { await self.sleep($0) }) }

    func advance(_ seconds: TimeInterval) {
        now += seconds
        let due = sleepers.filter { $0.until <= now }
        sleepers.removeAll { $0.until <= now }
        due.forEach { $0.wake.resume() }
    }

    func jump(_ seconds: TimeInterval) { now += seconds }

    private func sleep(_ d: Duration) async {
        let id = UUID()
        let until = now.addingTimeInterval(TimeInterval(d.components.seconds) + TimeInterval(d.components.attoseconds) / 1e18)
        await withTaskCancellationHandler {
            await withCheckedContinuation { c in
                if Task.isCancelled { c.resume() } else { sleepers.append((id, until, c)) }
            }
        } onCancel: {
            Task { @MainActor in self.wake(id) }
        }
    }

    private func wake(_ id: UUID) {
        guard let i = sleepers.firstIndex(where: { $0.id == id }) else { return }
        sleepers.remove(at: i).wake.resume()
    }
}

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

    @Test func aStalledStreamReconnectsAndReplaysWhatItMissedKeepingTheSendingRow() async throws {
        let streams = ChatStreams()
        let clock = ManualClock()
        let server = FakeServer()
        let s = store(streams, clock, server)
        await openChat(s, streams)

        // The connection goes silent; a send made meanwhile still reaches the server.
        s.draft.setText("hello")
        let sending = Task { try await s.send("hello", attachments: [], model: "m", agentId: "exec", thinking: nil) }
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
