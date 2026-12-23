import Foundation
import Testing
@testable import Xum

/// A server for the workspace list: unary calls answer from `replies`, every `onMetadata`
/// subscription opens with `snapshot` like the real one, and no stream ends unless the client
/// lets go of it.
@MainActor
private final class ListServer {
    var replies: [String: JSONValue] = [:]
    var snapshot: [JSONValue] = []
    var failing: Set<String> = []
    private var streams: [String: [AsyncThrowingStream<Data, Error>.Continuation]] = [:]
    private var ended: [String: Int] = [:]

    func opened(_ procedure: String) -> Int { streams[procedure]?.count ?? 0 }
    func closed(_ procedure: String) -> Int { ended[procedure] ?? 0 }

    var transport: HTTPTransport {
        HTTPTransport(stream: { req in await self.open(req) }, send: { req in await self.answer(req) })
    }

    private func procedure(_ req: URLRequest) -> String { String(req.url!.path.dropFirst("/api/".count)) }

    private func answer(_ req: URLRequest) -> (Data, URLResponse) {
        let body = replies[procedure(req)] ?? .null
        return ((try? JSONEncoder().encode(body)) ?? Data(), HTTPURLResponse(url: req.url!, statusCode: failing.contains(procedure(req)) ? 503 : 200, httpVersion: nil, headerFields: nil)!)
    }

    private func open(_ req: URLRequest) -> (AsyncThrowingStream<Data, Error>, URLResponse) {
        let p = procedure(req)
        let (body, c) = AsyncThrowingStream<Data, Error>.makeStream()
        c.onTermination = { _ in Task { @MainActor in self.ended[p, default: 0] += 1 } }
        streams[p, default: []].append(c)
        if p == "workspace/onMetadata" { send(p, ["type": "snapshot", "workspaces": .array(snapshot)]) }
        return (body, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!)
    }

    /// Writes an event to the newest stream of `procedure` as an SSE message.
    func send(_ procedure: String, _ ev: JSONValue) {
        let json = String(decoding: (try? JSONEncoder().encode(ev)) ?? Data(), as: UTF8.self)
        streams[procedure]?.last?.yield(Data("event: message\ndata: \(json)\n\n".utf8))
    }
}

@MainActor
@Suite(.timeLimit(.minutes(1)))
struct WorkspaceListWatchdogTests {
    private let activity = "workspace/activity/subscribe"
    private let metadata = "workspace/onMetadata"
    private let heartbeat: JSONValue = ["type": "heartbeat"]

    /// A list with workspace `a` running a turn, both streams open.
    private func openList(_ server: ListServer, _ clock: ManualClock) async -> WorkspaceListStore {
        server.snapshot = [workspaceJSON("a")]
        server.replies = ["workspace/list": .array(server.snapshot), "workspace/activity/list": ["a": ["recency": 1, "streaming": true]]]
        let s = WorkspaceListStore(client: APIClient(baseURL: URL(string: "http://127.0.0.1:1/")!, credential: nil, transport: server.transport),
                                   defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!, clock: clock.clock)
        // Replays reach caught-up and then stay open, so scans finish and watchers wait.
        s.openChat = { _ in AsyncThrowingStream { $0.yield(["type": "caught-up"]) } }
        s.start()
        await until { server.opened(activity) == 1 && server.opened(metadata) == 1 && s.loaded && s.isActive("a") }
        return s
    }

    /// While the streams were silent, `a`'s turn ended and `b` was created.
    private func changeWhileSilent(_ server: ListServer) {
        server.replies["workspace/activity/list"] = ["a": ["recency": 2, "streaming": false]]
        server.snapshot = [workspaceJSON("a"), workspaceJSON("b")]
    }

    /// Waits for the streams' hops off the main actor; the clock never moves on its own.
    private func until(_ done: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !done(), Date() < end { try? await Task.sleep(nanoseconds: 5_000_000) }
        await settle()
    }

    private func settle() async {
        try? await Task.sleep(nanoseconds: 20_000_000)
        for _ in 0..<20 { await Task.yield() }
    }

    /// Moves the clock in heartbeat-sized steps, letting the watchdog run at each.
    private func pass(_ seconds: Int, _ clock: ManualClock, beat: (() -> Void)? = nil) async {
        for _ in 0..<(seconds / 5) {
            clock.advance(5)
            await settle()
            beat?()
            await settle()
        }
    }

    @Test func aSilentActivityStreamRestartsBothStreamsAndCatchesTheListUp() async {
        let server = ListServer()
        let clock = ManualClock()
        let s = await openList(server, clock)
        server.send(activity, heartbeat)
        await settle()
        changeWhileSilent(server)

        await pass(25, clock)
        await until { server.opened(activity) == 2 && server.opened(metadata) == 2 && !s.isActive("a") && s.workspace("b") != nil }

        #expect(server.opened(activity) == 2)
        // onMetadata sends no heartbeat: it is restarted with the activity stream, and its snapshot brings `b`.
        #expect(server.opened(metadata) == 2)
        #expect(!s.isActive("a"))
        #expect(s.workspace("b") != nil)
        s.stop()
    }

    @Test func heartbeatsKeepTheListStreamsOpen() async {
        let server = ListServer()
        let clock = ManualClock()
        let s = await openList(server, clock)
        await pass(60, clock) { server.send(activity, heartbeat) }
        #expect(server.opened(activity) == 1)
        #expect(server.opened(metadata) == 1)
        s.stop()
    }

    @Test func heartbeatsCountWhileTheListIsBusyWithAnEvent() async {
        let server = ListServer()
        let clock = ManualClock()
        let s = await openList(server, clock)
        // The replay of the finished turn's chat never ends, so its scan holds the activity loop.
        s.openChat = { _ in AsyncThrowingStream { _ in } }
        server.send(activity, heartbeat)
        server.send(activity, ["type": "activity", "workspaceId": "a", "activity": ["recency": 2, "streaming": false]])
        await until { !s.isActive("a") }
        await pass(30, clock) { server.send(activity, heartbeat) }
        #expect(server.opened(activity) == 1)
        #expect(server.opened(metadata) == 1)
        s.stop()
    }

    @Test func heartbeatsCountWhileAReconnectCatchesUp() async {
        let server = ListServer()
        let clock = ManualClock()
        let s = await openList(server, clock)
        server.send(activity, heartbeat)
        await settle()
        changeWhileSilent(server)
        // The reconnect's catch-up scans the turn that ended meanwhile, and that replay never ends.
        s.openChat = { _ in AsyncThrowingStream { _ in } }
        await pass(25, clock)
        await until { server.opened(activity) == 2 }
        await pass(30, clock) { server.send(activity, heartbeat) }
        #expect(server.opened(activity) == 2)
        #expect(server.opened(metadata) == 2)
        s.stop()
    }

    @Test func aServerWithoutActivityHeartbeatsKeepsItsStreams() async {
        let server = ListServer()
        let clock = ManualClock()
        let s = await openList(server, clock)
        await pass(60, clock)
        #expect(server.opened(activity) == 1)
        #expect(server.opened(metadata) == 1)
        s.stop()
    }

    @Test func theForegroundCheckRestartsOnlyAStaleStream() async {
        let server = ListServer()
        let clock = ManualClock()
        let s = await openList(server, clock)
        server.send(activity, heartbeat)
        await settle()
        changeWhileSilent(server)

        // Suspended: no watchdog ran while the time passed.
        clock.jump(10)
        s.checkStreams()
        await settle()
        #expect(server.closed(activity) == 0)

        clock.jump(10)
        s.checkStreams()
        await until { server.closed(activity) == 1 && server.closed(metadata) == 1 }
        #expect(server.closed(activity) == 1)
        #expect(server.closed(metadata) == 1)

        // The reconnect wait.
        await pass(5, clock)
        await until { server.opened(activity) == 2 && server.opened(metadata) == 2 && s.workspace("b") != nil }
        #expect(server.opened(activity) == 2)
        #expect(server.opened(metadata) == 2)
        #expect(!s.isActive("a"))
        #expect(s.workspace("b") != nil)
        s.stop()
    }

    private func turnEnds(_ id: String) -> JSONValue {
        ["type": "activity", "workspaceId": .string(id), "activity": ["recency": 2, "streaming": false]]
    }

    private func question() -> AsyncThrowingStream<JSONValue, Error> {
        AsyncThrowingStream {
            $0.yield(["type": "message-batch", "messages": [
                ["id": "m", "role": "assistant", "parts": [["type": "dynamic-tool", "toolName": "ask_user_question",
                    "toolCallId": "q", "state": "output-available", "input": ["questions": [["question": "Which?"]]],
                    "output": ["ui_only": ["ask_user_question": ["answerDelivery": "message"]]]]]],
            ]])
            $0.yield(["type": "caught-up"])
        }
    }

    @Test func aFailedReadOfAFinishedTurnIsRepeatedUntilItsQuestionShows() async {
        let server = ListServer()
        let clock = ManualClock()
        let s = await openList(server, clock)
        var reads = 0
        s.openChat = { _ in
            reads += 1
            return reads < 3 ? AsyncThrowingStream { $0.finish(throwing: URLError(.networkConnectionLost)) } : question()
        }
        server.send(activity, heartbeat)
        server.send(activity, turnEnds("a"))
        await until { reads == 1 }
        await pass(30, clock) { server.send(activity, heartbeat) }
        #expect(s.attention["a"] == .question("Which?"))
        // A chat that was read is not read again.
        let done = reads
        await pass(60, clock) { server.send(activity, heartbeat) }
        #expect(reads == done)
        s.stop()
    }

    @Test func aStalledReadDoesNotHoldUpTheListOrLoseTheQuestion() async {
        let server = ListServer()
        let clock = ManualClock()
        let s = await openList(server, clock)
        var reads = 0
        s.openChat = { _ in
            reads += 1
            return reads == 1 ? AsyncThrowingStream { _ in } : question()
        }
        server.send(activity, heartbeat)
        server.send(activity, turnEnds("a"))
        await until { reads == 1 }
        server.send(activity, ["type": "activity", "workspaceId": "b", "activity": ["recency": 3, "streaming": true]])
        await pass(40, clock) { server.send(activity, heartbeat) }
        #expect(s.isActive("b"))
        #expect(s.attention["a"] == .question("Which?"))
        s.stop()
    }

    /// The server reports its own failed read as a `null` reply.
    @Test(arguments: [true, false]) func aReconnectWhoseActivityListFailsAsksAgain(nullReply: Bool) async {
        let server = ListServer()
        let clock = ManualClock()
        let s = await openList(server, clock)
        server.send(activity, heartbeat)
        await settle()
        changeWhileSilent(server)
        s.openChat = { _ in question() }
        let list = server.replies["workspace/activity/list"]
        if nullReply { server.replies["workspace/activity/list"] = .null } else { server.failing = ["workspace/activity/list"] }
        await pass(25, clock)
        await until { server.opened(activity) == 2 }
        // Live updates go on while the list keeps failing.
        server.send(activity, ["type": "activity", "workspaceId": "b", "activity": ["recency": 3, "streaming": true]])
        await until { s.isActive("b") }
        #expect(s.isActive("b"))
        #expect(s.attention["a"] == nil)
        server.failing = []
        server.replies["workspace/activity/list"] = list
        await pass(30, clock) { server.send(activity, heartbeat) }
        await until { s.attention["a"] != nil }
        #expect(s.attention["a"] == .question("Which?"))
        s.stop()
    }

    @Test func aRunningChatPastTheWatcherLimitIsWatchedOnceOneFinishes() async {
        let server = ListServer()
        let clock = ManualClock()
        let s = await openList(server, clock)
        for i in 1...8 {
            Workspace(json: workspaceJSON("w\(i)")).map(s.upsert)
            await s.applyActivity(["type": "activity", "workspaceId": .string("w\(i)"), "activity": ["recency": 1, "streaming": true]])
        }
        // `a` and seven of these hold the eight watchers.
        var opened: [String] = []
        s.openChat = { opened.append($0); return AsyncThrowingStream { $0.yield(["type": "caught-up"]) } }
        await s.applyActivity(turnEnds("a"))
        await until { opened.contains("w8") }
        #expect(opened.contains("w8"))
        s.stop()
    }
}
