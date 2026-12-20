import Foundation
import Testing
@testable import Xum

/// The local row a send shows from the tap until the server's row for it arrives.
@MainActor
struct SendingRowTests {
    private struct Refused: Error {}

    private func store(_ server: FakeServer, refuseBeginSend: @escaping () -> Bool = { false }) -> ChatStore {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { p, b in
                              if p == "drafts/beginSend", refuseBeginSend() { throw Refused() }
                              return try await server.call(p, b)
                          })
        s.draft.retryDelay = { _ in .milliseconds(1) }
        s.apply(["type": "caught-up"])
        return s
    }

    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    private func send(_ s: ChatStore, _ text: String, attachments: [DraftAttachment] = []) -> Task<Void, Error> {
        s.draft.setText(text)
        return Task { try await s.send(text, attachments: attachments, options: ["model": "m", "agentId": "exec"]) }
    }

    /// What the transcript lists, in order.
    private func transcript(_ s: ChatStore) -> [(role: ChatRole, text: String, sending: Bool)] {
        (s.messages + s.sendingMessages).map { ($0.role, $0.text, $0.sendingId != nil) }
    }

    private func userRow(_ id: String, _ text: String, sendIds: [String], seq: Int = 1) -> JSONValue {
        ["type": "message", "id": .string(id), "role": "user", "parts": [["type": "text", "text": .string(text)]],
         "metadata": ["historySequence": .number(Double(seq)), "sendIds": .array(sendIds.map { .string($0) })]]
    }

    private func sendId(_ server: FakeServer, _ i: Int = 0) throws -> String {
        try #require(server.bodies("drafts/beginSend")[i]["pendingSend"]?["sendId"]?.string)
    }

    @Test func aSendShowsAtOnceAndItsServerRowTakesItsPlace() async throws {
        let server = FakeServer()
        let s = store(server)
        let image = DraftAttachment(filePart: FilePart(url: "data:image/png;base64,aGk=", mediaType: "image/png", filename: "a.png"))
        let sending = send(s, "fix the test", attachments: [image])
        await settle()
        try await sending.value
        #expect(s.draft.text.isEmpty)
        #expect(transcript(s).map(\.text) == ["fix the test"])
        #expect(transcript(s).map(\.sending) == [true])
        #expect(s.sendingMessages.first?.files.map(\.isImage) == [true])
        s.apply(userRow("u1", "fix the test", sendIds: [try sendId(server)]))
        #expect(transcript(s).map(\.text) == ["fix the test"])
        #expect(transcript(s).map(\.sending) == [false])
        server.finishSend()
    }

    /// The reply to sendMessage can come before the row (a proxy that buffers the event stream):
    /// the send is accepted and gone from the draft, but its row is not on screen yet.
    @Test func anAcceptedSendStaysUntilItsRowArrives() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        let id = try sendId(server)
        server.statuses[id] = "accepted"
        server.finishSend()
        await settle()
        #expect(!s.draft.retains(id))
        #expect(transcript(s).map(\.sending) == [true])
        s.apply(userRow("u1", "hello", sendIds: [id]))
        #expect(transcript(s).map(\.sending) == [false])
    }

    @Test func aSendTheDraftCouldNotTakeShowsNoRowAndKeepsItsText() async throws {
        let server = FakeServer()
        let s = store(server, refuseBeginSend: { true })
        _ = try? await send(s, "hello").value
        await settle()
        #expect(transcript(s).isEmpty)
        #expect(s.notSent != nil)
        #expect(s.draft.text == "hello")
    }

    @Test func aSendTheServerDidNotTakeLeavesTheTranscriptAndReturnsItsText() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        #expect(transcript(s).count == 1)
        server.statuses[try sendId(server)] = "not-accepted"
        server.sendReply = .failure(Refused())
        server.finishSend()
        await settle()
        #expect(transcript(s).isEmpty)
        #expect(s.notSent != nil)
        #expect(s.draft.text == "hello")
    }

    /// A send again replaces the earlier refusal's notice: it would otherwise stay over the
    /// message that went through.
    @Test func aResendTakesTheNotSentNoticeAway() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        server.statuses[try sendId(server)] = "not-accepted"
        server.sendReply = .failure(Refused())
        server.finishSend()
        await settle()
        #expect(s.notSent != nil)
        server.sendReply = .success(["success": true, "data": [:]])
        try await send(s, "hello").value
        await settle()
        #expect(s.notSent == nil)
        server.finishSend()
    }

    /// After a backend restart the first answer is unknown and the send goes again: a refusal of
    /// that second attempt ends the wait like a refusal of the first.
    @Test func aRetriedSendTheServerDidNotTakeLeavesTheTranscriptAndReturnsItsText() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        let id = try sendId(server)
        server.receiverId = "r2"
        server.statuses[id] = "unknown"
        server.finishSend()
        await settle()
        try await Task.sleep(for: .milliseconds(20))
        await settle()
        #expect(server.bodies("workspace/sendMessage").count == 2)
        server.statuses[id] = "not-accepted"
        server.sendReply = .failure(APIError.rejected("Model not available"))
        server.finishSend()
        await settle()
        #expect(transcript(s).isEmpty)
        #expect(s.notSent?.reason == "Model not available")
        #expect(!s.isStreaming)
        #expect(s.draft.text == "hello")
    }

    @Test func aSendWhileATurnRunsGoesToTheQueueNotTheTranscript() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "one").value
        #expect(s.isStreaming)
        try await send(s, "two").value
        #expect(transcript(s).map(\.text) == ["one"])
        server.finishSend()
    }

    @Test func aSendTheServerQueuesMovesToTheQueuedDock() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "one").value
        let id = try sendId(server)
        s.apply(["type": "queued-message-changed", "workspaceId": "ws", "hasQueuedMessages": true, "queuedMessages": ["one"],
                 "displayText": "one", "sendIds": [.string(id)], "fileParts": []])
        #expect(transcript(s).isEmpty)
        #expect(s.queued != nil)
        server.finishSend()
    }

    /// A reconnect keeps the last transcript on screen until the replay catches up: the send's
    /// row stays until the replay that holds its server row is shown.
    @Test func aReplayThatBringsTheRowSwapsItInAtCaughtUp() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        let id = try sendId(server)
        s.beginReplay()
        s.apply(userRow("u1", "hello", sendIds: [id]))
        #expect(transcript(s).map(\.sending) == [true])
        s.apply(["type": "caught-up"])
        #expect(transcript(s).map(\.text) == ["hello"])
        #expect(transcript(s).map(\.sending) == [false])
        server.finishSend()
    }

    @Test func aTurnThatEndsWithoutTheRowDropsASendTheDraftLetGo() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        s.apply(["type": "stream-abort", "messageId": "a1"])
        #expect(s.sendingMessages.count == 1)
        server.statuses[try sendId(server)] = "accepted"
        server.finishSend()
        await settle()
        s.apply(["type": "stream-abort", "messageId": "a1"])
        #expect(s.sendingMessages.isEmpty)
    }

    private func runOutRetries() async throws {
        for _ in 0..<(ComposerDraft.retryLimit + 3) {
            await settle()
            try await Task.sleep(for: .milliseconds(5))
        }
        await settle()
    }

    /// A send whose reply was lost and whose lookups all fail. Once the retries run out the row
    /// stays, marked unconfirmed, and "Starting…" ends; the text is not offered back, since the
    /// backend still holds the send and may yet accept it (#8338).
    @Test func aSendWhoseLookupsAllFailStaysAsUnconfirmed() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        let id = try sendId(server)
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.sendReply = .failure(APIError.transport("The network connection was lost."))
        server.finishSend()
        try await runOutRetries()
        #expect(transcript(s).map(\.text) == ["hello"])
        #expect(transcript(s).map(\.sending) == [true])
        #expect(s.draft.isUnconfirmed(id))
        #expect(!s.isStreaming)
        #expect(s.draft.text.isEmpty)
        #expect(s.notSent == nil)
        #expect(server.bodies("workspace/sendMessage").count == 1)
    }

    /// The same when every answer is unknown and the entry cannot move to this receiver: it is
    /// not sent again, and its attachments stay with it.
    @Test func aSendThatStaysUnknownIsUnconfirmedAndNotSentAgain() async throws {
        let server = FakeServer()
        let s = store(server)
        let image = DraftAttachment(filePart: FilePart(url: "data:image/png;base64,aGk=", mediaType: "image/png", filename: "a.png"))
        try await send(s, "hello", attachments: [image]).value
        let id = try sendId(server)
        server.receiverId = "r2"
        server.statuses[id] = "unknown"
        server.failures["drafts/setSendReceiver"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        #expect(s.draft.isUnconfirmed(id))
        #expect(!s.isStreaming)
        #expect(s.draft.visibleAttachments.isEmpty)
        #expect(server.bodies("workspace/sendMessage").count == 1)
    }

    /// A send whose reply and first lookup were lost, refused by a later lookup a chat event ran:
    /// no attempt is left to report it, so its text comes back without a notice, as on the web,
    /// and the wait for its turn ends with it (#8470).
    @Test func aSendALaterLookupRefusesEndsTheWaitForItsTurn() async throws {
        let server = FakeServer()
        let s = store(server)
        s.draft.retryDelay = { _ in .seconds(3600) }
        try await send(s, "hello").value
        let id = try sendId(server)
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.sendReply = .failure(APIError.transport("The network connection was lost."))
        server.finishSend()
        await settle()
        #expect(s.isStreaming)
        server.failures = [:]
        server.statuses[id] = "not-accepted"
        s.draft.onSendEvent()
        await settle()
        #expect(!s.isStreaming)
        #expect(transcript(s).isEmpty)
        #expect(s.draft.text == "hello")
        #expect(s.notSent == nil)
        await s.draft.abortRetries()
    }

    /// Retry on an unconfirmed send the server never got: its answer returns the text, as any
    /// refusal does.
    @Test func retryingAnUnconfirmedSendTheServerNeverGotReturnsItsText() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        let id = try sendId(server)
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.sendReply = .failure(APIError.transport("The network connection was lost."))
        server.finishSend()
        try await runOutRetries()
        server.failures = [:]
        server.statuses[id] = "not-accepted"
        s.draft.triggerResolution(afterStop: true)
        await settle()
        #expect(transcript(s).isEmpty)
        #expect(s.draft.text == "hello")
        #expect(s.notSent != nil)
        #expect(server.bodies("workspace/sendMessage").count == 1)
    }

    /// Retry on an unconfirmed send whose receiver is gone sends it again under the same send id,
    /// which the server accepts at most once; it shows as sending again meanwhile.
    @Test func retryingAnUnconfirmedSendTheServerLostSendsItAgainUnderItsId() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        let id = try sendId(server)
        server.receiverId = "r2"
        server.statuses[id] = "unknown"
        server.failures["drafts/setSendReceiver"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        server.failures = [:]
        s.draft.triggerResolution(afterStop: true)
        #expect(!s.draft.isUnconfirmed(id))
        try await runOutRetries()
        let sent = server.bodies("workspace/sendMessage").map { $0["options"]?["sendId"]?.string }
        #expect(sent == [id, id])
        server.statuses[id] = "accepted"
        server.finishSend()
        await settle()
        s.apply(userRow("u1", "hello", sendIds: [id]))
        #expect(transcript(s).map(\.sending) == [false])
        #expect(s.notSent == nil)
    }

    /// Only a new message brings the transcript back to its end; its confirmation does not.
    @Test func confirmingASendingRowDoesNotScrollToTheEnd() {
        let sending = ChatView.LatestUserRow(ChatMessage(id: "sending.s1", role: .user, parts: [], sendingId: "s1"))
        let confirmed = ChatView.LatestUserRow(ChatMessage(id: "u1", role: .user, parts: []))
        let next = ChatView.LatestUserRow(ChatMessage(id: "sending.s2", role: .user, parts: [], sendingId: "s2"))
        let artifact = ChatView.LatestUserRow(ChatMessage(id: "art", role: .user, parts: [], special: .labeled(.fromArtifact(title: "chart"))))
        let wake = ChatView.LatestUserRow(ChatMessage(id: "wake", role: .user, parts: [],
                                                     special: .machine(MachineRow(kind: .backgroundWake, summary: "wake", content: "prompt"))))
        #expect(!ChatView.followsNewUserRow(from: confirmed, to: wake))
        #expect(ChatView.followsNewUserRow(from: wake, to: artifact))
        #expect(ChatView.followsNewUserRow(from: confirmed, to: next))
        #expect(ChatView.followsNewUserRow(from: nil, to: sending))
        #expect(!ChatView.followsNewUserRow(from: sending, to: confirmed))
        #expect(ChatView.followsNewUserRow(from: confirmed, to: ChatView.LatestUserRow(ChatMessage(id: "u2", role: .user, parts: []))))
    }
}
