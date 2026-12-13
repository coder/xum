import Foundation
import Testing
@testable import Xum

@MainActor
struct SendPipelineTests {
    private func draft(_ server: FakeServer) -> ComposerDraft {
        let d = ComposerDraft(workspaceId: "ws", call: { try await server.call($0, $1) })
        d.retryDelay = { _ in .milliseconds(1) }
        return d
    }

    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    /// A lookup that finishes just as a send's reply lands must not swallow that send's own lookup.
    @Test(arguments: 0..<6) func aRefusedSendReportsEvenWhenAnotherLookupJustEnded(yields: Int) async throws {
        let server = FakeServer()
        server.sendReply = .failure(APIError.rejected("Model not available"))
        let d = draft(server)
        var failures: [String] = []
        d.onNotAccepted = { reason, _ in failures.append(reason) }
        try await d.send(text: "hi", options: [:])
        await settle()
        server.statuses[try #require(server.pendingSends.first?["sendId"]?.string)] = "not-accepted"
        // A chat event looks up while the send is still in flight, so that lookup has nothing to ask.
        d.onSendEvent()
        for _ in 0..<yields { await Task.yield() }
        server.finishSend()
        await settle()
        #expect(failures == ["Model not available"])
    }
}

extension SendPipelineTests {
    /// Stop while an automatic re-send moves its entry to the new receiver: nothing is sent again.
    @Test func stopDuringTheReceiverMoveSendsNothingAgain() async throws {
        let server = FakeServer()
        let d = draft(server)
        try await d.send(text: "hi", options: [:])
        await settle()
        let id = try #require(server.pendingSends.first?["sendId"]?.string)
        server.receiverId = "r2"
        server.statuses[id] = "unknown"
        server.held = ["drafts/setSendReceiver"]
        server.finishSend()
        try await Task.sleep(for: .milliseconds(20))
        await settle()
        #expect(server.bodies("drafts/setSendReceiver").count == 1)
        await d.abortRetries()
        server.release("drafts/setSendReceiver")
        try await Task.sleep(for: .milliseconds(20))
        await settle()
        #expect(server.bodies("workspace/sendMessage").count == 1)
    }
}

extension SendPipelineTests {
    /// Photos still loading hold Send from the pick on, and join the composer once read.
    @Test func sendWaitsForPhotosThatAreStillLoading() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.draft.applyEvent(["type": "snapshot", "drafts": []])
        var finishLoad: CheckedContinuation<Void, Never>?
        s.attachFiles(count: 2) {
            await withCheckedContinuation { finishLoad = $0 }
            return [PickedFile(data: Data([0x89, 0x50]), filename: "a.txt", mediaType: "text/plain")]
        }
        #expect(s.processingAttachments == 2)
        await settle()
        #expect(s.processingAttachments == 2)
        // One of the two could not be read: the other one is still staged before Send frees up.
        server.answers["workspace/stageAttachment"] = ["data": ["stagedPath": "/tmp/a.txt", "sizeBytes": 2, "mediaType": "text/plain", "filename": "a.txt"]]
        finishLoad?.resume()
        await settle()
        #expect(s.processingAttachments == 0)
        #expect(s.draft.visibleAttachments.map(\.filename) == ["a.txt"])
    }
}

extension SendPipelineTests {
    private func pending(_ name: String) -> DraftAttachment {
        DraftAttachment(kind: .pendingFile(dataBase64: Data("file".utf8).base64EncodedString(), sizeBytes: 4),
                        mediaType: "text/plain", filename: name)
    }

    private func chatStore(_ server: FakeServer) -> ChatStore {
        ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                  call: { try await server.call($0, $1) })
    }

    /// Waits until the recorded calls include the procedure, bounded so a dead send fails fast.
    private func waitForCall(_ procedure: String, on server: FakeServer) async throws {
        for _ in 0..<100 {
            if !server.bodies(procedure).isEmpty { return }
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    /// Pending files a first send's stage failure handed back stage on the workspace composer's
    /// send (the web's stageAttachments): the chips swap to staged in place and the message
    /// carries the `<attached-files>` notice with the staged paths.
    @Test func aSendStagesThePendingFilesItsDraftHolds() async throws {
        let server = FakeServer()
        let s = chatStore(server)
        s.draft.applyEvent(["type": "snapshot", "drafts": []])
        s.draft.setText("hi")
        let file = pending("notes.txt")
        s.draft.addAttachments([file])
        server.answers["workspace/stageAttachment"] =
            ["data": ["stagedPath": "/ws/staged/1-notes.txt", "sizeBytes": 4, "mediaType": "text/plain", "filename": "notes.txt"]]
        let send = Task { try await s.send("hi", attachments: s.draft.visibleAttachments, model: "m", agentId: "exec", thinking: nil) }
        try await waitForCall("workspace/sendMessage", on: server)
        let staged = try #require(server.bodies("workspace/stageAttachment").first)
        #expect(staged["filename"]?.string == "notes.txt")
        #expect(staged["dataBase64"]?.string == Data("file".utf8).base64EncodedString())
        // The chips swapped before the send: the notice carries the staged path, not a promise.
        let notice = try #require(server.bodies("workspace/sendMessage").first?["message"]?.string)
        #expect(notice.hasPrefix("hi"))
        #expect(notice.contains("<attached-files>"))
        #expect(notice.contains("/ws/staged/1-notes.txt"))
        server.finishSend()
        let ok = try await send.value
        #expect(ok)
        // The pending chip swapped in place (same id) to the staged file: a retry would not
        // stage it again, and the in-flight send hides it from the composer meanwhile.
        #expect(s.draft.attachments.count == 1)
        #expect(s.draft.attachments.first?.id == file.id)
        guard case .staged(let path, _)? = s.draft.attachments.first?.kind else {
            Issue.record("expected a staged chip, got \(String(describing: s.draft.attachments.first?.kind))")
            return
        }
        #expect(path == "/ws/staged/1-notes.txt")
    }

    /// A staging failure fails closed: nothing sends, and the draft keeps its pending chip and
    /// text, so a retry stages again (the first send's outcome, on the workspace composer).
    @Test func aSendWhoseStagingFailsKeepsTheDraftAndSendsNothing() async throws {
        let server = FakeServer()
        let s = chatStore(server)
        s.draft.applyEvent(["type": "snapshot", "drafts": []])
        s.draft.setText("hi")
        s.draft.addAttachments([pending("notes.txt")])
        server.failures["workspace/stageAttachment"] = APIError.http(500, "\"Server error\"")
        let ok = try await s.send("hi", attachments: s.draft.visibleAttachments, model: "m", agentId: "exec", thinking: nil)
        #expect(!ok)
        #expect(server.bodies("workspace/sendMessage").isEmpty)
        #expect(server.bodies("drafts/beginSend").isEmpty)
        #expect(s.draft.text == "hi")
        #expect(s.draft.visibleAttachments.count == 1)
        if case .pendingFile? = s.draft.visibleAttachments.first?.kind {} else {
            Issue.record("expected the pending chip to survive")
        }
        #expect(s.notSent?.reason == "Failed to save attached file(s) into the workspace. notes.txt: Server error")
    }/// A file that staged keeps its result even when another one fails: the successful chip
    /// swaps to staged, the failed one stays pending, and the retry re-stages only the failure
    /// (a re-staged success would duplicate the file in the workspace).
    @Test func aPartialStagingFailureKeepsTheStagedFileForItsRetry() async throws {
        let server = FakeServer()
        final class FailB: @unchecked Sendable { var on = true }
        let failB = FailB()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { procedure, body in
                              if procedure == "workspace/stageAttachment", body?["filename"]?.string == "b.txt", failB.on {
                                  throw APIError.rejected("read-only filesystem")
                              }
                              return try await server.call(procedure, body)
                          })
        s.draft.applyEvent(["type": "snapshot", "drafts": []])
        s.draft.setText("hi")
        let a = pending("a.txt")
        let b = pending("b.txt")
        s.draft.addAttachments([a, b])
        server.answers["workspace/stageAttachment"] =
            ["data": ["stagedPath": "/ws/staged/1-a.txt", "sizeBytes": 4, "mediaType": "text/plain", "filename": "a.txt"]]
        let ok = try await s.send("hi", attachments: s.draft.visibleAttachments, model: "m", agentId: "exec", thinking: nil)
        #expect(!ok)
        #expect(server.bodies("workspace/sendMessage").isEmpty)
        #expect(s.notSent?.reason == "Failed to save attached file(s) into the workspace. b.txt: read-only filesystem")
        // The staged chip swapped in place; only the failed one is still pending.
        #expect(s.draft.attachments.count == 2)
        #expect(s.draft.attachments.first?.id == a.id)
        guard case .staged(let path, _)? = s.draft.attachments.first?.kind else {
            Issue.record("expected the staged chip, got \(String(describing: s.draft.attachments.first?.kind))")
            return
        }
        #expect(path == "/ws/staged/1-a.txt")
        guard case .pendingFile? = s.draft.attachments.last?.kind else {
            Issue.record("expected the failed chip to stay pending")
            return
        }
        // The retry stages only the failure and sends both staged paths.
        failB.on = false
        server.answers["workspace/stageAttachment"] =
            ["data": ["stagedPath": "/ws/staged/2-b.txt", "sizeBytes": 4, "mediaType": "text/plain", "filename": "b.txt"]]
        let send = Task { try await s.send("hi", attachments: s.draft.visibleAttachments, model: "m", agentId: "exec", thinking: nil) }
        try await waitForCall("workspace/sendMessage", on: server)
        server.finishSend()
        #expect(try await send.value)
        let stages = server.bodies("workspace/stageAttachment")
        #expect(stages.count == 2)
        #expect(stages.last?["filename"]?.string == "b.txt")
        let notice = try #require(server.bodies("workspace/sendMessage").first?["message"]?.string)
        #expect(notice.contains("/ws/staged/1-a.txt") && notice.contains("/ws/staged/2-b.txt"))
    }
}
