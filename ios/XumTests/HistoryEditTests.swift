import Foundation
import Testing
@testable import Xum

/// The edit fence must hash exactly as the backend does: these expectations come from
/// buildHistoryEditPrecondition (src/common/utils/history/editTruncation.ts) run on the same rows.
@MainActor
struct HistoryEditTests {
    private static let rowsJSON = #"""
    [
     {"id": "u0", "role": "user", "parts": [{"type": "text", "text": "first"}], "metadata": {"historySequence": 0}},
     {"id": "a0", "role": "assistant", "parts": [{"type": "text", "text": "reply", "timestamp": 5}], "metadata": {"historySequence": 1, "finishReason": "stop"}},
     {"id": "snap", "role": "user", "parts": [{"type": "text", "text": "<snapshot>"}], "metadata": {"historySequence": 2, "synthetic": true, "agentSkillSnapshot": {"skillName": "x"}}},
     {"id": "u1", "role": "user", "parts": [{"type": "text", "text": "h\u00e9llo \ud83d\ude00 \"q\" \\ \n\t\u0001 \u2028 </x>"}, {"type": "file", "url": "data:image/png;base64,AA", "mediaType": "image/png", "filename": "a.png"}], "metadata": {"historySequence": 3}},
     {"id": "a1", "role": "assistant", "parts": [{"type": "reasoning", "text": "think", "timestamp": 1}, {"type": "dynamic-tool", "toolCallId": "t1", "toolName": "bash", "state": "output-available", "input": {"9": "nine", "10": "ten", "script": "ls", "timeout_secs": 0.5, "n": -3, "big": 1e+21, "small": 1e-07, "mid": 123456789.125, "z": null, "b": true, "Z": 1, "a": [1, 2.5, "x", {"y": 10000000000000000}], "\u00e9": 0}, "output": {"ok": 1, "nested": {"b": 2, "a": 1}}, "timestamp": 9}, {"type": "text", "text": "done"}], "metadata": {"historySequence": 4, "usage": {"inputTokens": 3}}},
     {"id": "a2", "role": "assistant", "parts": [], "metadata": {"historySequence": 5}}
    ]
    """#

    private var rows: [JSONValue] { JSONValue.parse(Data(Self.rowsJSON.utf8))?.array ?? [] }

    private func expected(_ edit: String, start: String, startSeq: Int, count: Int, fingerprint: String) -> JSONValue {
        ["editMessageId": .string(edit), "rangeStartMessageId": .string(start), "rangeStartHistorySequence": .number(Double(startSeq)),
         "newestMessageId": "a2", "newestHistorySequence": 5, "rangeRowCount": .number(Double(count)), "rangeFingerprint": .string(fingerprint)]
    }

    @Test func thePreconditionMatchesTheBackendsForTheSameRows() {
        #expect(rows.count == 6)
        #expect(HistoryEdit.precondition(rows: rows, editMessageId: "u0") == expected("u0", start: "u0", startSeq: 0, count: 6, fingerprint: "2e5970e6"))
        // The turn's own skill snapshot goes with it: the range starts there.
        #expect(HistoryEdit.precondition(rows: rows, editMessageId: "u1") == expected("u1", start: "snap", startSeq: 2, count: 4, fingerprint: "21a153d6"))
        #expect(HistoryEdit.precondition(rows: rows, editMessageId: "a0") == expected("a0", start: "a0", startSeq: 1, count: 5, fingerprint: "19f4325b"))
        #expect(HistoryEdit.precondition(rows: rows, editMessageId: "nope") == nil)
    }

    @Test func aStreamingRowIsFencedByIdentityOnly() {
        var streamed = rows
        streamed[5] = ["id": "a2", "role": "assistant", "parts": [["type": "text", "text": "partial"]],
                       "metadata": ["historySequence": 5, "partial": true]]
        #expect(HistoryEdit.precondition(rows: streamed, editMessageId: "u1")?["rangeFingerprint"] == "21a153d6")
    }

    @Test func numbersAndKeysPrintAsJavaScriptPrintsThem() {
        let cases: [(Double, String)] = [(1e21, "1e+21"), (1e-7, "1e-7"), (1e16, "10000000000000000"), (0.5, "0.5"), (-3, "-3"),
                                         (123456789.125, "123456789.125"), (0, "0"), (1e-6, "0.000001"), (2.5e-8, "2.5e-8"), (1.5e300, "1.5e+300")]
        for (value, js) in cases { #expect(HistoryEdit.jsNumber(value) == js) }
        let object: JSONValue = ["b": 1, "a": 2, "10": 3, "9": 4, "Z": 5, "é": 6, "01": 7]
        #expect(HistoryEdit.stableStringify(object) == #"{"9":4,"10":3,"01":7,"Z":5,"a":2,"b":1,"é":6}"#)
    }

    // MARK: - The edit in the chat

    private func store(_ server: FakeServer, rows: [JSONValue]? = nil, olderHistory: Bool? = nil) async -> ChatStore {
        let s = unloadedStore(server, rows: rows, olderHistory: olderHistory)
        await s.draft.load()
        return s
    }

    private func unloadedStore(_ server: FakeServer, rows: [JSONValue]? = nil, olderHistory: Bool? = nil) -> ChatStore {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        for row in rows ?? self.rows { s.apply(row.setting("type", "message")) }
        s.apply(olderHistory.map { ["type": "caught-up", "hasOlderHistory": .bool($0)] } ?? ["type": "caught-up"])
        return s
    }

    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    private func message(_ s: ChatStore, _ id: String) throws -> ChatMessage {
        try #require(s.rows.first { $0.id == id })
    }

    @Test func onlyTheUsersOwnMessagesCanBeEdited() async throws {
        let s = await store(FakeServer())
        #expect(try message(s, "u0").editText == "first")
        #expect(try message(s, "a0").editText == nil)
        // A skill invocation edits as typed, not as the expanded prompt.
        s.apply(["type": "message", "id": "u2", "role": "user", "parts": [["type": "text", "text": "expanded prompt"]],
                 "metadata": ["historySequence": 6, "muxMetadata": ["type": "agent-skill", "rawCommand": "/review the diff"]]])
        #expect(try message(s, "u2").editText == "/review the diff")
    }

    @Test func anEditSendsTheFenceAndGivesTheDraftBack() async throws {
        let server = FakeServer()
        let s = await store(server)
        s.draft.setText("half-typed")
        s.beginEdit(try message(s, "u1"))
        #expect(s.editing?.messageId == "u1")
        #expect(s.editing?.precondition?["rangeFingerprint"] == "21a153d6")
        // The row's text without its staged-files notice, and its image as an attachment.
        #expect(s.draft.text.hasPrefix("héllo"))
        #expect(s.draft.visibleAttachments.map(\.filename) == ["a.png"])

        s.draft.setText("rewritten")
        let send = Task { try await s.send(s.draft.text, attachments: s.draft.visibleAttachments, model: "m", agentId: "exec", thinking: nil) }
        await settle()
        #expect(s.draft.text.isEmpty)
        server.finishSend()
        try await send.value

        let body = try #require(server.bodies("workspace/sendMessage").first)
        #expect(body["message"] == "rewritten")
        #expect(body["options"]?["editMessageId"] == "u1")
        #expect(body["options"]?["historyEditPrecondition"]?["rangeFingerprint"] == "21a153d6")
        #expect(body["options"]?["sendId"]?.string != nil)
        #expect(!server.procedures().contains("drafts/beginSend"))
        #expect(s.editing == nil)
        #expect(s.draft.text == "half-typed")
    }

    @Test func aChangedHistoryKeepsTheEditUntilTheTranscriptIsReadAgain() async throws {
        let server = FakeServer()
        server.failures["workspace/sendMessage"] = APIError.rejected("history-changed")
        let s = await store(server)
        s.beginEdit(try message(s, "u0"))
        s.draft.setText("again")
        let send = Task { try await s.send(s.draft.text, model: "m", agentId: "exec", thinking: nil) }
        await settle()
        server.finishSend()
        try await send.value
        #expect(s.editing?.messageId == "u0")
        #expect(s.editing?.precondition == nil)
        #expect(s.draft.text == "again")
        #expect(s.notSent?.reason == HistoryEdit.historyChanged)

        // No unfenced send while the fence is gone.
        try await s.send(s.draft.text, model: "m", agentId: "exec", thinking: nil)
        #expect(server.bodies("workspace/sendMessage").count == 1)

        // The re-read transcript holds a new row: the fence covers it.
        s.beginReplay()
        for row in rows { s.apply(row.setting("type", "message")) }
        s.apply(["type": "message", "id": "u9", "role": "user", "parts": [["type": "text", "text": "other client"]], "metadata": ["historySequence": 6]])
        s.apply(["type": "caught-up"])
        #expect(s.editing?.precondition?["newestMessageId"] == "u9")

        server.failures = [:]
        let resend = Task { try await s.send(s.draft.text, model: "m", agentId: "exec", thinking: nil) }
        await settle()
        server.finishSend()
        try await resend.value
        #expect(server.bodies("workspace/sendMessage").last?["options"]?["historyEditPrecondition"]?["newestMessageId"] == "u9")
        #expect(s.editing == nil)
        #expect(s.notSent == nil)
    }

    @Test func anEditWhoseMessageWentEndsWithTheTextKept() async throws {
        let server = FakeServer()
        server.failures["workspace/sendMessage"] = APIError.rejected("history-changed")
        let s = await store(server)
        s.draft.setText("before")
        s.beginEdit(try message(s, "u1"))
        s.draft.setText("my edit")
        let send = Task { try await s.send(s.draft.text, model: "m", agentId: "exec", thinking: nil) }
        await settle()
        server.finishSend()
        try await send.value

        s.beginReplay()
        for row in rows.prefix(3) { s.apply(row.setting("type", "message")) }
        s.apply(["type": "caught-up"])
        #expect(s.editing == nil)
        #expect(s.draft.text == "before\n\nmy edit")
        #expect(s.lastError == HistoryEdit.targetGone)
    }

    @Test func cancelPutsTheDraftBack() async throws {
        let s = await store(FakeServer())
        s.draft.setText("draft")
        s.beginEdit(try message(s, "u0"))
        // Switching to another message keeps the draft from before the first edit.
        s.beginEdit(try message(s, "u1"))
        s.cancelEdit()
        #expect(s.editing == nil)
        #expect(s.draft.text == "draft")
        #expect(s.draft.visibleAttachments.isEmpty)
    }

    @Test func theLiveTurnIsPartOfTheFence() async throws {
        let s = await store(FakeServer())
        s.apply(["type": "message", "id": "u2", "role": "user", "parts": [["type": "text", "text": "next"]], "metadata": ["historySequence": 6]])
        s.apply(["type": "stream-start", "messageId": "a3", "historySequence": 7, "model": "m"])
        s.apply(["type": "stream-delta", "messageId": "a3", "delta": "so far"])
        s.beginEdit(try message(s, "u2"))
        #expect(s.editing?.precondition?["newestMessageId"] == "a3")
        #expect(s.editing?.precondition?["rangeRowCount"] == 2)
        let live = s.editing?.precondition?["rangeFingerprint"]
        // The same rows as the server holds them (the placeholder) hash the same.
        let placeholder: JSONValue = ["id": "a3", "role": "assistant", "parts": [], "metadata": ["historySequence": 7]]
        let u2: JSONValue = ["id": "u2", "role": "user", "parts": [["type": "text", "text": "next"]], "metadata": ["historySequence": 6]]
        #expect(HistoryEdit.precondition(rows: rows + [u2, placeholder], editMessageId: "u2")?["rangeFingerprint"] == live)
    }

    @Test func aMessageBeforeACompactionAsksFirst() async throws {
        let s = await store(FakeServer())
        s.apply(["type": "message", "id": "c1", "role": "assistant", "parts": [["type": "text", "text": "summary"]],
                 "metadata": ["historySequence": 6, "compacted": "user"]])
        s.beginEdit(try message(s, "u0"))
        #expect(s.editing?.crossesBoundary == true)
    }

    @Test func aContextResetAfterTheMessageAsksFirst() async throws {
        let s = await store(FakeServer())
        s.apply(["type": "message", "id": "r1", "role": "assistant", "parts": [["type": "text", "text": "reset"]],
                 "metadata": ["historySequence": 6, "contextBoundaryKind": "reset"]])
        s.beginEdit(try message(s, "u0"))
        #expect(s.editing?.crossesBoundary == true)
    }

    @Test func noEditStartsBeforeTheSavedDraftArrives() throws {
        let s = unloadedStore(FakeServer())
        s.beginEdit(try message(s, "u0"))
        #expect(s.editing == nil)
        #expect(s.lastError == ChatStore.transcriptLoading)
    }

    @Test func aMessageTypedWhileTheEditSendsIsANewMessage() async throws {
        let server = FakeServer()
        let s = await store(server)
        s.beginEdit(try message(s, "u1"))
        s.draft.setText("rewritten")
        final class Took { var taken = false }
        let took = Took()
        let edit = Task { try await s.send(s.draft.text, model: "m", agentId: "exec", thinking: nil, taken: { took.taken = true }) }
        await settle()
        // Taken while its request still waits for the turn's end: the composer can send again.
        #expect(s.editing == nil && took.taken)

        s.draft.setText("follow-up")
        let followUp = Task { try await s.send(s.draft.text, model: "m", agentId: "exec", thinking: nil) }
        await settle()
        server.finishSend()
        try await edit.value
        try await followUp.value
        let sends = server.bodies("workspace/sendMessage")
        #expect(sends.count == 2)
        #expect(sends.contains { $0["message"] == "follow-up" && $0["options"]?["editMessageId"] == nil })
    }

    @Test func aRefusedEditOfAnOlderEpochPagesBackToIt() async throws {
        let server = FakeServer()
        server.failures["workspace/sendMessage"] = APIError.rejected("history-changed")
        let s = await store(server)
        s.beginEdit(try message(s, "u0"))
        s.draft.setText("again")
        let send = Task { try await s.send(s.draft.text, model: "m", agentId: "exec", thinking: nil) }
        await settle()
        server.finishSend()
        try await send.value

        // The replay holds the latest epoch only; u0 is on the page before it.
        server.answers["workspace/history/loadMore"] = ["messages": .array(Array(rows.prefix(3))), "hasOlder": false]
        s.beginReplay()
        for row in rows.dropFirst(3) { s.apply(row.setting("type", "message")) }
        s.apply(["type": "caught-up", "hasOlderHistory": true])
        await settle()
        #expect(s.editing?.messageId == "u0")
        #expect(s.editing?.precondition?["rangeFingerprint"] == "2e5970e6")
        #expect(s.lastError == nil)
    }

    @Test func anEditTheServerKeptBeforeFailingIsDone() async throws {
        let server = FakeServer()
        server.failures["workspace/sendMessage"] = APIError.rejected("goal sync failed")
        server.holdLookups = true
        let s = await store(server)
        s.draft.setText("before")
        s.beginEdit(try message(s, "u0"))
        s.draft.setText("rewritten")
        let send = Task { try await s.send(s.draft.text, model: "m", agentId: "exec", thinking: nil) }
        await settle()
        let sendId = try #require(server.bodies("workspace/sendMessage").first?["options"]?["sendId"]?.string)
        server.statuses[sendId] = "accepted"
        server.releaseLookups()
        try await send.value
        #expect(s.editing == nil)
        #expect(s.draft.text == "before")
    }

    @Test func anEditThatRemovedEveryFileSaysSo() async throws {
        let server = FakeServer()
        let s = await store(server)
        s.beginEdit(try message(s, "u1"))
        s.draft.setAttachments([])
        let send = Task { try await s.send(s.draft.text, attachments: s.draft.visibleAttachments, model: "m", agentId: "exec", thinking: nil) }
        await settle()
        server.finishSend()
        try await send.value
        #expect(server.bodies("workspace/sendMessage").first?["options"]?["fileParts"] == .array([]))
    }

    @Test func aBoundaryThatCameMeanwhileAsksOnTheNextSend() async throws {
        let server = FakeServer()
        server.failures["workspace/sendMessage"] = APIError.rejected("history-changed")
        let s = await store(server)
        s.beginEdit(try message(s, "u0"))
        #expect(s.editing?.crossesBoundary == false)
        let send = Task { try await s.send(s.draft.text, model: "m", agentId: "exec", thinking: nil) }
        await settle()
        server.finishSend()
        try await send.value

        s.beginReplay()
        for row in rows { s.apply(row.setting("type", "message")) }
        s.apply(["type": "message", "id": "c1", "role": "assistant", "parts": [["type": "text", "text": "summary"]],
                 "metadata": ["historySequence": 6, "compacted": "user"]])
        s.apply(["type": "caught-up"])
        #expect(s.editing?.precondition != nil)
        #expect(s.editing?.crossesBoundary == true)
    }

    @Test func aQueuedMessageIsNotEditedIntoAnOpenEdit() async throws {
        let server = FakeServer()
        let s = await store(server)
        s.apply(["type": "queued-message-changed", "workspaceId": "ws", "hasQueuedMessages": true,
                 "queuedMessages": ["from elsewhere"], "displayText": "from elsewhere", "sendIds": [], "fileParts": []])
        s.beginEdit(try message(s, "u0"))
        await s.editQueued()
        #expect(!server.procedures().contains("workspace/clearQueue"))
        #expect(s.editing?.messageId == "u0")
        #expect(s.draft.text == "first")
    }

    @Test func aRetriedOlderPageFencesTheEditAgain() async throws {
        let server = FakeServer()
        server.failures["workspace/sendMessage"] = APIError.rejected("history-changed")
        let s = await store(server)
        s.beginEdit(try message(s, "u0"))
        let send = Task { try await s.send(s.draft.text, model: "m", agentId: "exec", thinking: nil) }
        await settle()
        server.finishSend()
        try await send.value

        // The page back to the edited message fails once.
        server.failures["workspace/history/loadMore"] = APIError.rejected("offline")
        s.beginReplay()
        for row in rows.dropFirst(3) { s.apply(row.setting("type", "message")) }
        s.apply(["type": "caught-up", "hasOlderHistory": true])
        await settle()
        #expect(s.editing?.precondition == nil)

        server.failures["workspace/history/loadMore"] = nil
        server.answers["workspace/history/loadMore"] = ["messages": .array(Array(rows.prefix(3))), "hasOlder": false]
        await s.loadOlder()
        #expect(s.editing?.precondition?["rangeFingerprint"] == "2e5970e6")
    }
}
