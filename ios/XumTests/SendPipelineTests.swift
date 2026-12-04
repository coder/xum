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
