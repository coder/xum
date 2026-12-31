import Foundation
import Testing
@testable import Xum

/// Event streams the test writes to, with the request that opened each. None ends on its own.
@MainActor
final class RecordedStreams {
    private(set) var requests: [(procedure: String, body: JSONValue)] = []
    private var streams: [AsyncThrowingStream<Data, Error>.Continuation] = []
    private(set) var closed = 0
    /// Procedures this server does not have.
    var missing: Set<String> = []
    var opened: Int { streams.count }

    var client: APIClient {
        APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, credential: nil, transport: HTTPTransport(stream: { await self.open($0) }, send: { req in
            (Data("{}".utf8), HTTPURLResponse(url: req.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!)
        }))
    }

    func bodies(_ procedure: String) -> [JSONValue] { requests.filter { $0.procedure == procedure }.map(\.body) }

    private func open(_ req: URLRequest) -> (AsyncThrowingStream<Data, Error>, URLResponse) {
        let procedure = String(req.url!.path.dropFirst("/api/".count))
        requests.append((procedure, JSONValue.parse(req.httpBody ?? Data()) ?? .null))
        let (body, c) = AsyncThrowingStream<Data, Error>.makeStream()
        c.onTermination = { _ in Task { @MainActor in self.closed += 1 } }
        streams.append(c)
        let code = missing.contains(procedure) ? 404 : 200
        return (body, HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
    }

    func write(_ text: String) { streams.last?.yield(Data(text.utf8)) }

    func send(_ events: JSONValue...) {
        for ev in events { write("data: \(String(decoding: (try? JSONEncoder().encode(ev)) ?? Data(), as: UTF8.self))\n\n") }
    }

    func drop() { streams.last?.finish() }
    func fail() { streams.last?.finish(throwing: URLError(.networkConnectionLost)) }
}

/// What the app asks of a server over a slow link: nothing twice, and nothing it does not show.
@MainActor
@Suite(.timeLimit(.minutes(1)))
struct SlowLinkTests {
    private let cursor: JSONValue = ["messageId": "a1", "historySequence": 1, "oldestHistorySequence": 0, "priorHistoryFingerprint": "abcd"]

    private func row(_ id: String, _ role: String, seq: Int, _ parts: [JSONValue]) -> JSONValue {
        ["type": "message", "id": .string(id), "role": .string(role), "parts": .array(parts), "metadata": ["historySequence": .number(Double(seq))]]
    }

    private func text(_ s: String) -> JSONValue { ["type": "text", "text": .string(s)] }

    private func chat(_ streams: RecordedStreams, _ clock: ManualClock = ManualClock(), _ server: FakeServer = FakeServer()) -> ChatStore {
        ChatStore(workspaceId: "ws", client: streams.client, call: { try await server.call($0, $1) }, clock: clock.clock)
    }

    /// A chat with a question and its reply, caught up at `cursor`.
    private func openChat(_ s: ChatStore, _ streams: RecordedStreams) async {
        s.start()
        await eventually { streams.opened == 1 }
        streams.send(row("u0", "user", seq: 0, [text("first")]), row("a1", "assistant", seq: 1, [text("reply")]), ["type": "heartbeat"],
                     ["type": "caught-up", "replay": "full", "historyReplayStatus": "complete", "hasOlderHistory": true, "cursor": ["history": cursor]])
        await eventually { s.caughtUp }
    }

    private func reconnect(_ streams: RecordedStreams, _ clock: ManualClock) async {
        let opened = streams.opened
        streams.drop()
        for _ in 0..<200 where streams.opened == opened {
            clock.advance(1)
            try? await Task.sleep(for: .milliseconds(5))
        }
    }

    // MARK: - Chat

    @Test func aReconnectAsksOnlyForWhatIsNewAndKeepsTheRest() async {
        let streams = RecordedStreams(), clock = ManualClock()
        let s = chat(streams, clock)
        await openChat(s, streams)
        #expect(streams.requests[0].body["mode"]?["type"]?.string == "full")
        await reconnect(streams, clock)
        #expect(streams.requests[1].body["mode"] == ["type": "since", "cursor": ["history": cursor]])

        // The server sends the cursor's own row again, as it stands now.
        streams.send(row("a1", "assistant", seq: 1, [text("reply, finished")]), row("u2", "user", seq: 2, [text("next")]))
        try? await Task.sleep(for: .milliseconds(30))
        #expect(s.messages.map(\.text) == ["first", "reply"])
        streams.send(["type": "caught-up", "replay": "since", "historyReplayStatus": "complete", "cursor": ["history": cursor]])
        await eventually { s.caughtUp }
        #expect(s.messages.map(\.text) == ["first", "reply, finished", "next"])
        #expect(s.hasOlder)
        s.stop()
    }

    @Test func aReplayCutOffHalfwayResumesFromTheSamePlace() async {
        let streams = RecordedStreams(), clock = ManualClock()
        let s = chat(streams, clock)
        await openChat(s, streams)
        await reconnect(streams, clock)
        streams.send(row("a1", "assistant", seq: 1, [text("reply")]))
        await eventually { !s.caughtUp }
        await reconnect(streams, clock)
        #expect(streams.requests[2].body["mode"]?["cursor"]?["history"] == cursor)
        streams.send(row("a1", "assistant", seq: 1, [text("reply")]), ["type": "caught-up", "replay": "since", "historyReplayStatus": "complete"])
        await eventually { s.caughtUp }
        #expect(s.messages.map(\.text) == ["first", "reply"])
        s.stop()
    }

    @Test func aServerThatCannotResumeReplacesTheTranscript() async {
        let streams = RecordedStreams(), clock = ManualClock()
        let s = chat(streams, clock)
        await openChat(s, streams)
        await reconnect(streams, clock)
        streams.send(row("s9", "assistant", seq: 9, [text("summary")]),
                     ["type": "caught-up", "replay": "full", "downgradeReason": "cursor-row-missing", "historyReplayStatus": "complete"])
        await eventually { s.caughtUp && s.messages.count == 1 }
        #expect(s.messages.map(\.text) == ["summary"])
        s.stop()
    }

    @Test func aRowThatTakesLongToArriveIsNotADeadConnection() async {
        let streams = RecordedStreams(), clock = ManualClock()
        let s = chat(streams, clock)
        await openChat(s, streams)
        // One large row, 60 seconds long: no event completes meanwhile.
        streams.write(#"data: {"type":"message","id":"u2","role":"user","metadata":{"historySequence":2},"parts":[{"type":"text","text":""#)
        for _ in 0..<12 {
            streams.write(String(repeating: "x", count: 100))
            try? await Task.sleep(for: .milliseconds(20))
            clock.advance(5)
            try? await Task.sleep(for: .milliseconds(20))
        }
        #expect(streams.opened == 1)
        #expect(streams.closed == 0)
        streams.write("\"}]}\n\n")
        await eventually { s.messages.count == 3 }
        #expect(s.messages.last?.text.count == 1200)
        s.stop()
    }

    // MARK: - Trimmed parts

    private let shot: JSONValue = ["type": "file", "mediaType": "image/png", "filename": "shot.png", "url": "", "trimmed": true]
    private let bash: JSONValue = ["type": "dynamic-tool", "toolCallId": "b1", "toolName": "bash", "state": "output-available", "input": ["script": "ls"],
                                   "output": ["success": true, "output": "head"], "trimmed": true]

    @Test func aTrimmedPartIsFetchedOnceAndSurvivesTheNextReplay() async throws {
        let server = FakeServer()
        let s = chat(RecordedStreams(), ManualClock(), server)
        func replay() {
            s.beginReplay()
            s.receive(row("u0", "user", seq: 0, [text("look"), shot]))
            s.receive(row("a1", "assistant", seq: 1, [bash]))
            s.receive(["type": "caught-up"])
        }
        replay()
        let file = try #require(s.messages[0].files.first)
        #expect(file.isTrimmedImage && !file.isImage && file.filePart == nil)

        #expect(await s.loadWhole([file], of: "u0") == false)
        server.answers["workspace/history/getParts"] = [["type": "file", "mediaType": "image/png", "url": "data:image/png;base64,AAAA"]]
        #expect(await s.loadWhole([file], of: "u0"))
        #expect(server.bodies("workspace/history/getParts").last?["parts"] == [["index": 1]])
        #expect(s.messages[0].files.first?.filePart?.url == "data:image/png;base64,AAAA")
        replay()
        #expect(s.messages[0].files.first?.filePart?.url == "data:image/png;base64,AAAA")

        server.answers["workspace/history/getParts"] = [["type": "dynamic-tool", "toolCallId": "b1", "input": ["script": "ls"], "output": ["success": true, "output": "all of it"]]]
        #expect(await s.loadWhole(try #require(s.messages[1].tools.first)))
        let tool = try #require(s.messages[1].tools.first)
        #expect(!tool.isTrimmed)
        #expect(tool.output?["output"]?.string == "all of it")
    }

    @Test func aMessagesFilesComeInOneRequestAndLeaveWithIt() async {
        let server = FakeServer()
        let s = chat(RecordedStreams(), ManualClock(), server)
        func replay(_ rows: JSONValue...) {
            s.beginReplay()
            rows.forEach(s.receive)
            s.receive(["type": "caught-up"])
        }
        let message = row("u0", "user", seq: 0, [text("look"), shot, shot])
        replay(message)
        server.answers["workspace/history/getParts"] = [["type": "file", "url": "data:image/png;base64,AAAA"], ["type": "file", "url": "data:image/png;base64,BBBB"]]
        #expect(await s.loadWhole(s.messages[0].files, of: "u0"))
        let asked = server.bodies("workspace/history/getParts")
        #expect(asked.count == 1 && asked.first?["parts"] == [["index": 1], ["index": 2]])
        #expect(s.messages[0].files.map(\.url) == ["data:image/png;base64,AAAA", "data:image/png;base64,BBBB"])

        // On screen each image loads on its own, all in the same moment: still one request.
        s.receive(["type": "delete", "historySequences": [0]])
        s.receive(message)
        let shown = s.messages[0].files
        let loads = shown.map { file in Task { await s.loadWhole([file], of: "u0") } }
        for load in loads { #expect(await load.value) }
        #expect(server.bodies("workspace/history/getParts").count == 2)
        #expect(s.messages[0].files.map(\.url) == ["data:image/png;base64,AAAA", "data:image/png;base64,BBBB"])
        // A part that is gone fails only the view that asked for it.
        s.receive(["type": "delete", "historySequences": [0]])
        s.receive(message)
        server.answers["workspace/history/getParts"] = [["type": "file", "url": "data:image/png;base64,AAAA"], .null]
        let kept = Task { await s.loadWhole([shown[0]], of: "u0") }, gone = Task { await s.loadWhole([shown[1]], of: "u0") }
        #expect(await kept.value)
        #expect(await gone.value == false)
        server.answers["workspace/history/getParts"] = [["type": "file", "url": "data:image/png;base64,AAAA"], ["type": "file", "url": "data:image/png;base64,BBBB"]]

        // Deleted, or gone from a later replay: the bytes are not kept for a message like it.
        s.receive(["type": "delete", "historySequences": [0]])
        s.receive(message)
        #expect(s.messages[0].files.map(\.isTrimmedImage) == [true, true])
        #expect(await s.loadWhole(s.messages[0].files, of: "u0"))
        replay()
        replay(message)
        #expect(s.messages[0].files.map(\.isTrimmedImage) == [true, true])
    }

    @Test func aResultThatArrivesInAnOpenStepIsFetchedToo() async throws {
        let server = FakeServer()
        let s = chat(RecordedStreams(), ManualClock(), server)
        s.beginReplay()
        s.receive(["type": "caught-up"])
        s.receive(["type": "stream-start", "messageId": "a1", "model": "m", "historySequence": 1, "startTime": 1])
        s.receive(["type": "tool-call-start", "messageId": "a1", "toolCallId": "r1", "toolName": "file_read", "args": ["path": "head"], "trimmed": true, "timestamp": 1])
        let running = try #require(s.messages.last?.tools.first)

        // The result comes while the call's input is fetched: that reply has no result yet.
        server.held = ["workspace/history/getParts"]
        server.answers["workspace/history/getParts"] = [["type": "dynamic-tool", "toolCallId": "r1", "input": ["path": "whole"], "state": "input-available"]]
        let early = Task { await s.loadWhole(running) }
        await eventually { server.bodies("workspace/history/getParts").count == 1 }
        s.receive(["type": "tool-call-end", "messageId": "a1", "toolCallId": "r1", "toolName": "file_read", "result": ["success": true, "content": "head"], "trimmed": true, "timestamp": 2])
        server.release("workspace/history/getParts")
        _ = await early.value
        let finished = try #require(s.messages.last?.tools.first)
        #expect(finished.isTrimmed)
        // What the open step's detail watches.
        #expect(finished.wholeKey != running.wholeKey)

        server.answers["workspace/history/getParts"] = [["type": "dynamic-tool", "toolCallId": "r1", "input": ["path": "whole"], "output": ["success": true, "content": "all"]]]
        await s.loadWhole(finished)
        #expect(s.messages.last?.tools.first?.output?["content"]?.string == "all")
        #expect(s.messages.last?.tools.first?.isTrimmed == false)
    }

    @Test func anEditOverTrimmedRowsIsFencedByTheServer() async {
        let server = FakeServer()
        let s = chat(RecordedStreams(), ManualClock(), server)
        await s.draft.load()
        s.beginReplay()
        s.receive(row("u0", "user", seq: 0, [text("run it")]))
        s.receive(row("a1", "assistant", seq: 1, [bash]))
        s.receive(["type": "caught-up"])

        // The fence covers a row this client has not seen: not what the user is looking at.
        let fence: [String: JSONValue] = ["editMessageId": "u0", "rangeStartMessageId": "u0", "newestMessageId": "a1", "rangeRowCount": 2, "rangeFingerprint": "00c0ffee"]
        server.answers["workspace/history/editFence"] = ["success": true, "data": .object(fence.merging(["newestMessageId": "a2"]) { $1 })]
        await s.openEdit(s.messages[0])
        #expect(s.editing == nil)

        server.answers["workspace/history/editFence"] = ["success": true, "data": .object(fence)]
        await s.openEdit(s.messages[0])
        #expect(s.editing?.precondition == .object(fence))
        #expect(s.draft.text == "run it")
    }

    // MARK: - Sending a file

    private let image = DraftAttachment(id: "img", kind: .provider(url: "data:image/png;base64,AAAA"), mediaType: "image/png", filename: "shot.png")

    /// The calls that carried the image's bytes.
    private func uploads(_ server: FakeServer) -> [String] {
        server.calls.filter { call in
            guard let body = call.body, let json = try? JSONEncoder().encode(body) else { return false }
            return String(decoding: json, as: UTF8.self).contains("AAAA")
        }.map(\.procedure)
    }

    @Test(arguments: [true, false])
    func aPickedImageIsUploadedOnce(serverTakesDraftFiles: Bool) async throws {
        let server = FakeServer()
        server.takesDraftFileParts = serverTakesDraftFiles
        let draft = ComposerDraft(workspaceId: "ws", call: { try await server.call($0, $1) })
        await draft.load()
        // The upload that picking it starts is still under way when Send is tapped.
        server.held = ["drafts/update"]
        draft.addAttachments([image])
        let upload = Task { await draft.flush() }
        await eventually { server.bodies("drafts/update").count == 1 }
        let sending = Task { try await draft.send(text: "", attachments: [image], options: ["model": "m"]) }
        try await Task.sleep(for: .milliseconds(20))
        #expect(server.bodies("drafts/beginSend").isEmpty)
        server.release("drafts/update")
        await upload.value
        _ = try await sending.value
        await eventually { !server.bodies("workspace/sendMessage").isEmpty }

        // An older server would drop the reference and send the message without its image.
        #expect(uploads(server) == (serverTakesDraftFiles ? ["drafts/update"] : ["drafts/update", "workspace/sendMessage"]))
        let options = server.bodies("workspace/sendMessage").first?["options"]
        #expect(options?["draftFileParts"]?.bool == (serverTakesDraftFiles ? true : nil))
        server.finishSend()
    }

    // MARK: - Workspace list

    private func list(_ streams: RecordedStreams, _ ids: [String]) -> WorkspaceListStore {
        let s = WorkspaceListStore(client: streams.client, defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!)
        for id in ids { Workspace(json: workspaceJSON(id)).map(s.upsert) }
        return s
    }

    private var question: [JSONValue] {
        [row("a", "assistant", seq: 0, [["type": "dynamic-tool", "toolName": "ask_user_question", "toolCallId": "q", "state": "input-available",
                                         "input": ["questions": [["question": "Which?"]]]]]),
         ["type": "caught-up", "historyReplayStatus": "complete"]]
    }

    @Test func oneRequestTellsWhatEveryChatWaitsFor() async {
        let streams = RecordedStreams()
        let s = list(streams, ["w1", "w2"])
        let scan = Task { await s.scanAttention() }
        await eventually { streams.opened == 1 }
        #expect(streams.requests[0].body["workspaceIds"] == ["w1", "w2"])
        streams.send(["type": "heartbeat"], ["type": "replay", "workspaceId": "w1", "events": .array(question)],
                     ["type": "replay", "workspaceId": "w2", "events": [["type": "caught-up", "historyReplayStatus": "complete"]]])
        await eventually { s.attention["w1"] != nil && s.scanPending == 0 }
        streams.drop()
        await scan.value
        #expect(s.attention["w1"] == .question("Which?"))
        #expect(s.attention["w2"] == nil)
        #expect(s.scanComplete)
        #expect(streams.requests.map(\.procedure) == ["workspace/readWaits"])
    }

    /// Bash-only chats ask through `xum tool`: the question is no part of the row, only its bash
    /// call is, which `waits` detail keeps by id.
    @Test func aQuestionAskedThroughBashIsSeenInACutReplay() {
        let replay = ChatReplay()
        replay.applyEvent(row("a", "assistant", seq: 0, [["type": "dynamic-tool", "toolName": "bash", "toolCallId": "b", "state": "output-available",
                                                         "input": [:], "output": .null]]))
        replay.applyEvent(["type": "bridge-call", "replay": true, "call": [
            "callId": "q", "messageId": "a", "parentToolCallId": "b", "toolName": "ask_user_question", "ts": 1,
            "input": ["questions": [["question": "Which?"]]],
            "result": ["ok": true, "ts": 2, "output": [:], "ui_only": ["ask_user_question": ["answerDelivery": "message"]]]]])
        replay.applyEvent(["type": "caught-up"])
        #expect(WorkspaceListStore.observation(replay).attention == .question("Which?"))
    }

    @Test func theDemoAnswersForEachChat() async throws {
        let client = APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: DemoServer(pace: .instant).transport)
        let chats = try await client.call("workspace/list", [:]).array?.compactMap { $0["id"] } ?? []
        var answered: [JSONValue: String?] = [:]
        for try await ev in client.subscribe("workspace/readWaits", ["workspaceIds": .array(chats)]) {
            answered[try #require(ev["workspaceId"])] = ev["events"]?.array?.last?["type"]?.string
        }
        #expect(!chats.isEmpty && Set(answered.keys) == Set(chats))
        #expect(answered.values.allSatisfy { $0 == "caught-up" })
    }

    @Test func aServerWithoutTheRouteIsReadChatByChat() async {
        let streams = RecordedStreams()
        streams.missing = ["workspace/readWaits"]
        let s = list(streams, ["w1"])
        let scan = Task { await s.scanAttention() }
        await eventually { streams.requests.last?.procedure == "workspace/onChat" }
        question.forEach { streams.send($0) }
        await scan.value
        #expect(s.attention["w1"] == .question("Which?"))
        #expect(streams.bodies("workspace/onChat").first?["detail"]?.string == "waits")
    }
}
