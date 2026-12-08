import Foundation
import Testing
@testable import Xum

/// The local row a send shows from the tap until the server's row for it arrives.
@MainActor
struct SendingRowTests {
    private struct Refused: Error {}

    private func store(_ server: FakeServer, ledger: GivenUpLedger = .memory(), refuseBeginSend: @escaping () -> Bool = { false },
                       failUpdates: @escaping () -> Bool = { false }) -> ChatStore {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { p, b in
                              if p == "drafts/beginSend", refuseBeginSend() { throw Refused() }
                              if p == "drafts/update", failUpdates() { throw Refused() }
                              return try await server.call(p, b)
                          })
        s.draft.retryDelay = { _ in .milliseconds(1) }
        s.draft.givenUpLedger = ledger
        s.apply(["type": "caught-up"])
        return s
    }

    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    private func send(_ s: ChatStore, _ text: String, attachments: [DraftAttachment] = []) -> Task<Void, Error> {
        s.draft.setText(text)
        return Task { try await s.send(text, attachments: attachments, model: "m", agentId: "exec", thinking: nil) }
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

    /// Lets every automatic lookup retry run (1 ms apart in these tests).
    private func runOutRetries() async throws {
        for _ in 0..<(ComposerDraft.retryLimit + 3) {
            await settle()
            try await Task.sleep(for: .milliseconds(5))
        }
        await settle()
    }

    /// A send whose reply was lost and whose lookups all fail: once the retries run out it is
    /// not sent, rather than "sending" with nothing in flight (#8338).
    @Test func aSendWhoseLookupsAllFailEndsAsNotSent() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.sendReply = .failure(APIError.transport("The network connection was lost."))
        server.finishSend()
        try await runOutRetries()
        #expect(transcript(s).isEmpty)
        #expect(s.notSent != nil)
        #expect(!s.isStreaming)
        #expect(s.draft.text == "hello")
    }

    /// The same when every answer is unknown: the entry cannot move to this receiver, so it is
    /// never sent again and never resolved.
    @Test func aSendThatStaysUnknownEndsAsNotSent() async throws {
        let server = FakeServer()
        let s = store(server)
        let image = DraftAttachment(filePart: FilePart(url: "data:image/png;base64,aGk=", mediaType: "image/png", filename: "a.png"))
        try await send(s, "hello", attachments: [image]).value
        #expect(s.draft.visibleAttachments.isEmpty)
        let id = try sendId(server)
        server.receiverId = "r2"
        server.statuses[id] = "unknown"
        server.failures["drafts/setSendReceiver"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        #expect(transcript(s).isEmpty)
        #expect(s.notSent != nil)
        #expect(!s.isStreaming)
        #expect(s.draft.text == "hello")
        #expect(s.draft.visibleAttachments.map(\.kind) == [image.kind])
        #expect(server.bodies("workspace/sendMessage").count == 1)
    }

    /// The restored attachments are copies with their own ids: sending them again works while
    /// the backend still holds the given-up send with the originals.
    @Test func aGivenUpSendsAttachmentsCanBeSentAgain() async throws {
        let server = FakeServer()
        let s = store(server)
        let image = DraftAttachment(filePart: FilePart(url: "data:image/png;base64,aGk=", mediaType: "image/png", filename: "a.png"))
        try await send(s, "hello", attachments: [image]).value
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.sendReply = .failure(APIError.transport("The network connection was lost."))
        server.finishSend()
        try await runOutRetries()
        #expect(s.notSent != nil)
        try await send(s, s.draft.text, attachments: s.draft.visibleAttachments).value
        let begun = server.bodies("drafts/beginSend").compactMap { $0["pendingSend"]?["attachmentIds"]?.array }
        #expect(begun.count == 2)
        #expect(Set(begun[0]).isDisjoint(with: begun[1]))
        #expect(transcript(s).map(\.sending) == [true])
        server.finishSend()
    }

    /// Sends given up together come back in the order they were sent, as refused ones do.
    @Test func sendsGivenUpTogetherComeBackInTheirOrder() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "first").value
        try await send(s, "second").value
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.sendReply = .failure(APIError.transport("The network connection was lost."))
        server.finishSend()
        try await runOutRetries()
        #expect(s.draft.text == "first\n\nsecond")
    }

    /// A send whose row is in the chat landed: running out of lookups does not report it.
    @Test func aSendWhoseRowArrivedIsNotReportedWhenItsLookupsRunOut() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        let id = try sendId(server)
        s.apply(userRow("u1", "hello", sendIds: [id]))
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        #expect(s.notSent == nil)
        #expect(s.draft.text.isEmpty)
        #expect(transcript(s).map(\.sending) == [false])
    }

    /// A given-up send is never sent again, even once the retries are re-armed (a reconnect).
    @Test func aGivenUpSendIsNotSentAgain() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        let id = try sendId(server)
        server.receiverId = "r2"
        server.statuses[id] = "unknown"
        server.failures["drafts/setSendReceiver"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        #expect(s.notSent != nil)
        server.failures.removeValue(forKey: "drafts/setSendReceiver")
        s.draft.triggerResolution(afterStop: true)
        try await runOutRetries()
        #expect(server.bodies("workspace/sendMessage").count == 1)
        #expect(server.bodies("drafts/setSendReceiver").last?["receiverId"]?.string == "r2")
    }

    /// The backend refuses a given-up send once it answers again and puts its text in front of
    /// the copy already back in the composer: the text shows once.
    @Test func aGivenUpSendTheServerReturnsLaterShowsItsTextOnce() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        let id = try sendId(server)
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        let report = try #require(s.notSent)
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        #expect(server.text == "hello")
        server.failures.removeValue(forKey: "drafts/resolveSends")
        server.statuses[id] = "not-accepted"
        s.draft.triggerResolution(afterStop: true)
        try await runOutRetries()
        #expect(s.draft.text == "hello")
        #expect(s.notSent?.id == report.id)
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        #expect(server.text == "hello")
    }

    /// Sends given up together and refused together later: the backend puts their texts in
    /// front of the copies as one batch, and each still shows once.
    @Test func sendsGivenUpAndRefusedTogetherShowOnce() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "first").value
        try await send(s, "second").value
        let ids = [try sendId(server, 0), try sendId(server, 1)]
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.sendReply = .failure(APIError.transport("The network connection was lost."))
        server.finishSend()
        try await runOutRetries()
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        server.failures.removeValue(forKey: "drafts/resolveSends")
        for id in ids { server.statuses[id] = "not-accepted" }
        s.draft.triggerResolution(afterStop: true)
        try await runOutRetries()
        #expect(s.draft.text == "first\n\nsecond")
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        #expect(server.text == "first\n\nsecond")
    }

    /// The same for its attachments: once the backend returns the originals, the copies go.
    @Test func aGivenUpSendTheServerReturnsLaterShowsItsAttachmentsOnce() async throws {
        let server = FakeServer()
        let s = store(server)
        let image = DraftAttachment(filePart: FilePart(url: "data:image/png;base64,aGk=", mediaType: "image/png", filename: "a.png"))
        try await send(s, "hello", attachments: [image]).value
        let id = try sendId(server)
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        server.failures.removeValue(forKey: "drafts/resolveSends")
        server.statuses[id] = "not-accepted"
        s.draft.triggerResolution(afterStop: true)
        try await runOutRetries()
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        #expect(s.draft.visibleAttachments.map(\.id) == [image.id])
        #expect(server.attachments.compactMap { $0["id"]?.string } == [image.id])
    }

    /// After a relaunch (a new store) the draft loads a send an earlier store gave up, its text
    /// already back in the composer: the backend's refusal still shows it once.
    @Test func aSendGivenUpBeforeARelaunchShowsItsTextOnceWhenRefused() async throws {
        let server = FakeServer()
        let ledger = GivenUpLedger.memory()
        let before = store(server, ledger: ledger)
        try await send(before, "hello").value
        let id = try sendId(server)
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        before.draft.stop()
        #expect(server.text == "hello")
        server.failures.removeValue(forKey: "drafts/resolveSends")
        server.statuses[id] = "not-accepted"
        let s = store(server, ledger: ledger)
        await s.draft.load()
        try await runOutRetries()
        #expect(s.draft.text == "hello")
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        #expect(server.text == "hello")
    }

    /// A send of attachments only, given up before a relaunch, is not sent again by the new
    /// store when the backend's answer is unknown: nothing in the text marks it.
    @Test func anAttachmentOnlySendGivenUpBeforeARelaunchIsNotSentAgain() async throws {
        let server = FakeServer()
        let ledger = GivenUpLedger.memory()
        let before = store(server, ledger: ledger)
        let image = DraftAttachment(filePart: FilePart(url: "data:image/png;base64,aGk=", mediaType: "image/png", filename: "a.png"))
        try await send(before, "", attachments: [image]).value
        let id = try sendId(server)
        server.receiverId = "r2"
        server.statuses[id] = "unknown"
        server.failures["drafts/setSendReceiver"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        #expect(before.notSent != nil)
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        before.draft.stop()
        server.failures.removeValue(forKey: "drafts/setSendReceiver")
        let s = store(server, ledger: ledger)
        await s.draft.load()
        try await runOutRetries()
        #expect(server.bodies("workspace/sendMessage").count == 1)
        #expect(s.draft.visibleAttachments.map(\.kind) == [image.kind])
        server.finishSend()
    }

    /// The app quits before the restored copy is saved: the next store puts it back, and the
    /// send still goes only once.
    @Test func aRestoreWhoseWriteNeverLandedComesBackAfterARelaunch() async throws {
        let server = FakeServer()
        let ledger = GivenUpLedger.memory()
        let before = store(server, ledger: ledger, failUpdates: { true })
        let image = DraftAttachment(filePart: FilePart(url: "data:image/png;base64,aGk=", mediaType: "image/png", filename: "a.png"))
        try await send(before, "hello", attachments: [image]).value
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        #expect(before.draft.text == "hello")
        before.draft.stop()
        #expect(server.text.isEmpty)
        let s = store(server, ledger: ledger)
        await s.draft.load()
        try await runOutRetries()
        #expect(s.draft.text == "hello")
        #expect(s.draft.visibleAttachments.map(\.kind) == [image.kind])
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        #expect(server.text == "hello")
        #expect(server.bodies("workspace/sendMessage").count == 1)
    }

    /// An edit of the restored copy that was saved sticks: the next store does not put it back.
    @Test func aSavedEditOfARestoredSendSticksAfterARelaunch() async throws {
        let server = FakeServer()
        let ledger = GivenUpLedger.memory()
        let before = store(server, ledger: ledger)
        try await send(before, "hello").value
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        before.draft.setText("")
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        before.draft.stop()
        #expect(server.text.isEmpty)
        let s = store(server, ledger: ledger)
        await s.draft.load()
        try await runOutRetries()
        #expect(s.draft.text.isEmpty)
    }

    /// Another client's refusal while this chat was closed put the text and attachments back
    /// next to the restored copies: the next store shows each once.
    @Test func aGivenUpSendRefusedWhileClosedShowsOnce() async throws {
        let server = FakeServer()
        let ledger = GivenUpLedger.memory()
        let before = store(server, ledger: ledger)
        let image = DraftAttachment(filePart: FilePart(url: "data:image/png;base64,aGk=", mediaType: "image/png", filename: "a.png"))
        try await send(before, "hello", attachments: [image]).value
        let id = try sendId(server)
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        before.draft.stop()
        server.failures.removeValue(forKey: "drafts/resolveSends")
        server.statuses[id] = "not-accepted"
        _ = try await server.call("drafts/resolveSends", ["scope": ["kind": "workspace", "workspaceId": "ws"]])
        #expect(server.text == "hello\n\nhello")
        let s = store(server, ledger: ledger)
        await s.draft.load()
        try await runOutRetries()
        #expect(s.draft.text == "hello")
        #expect(s.draft.visibleAttachments.map(\.id) == [image.id])
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        #expect(server.text == "hello")
        #expect(ledger.load().isEmpty)
    }

    /// The same when the draft's first view lists attachment metadata only: the copies come
    /// once the payloads load.
    @Test func aRestoreWhoseWriteNeverLandedWaitsForThePayloads() async throws {
        let server = FakeServer()
        let ledger = GivenUpLedger.memory()
        let before = store(server, ledger: ledger, failUpdates: { true })
        let image = DraftAttachment(filePart: FilePart(url: "data:image/png;base64,aGk=", mediaType: "image/png", filename: "a.png"))
        try await send(before, "hello", attachments: [image]).value
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        before.draft.stop()
        let s = store(server, ledger: ledger)
        let metadata: [JSONValue] = [["id": .string(image.id), "kind": "provider", "mediaType": "image/png"]]
        s.draft.applyEvent(["type": "snapshot", "drafts": [["scope": ["kind": "workspace", "workspaceId": "ws"], "revision": 1, "text": "",
                                                            "attachments": .array(metadata), "pendingSends": .array(server.pendingSends)]]])
        try await runOutRetries()
        #expect(s.draft.text == "hello")
        #expect(s.draft.visibleAttachments.map(\.kind) == [image.kind])
    }

    /// A late row takes a given-up send's copy back, but the app quits before that is saved:
    /// the next store takes it back again.
    @Test func aTakeBackWhoseWriteNeverLandedIsDoneAgainAfterARelaunch() async throws {
        let server = FakeServer()
        let ledger = GivenUpLedger.memory()
        var offline = false
        let before = store(server, ledger: ledger, failUpdates: { offline })
        try await send(before, "hello").value
        let id = try sendId(server)
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        #expect(server.text == "hello")
        offline = true
        before.apply(userRow("u1", "hello", sendIds: [id]))
        #expect(before.draft.text.isEmpty)
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        before.draft.stop()
        #expect(server.text == "hello")
        let s = store(server, ledger: ledger)
        await s.draft.load()
        try await runOutRetries()
        #expect(s.draft.text.isEmpty)
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        #expect(server.text.isEmpty)
        #expect(ledger.load().isEmpty)
    }

    /// The replay shows a pending send's row before the draft loads: the send landed, so running
    /// out of lookups does not report it.
    @Test func aRowSeenBeforeTheDraftLoadsCountsAsLanded() async throws {
        let server = FakeServer()
        server.pendingSends = [["sendId": "s1", "receiverId": "r1", "text": "hello", "attachmentIds": [],
                                "request": ["message": "hello", "options": [:]]]]
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        let s = store(server)
        s.apply(userRow("u1", "hello", sendIds: ["s1"]))
        await s.draft.load()
        try await runOutRetries()
        #expect(s.notSent == nil)
        #expect(s.draft.text.isEmpty)
    }

    /// The backend answers at last that it took a given-up send: the copy in the composer goes.
    @Test func aGivenUpSendTheServerTookTakesItsTextBack() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        let id = try sendId(server)
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        #expect(s.draft.text == "hello")
        server.failures.removeValue(forKey: "drafts/resolveSends")
        server.statuses[id] = "accepted"
        s.draft.triggerResolution(afterStop: true)
        try await runOutRetries()
        #expect(s.draft.text.isEmpty)
        #expect(s.notSent == nil)
    }

    /// A given-up send whose row arrives after all landed: its copy leaves the composer and the
    /// Not sent report goes.
    @Test func aGivenUpSendThatLandsAfterAllTakesItsTextBack() async throws {
        let server = FakeServer()
        let s = store(server)
        try await send(s, "hello").value
        let id = try sendId(server)
        server.failures["drafts/resolveSends"] = APIError.transport("offline")
        server.finishSend()
        try await runOutRetries()
        #expect(s.draft.text == "hello")
        #expect(s.notSent != nil)
        s.apply(userRow("u1", "hello", sendIds: [id]))
        #expect(s.draft.text.isEmpty)
        #expect(s.notSent == nil)
        #expect(transcript(s).map(\.sending) == [false])
    }

    /// Only a new message brings the transcript back to its end; its confirmation does not.
    @Test func confirmingASendingRowDoesNotScrollToTheEnd() {
        let sending = ChatView.LatestUserRow(ChatMessage(id: "sending.s1", role: .user, parts: [], sendingId: "s1"))
        let confirmed = ChatView.LatestUserRow(ChatMessage(id: "u1", role: .user, parts: []))
        let next = ChatView.LatestUserRow(ChatMessage(id: "sending.s2", role: .user, parts: [], sendingId: "s2"))
        #expect(ChatView.followsNewUserRow(from: confirmed, to: next))
        #expect(ChatView.followsNewUserRow(from: nil, to: sending))
        #expect(!ChatView.followsNewUserRow(from: sending, to: confirmed))
        #expect(ChatView.followsNewUserRow(from: confirmed, to: ChatView.LatestUserRow(ChatMessage(id: "u2", role: .user, parts: []))))
    }
}
