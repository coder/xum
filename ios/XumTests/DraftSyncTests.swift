import Foundation
import Testing
@testable import Xum

/// A drafts backend whose writes wait for `release`, answering with the revision and text given.
@MainActor
final class HeldDraftServer {
    var updates: [String] = []
    var attachmentWrites: [[String]] = []
    var inFlight = 0
    var maxInFlight = 0
    var cancelledReplies = 0
    var reply: (revision: Double, text: String) = (2, "")
    var getReply: JSONValue = ["revision": 1, "text": "", "attachments": []]
    private var waiting: [CheckedContinuation<Void, Never>] = []

    func call(_ procedure: String, _ body: JSONValue?) async throws -> JSONValue {
        switch procedure {
        case "drafts/update":
            updates.append(body?["text"]?.string ?? "")
            if let list = body?["attachments"]?.array { attachmentWrites.append(list.compactMap { $0["id"]?.string }) }
            inFlight += 1
            maxInFlight = max(maxInFlight, inFlight)
            await withCheckedContinuation { waiting.append($0) }
            inFlight -= 1
            if Task.isCancelled { cancelledReplies += 1 }
            return ["revision": .number(reply.revision), "text": .string(reply.text), "attachments": []]
        case "drafts/get":
            return getReply
        default:
            return .null
        }
    }

    func releaseOne() {
        guard !waiting.isEmpty else { return }
        waiting.removeFirst().resume()
    }
}

@MainActor
struct DraftSyncTests {
    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    private func snapshot(_ text: String, revision: Double) -> JSONValue {
        ["type": "snapshot", "drafts": [[
            "scope": ["kind": "workspace", "workspaceId": "ws"], "text": .string(text), "attachments": [],
            "revision": .number(revision), "pendingSends": [],
        ]]]
    }

    private func draft(_ server: HeldDraftServer) -> ComposerDraft {
        ComposerDraft(workspaceId: "ws", call: { try await server.call($0, $1) })
    }

    /// Another device's edit arrives while this write is in flight: once the write is saved the
    /// composer shows the newest draft, not the older reply.
    @Test func aStaleWriteReplyShowsTheNewestDraft() async {
        let server = HeldDraftServer()
        let d = draft(server)
        d.applyEvent(snapshot("", revision: 1))
        d.setText("mine")
        let write = Task { await d.flush() }
        await settle()
        d.applyEvent(["type": "changed", "scope": ["kind": "workspace", "workspaceId": "ws"], "text": "mine and theirs",
                      "attachments": [], "revision": 3, "pendingSends": []])
        server.reply = (2, "mine")
        server.releaseOne()
        await write.value
        #expect(d.text == "mine and theirs")
    }

    /// A snapshot taken before this composer's write landed lists no draft: the composer keeps
    /// the saved text instead of going blank.
    @Test func aSnapshotWithoutTheDraftDoesNotBlankASavedComposer() async {
        let server = HeldDraftServer()
        let d = draft(server)
        d.applyEvent(snapshot("", revision: 1))
        d.setText("typed")
        let write = Task { await d.flush() }
        await settle()
        server.reply = (2, "typed")
        server.releaseOne()
        await write.value
        server.getReply = ["revision": 2, "text": "typed", "attachments": []]
        d.applyEvent(["type": "snapshot", "drafts": []])
        await settle()
        #expect(d.text == "typed")
    }

    /// Typing while a write is in flight does not cancel it: the newer text is written after it,
    /// so the older one cannot land last.
    @Test func writesGoOutOneAtATimeAndAreNeverCancelled() async throws {
        let server = HeldDraftServer()
        let d = draft(server)
        d.applyEvent(snapshot("", revision: 1))
        d.setText("a")
        try await Task.sleep(for: ComposerDraft.writeDelay + .milliseconds(100))
        #expect(server.updates == ["a"])
        d.setText("ab")
        try await Task.sleep(for: ComposerDraft.writeDelay + .milliseconds(100))
        #expect(server.maxInFlight == 1)
        server.reply = (2, "a")
        server.releaseOne()
        try await Task.sleep(for: .milliseconds(50))
        server.reply = (3, "ab")
        server.releaseOne()
        try await Task.sleep(for: .milliseconds(50))
        #expect(server.updates == ["a", "ab"])
        #expect(server.cancelledReplies == 0)
        #expect(d.text == "ab")
    }

    /// A flush before the stored draft loaded (a fork) writes nothing over it.
    @Test func aFlushBeforeTheDraftLoadsWritesNothing() async {
        let server = HeldDraftServer()
        let d = draft(server)
        d.setText("mine")
        await d.flush()
        #expect(server.updates.isEmpty)
    }

    private func provider(_ id: String, payload: Bool) -> JSONValue {
        var o: [String: JSONValue] = ["id": .string(id), "kind": "provider", "mediaType": "image/png", "filename": .string("\(id).png")]
        if payload { o["url"] = .string("data:image/png;base64,AAAA") }
        return .object(o)
    }

    /// A view with metadata only, as a snapshot lists it: the payloads come from `drafts.get`.
    private func savedDraft(_ server: HeldDraftServer, _ ids: [String]) -> JSONValue {
        server.getReply = ["revision": 1, "text": "", "attachments": .array(ids.map { provider($0, payload: true) }), "pendingSends": []]
        return ["type": "snapshot", "drafts": [[
            "scope": ["kind": "workspace", "workspaceId": "ws"], "text": "", "attachments": .array(ids.map { provider($0, payload: false) }),
            "revision": 1, "pendingSends": [],
        ]]]
    }

    /// A file attached before the stored draft loaded goes after its saved attachments, which
    /// the next write keeps.
    @Test func anAttachmentAddedBeforeTheDraftLoadsKeepsTheSavedOnes() async {
        let server = HeldDraftServer()
        let d = draft(server)
        d.addAttachments([DraftAttachment(json: provider("new", payload: true))!])
        d.applyEvent(savedDraft(server, ["old"]))
        await settle()
        #expect(d.visibleAttachments.map(\.id) == ["old", "new"])
        let write = Task { await d.flush() }
        await settle()
        server.releaseOne()
        await write.value
        #expect(server.attachmentWrites.last == ["old", "new"])
    }

    /// A remove before the payloads loaded applies to them, instead of to the empty list.
    @Test func anAttachmentRemovedBeforeTheDraftLoadsStaysRemoved() async {
        let server = HeldDraftServer()
        let d = draft(server)
        d.applyEvent(savedDraft(server, ["old", "keep"]))
        d.removeAttachment("old")
        await settle()
        #expect(d.visibleAttachments.map(\.id) == ["keep"])
        let write = Task { await d.flush() }
        await settle()
        server.releaseOne()
        await write.value
        #expect(server.attachmentWrites.last == ["keep"])
    }
}
