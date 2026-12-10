import Foundation
import Testing
@testable import Xum

@MainActor
struct QueuedMessageTests {
    private func store(_ server: FakeServer) -> ChatStore {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.draft.retryDelay = { _ in .milliseconds(1) }
        return s
    }

    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    private func queuedEvent(_ texts: [String], sendIds: [String] = []) -> JSONValue {
        [
            "type": "queued-message-changed", "workspaceId": "ws", "hasQueuedMessages": .bool(!texts.isEmpty),
            "queuedMessages": .array(texts.map { .string($0) }), "displayText": .string(texts.joined(separator: "\n\n")),
            "sendIds": .array(sendIds.map { .string($0) }), "fileParts": [],
        ]
    }

    /// Remove drops a message this composer sent: its text does not come back when the backend
    /// lets go of the send.
    @Test func removeDropsAQueuedSendOfThisDraft() async throws {
        let server = FakeServer()
        let s = store(server)
        var failures: [String] = []
        s.draft.onNotAccepted = { reason, _ in failures.append(reason) }
        try await s.draft.send(text: "queued one", options: [:])
        await settle()
        let id = try #require(server.pendingSends.first?["sendId"]?.string)
        s.apply(queuedEvent(["queued one"], sendIds: [id]))
        await settle()
        // The clear leaves the send held nowhere: the lookup refuses it.
        server.statuses[id] = "not-accepted"
        await s.removeQueued()
        s.apply(queuedEvent([]))
        server.finishSend()
        await settle()
        try await Task.sleep(for: .milliseconds(20))
        await settle()
        #expect(s.draft.text == "")
        #expect(failures.isEmpty)
    }

    /// Edit races the dispatch: the message the agent already got does not come back too.
    @Test func editOfAMessageThatWasJustSentRestoresNothing() async {
        let server = FakeServer()
        let s = store(server)
        s.draft.setText("typing")
        s.apply(queuedEvent(["later"], sendIds: ["s2"]))
        server.statuses["s2"] = "accepted"
        await s.editQueued()
        #expect(s.draft.text == "typing")
        #expect(s.queuedActionError == nil)
    }

    /// The clear went through but its reply was lost: the message still comes back.
    @Test func editWithALostClearReplyStillRestoresTheMessage() async {
        let server = FakeServer()
        let s = store(server)
        s.apply(queuedEvent(["later"], sendIds: ["s2"]))
        server.failures["workspace/clearQueue"] = APIError.transport("The request timed out.")
        server.statuses["s2"] = "not-accepted"
        await s.editQueued()
        #expect(s.draft.text == "later")
        #expect(s.queuedActionError == nil)
    }

    /// A lost reply while the message is still queued keeps it there and says so.
    @Test func editWithALostReplyOfAClearThatDidNotLandKeepsTheQueue() async {
        let server = FakeServer()
        let s = store(server)
        s.apply(queuedEvent(["later"], sendIds: ["s2"]))
        server.failures["workspace/clearQueue"] = APIError.transport("The request timed out.")
        server.statuses["s2"] = "pending"
        await s.editQueued()
        #expect(s.draft.text == "")
        #expect(s.queuedActionError != nil)
    }

    /// Edit of a queued message with review notes, still retained by this draft: the notes come
    /// back with its text, since they were checked off when it was sent.
    @Test func editRestoresTheQueuedReviewNotes() async throws {
        let server = FakeServer()
        let s = store(server)
        try await s.draft.send(text: "look", options: [:])
        await settle()
        let id = try #require(server.pendingSends.first?["sendId"]?.string)
        let note: JSONValue = ["filePath": "a.txt", "lineRange": "+2", "selectedCode": "x", "userNote": "n"]
        var event = queuedEvent(["look"], sendIds: [id])
        if case .object(var o) = event { o["reviews"] = [note]; event = .object(o) }
        s.apply(event)
        server.statuses[id] = "not-accepted"
        await s.editQueued()
        #expect(s.restoredReviews == [note])
        // A send takes them; a refused one gives them back, an accepted one keeps them.
        s.holdReviews(["restored-review-0"], restored: true)
        #expect(s.restoredReviews == nil && s.heldReviewIds == ["restored-review-0"])
        s.releaseReviews(["restored-review-0"], restored: true, refused: true)
        #expect(s.restoredReviews == [note] && s.heldReviewIds.isEmpty)
        s.holdReviews(["restored-review-0"], restored: true)
        s.releaseReviews(["restored-review-0"], restored: true, refused: false)
        #expect(s.restoredReviews == nil)
    }

    /// restoreDraft's setDraftReviews(pending.reviews): a queued message without notes comes back
    /// with none, not with the notes attached in the Changes tab meanwhile.
    @Test func editOfAQueuedMessageWithoutNotesRestoresNone() async throws {
        let server = FakeServer()
        let s = store(server)
        try await s.draft.send(text: "look", options: [:])
        await settle()
        let id = try #require(server.pendingSends.first?["sendId"]?.string)
        s.apply(queuedEvent(["look"], sendIds: [id]))
        server.statuses[id] = "not-accepted"
        await s.editQueued()
        #expect(s.restoredReviews == [])
    }

    /// A queued message this composer no longer retains (another device, a relaunch) comes back
    /// from the queue's text: its review blocks go back as notes, not as typed text.
    @Test func editOfAnUnretainedQueuedMessageRestoresItsNotesOnce() async {
        let server = FakeServer()
        let s = store(server)
        let note: JSONValue = ["filePath": "a.txt", "lineRange": "+2", "selectedCode": "x", "userNote": "n"]
        var event = queuedEvent([ReviewNote.message([note], text: "look")], sendIds: ["s9"])
        if case .object(var o) = event { o["reviews"] = [note]; event = .object(o) }
        s.apply(event)
        server.statuses["s9"] = "not-accepted"
        await s.editQueued()
        #expect(s.draft.text == "look")
        #expect(s.restoredReviews == [note])
        // Removing its last note leaves the composer with none, not with the attached ones.
        s.removeRestoredReview(at: 0)
        #expect(s.restoredReviews == [])
        s.holdReviews([], restored: true)
        s.releaseReviews([], restored: true, refused: true)
        #expect(s.restoredReviews == [])
    }
}
