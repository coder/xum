import Foundation
import ImageIO
import Testing
@testable import Xum

@MainActor
struct ComposerQueueAttachmentTests {
    private func store(_ server: FakeServer) -> ChatStore {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.draft.retryDelay = { _ in .milliseconds(1) }
        return s
    }

    private func settle() async {
        for _ in 0..<20 { await Task.yield() }
    }

    private func queuedEvent(_ texts: [String], mode: String? = nil, sendIds: [String] = [], fileParts: [JSONValue] = []) -> JSONValue {
        var ev: [String: JSONValue] = [
            "type": "queued-message-changed", "workspaceId": "ws", "hasQueuedMessages": .bool(!texts.isEmpty),
            "queuedMessages": .array(texts.map { .string($0) }), "displayText": .string(texts.joined(separator: "\n\n")),
            "sendIds": .array(sendIds.map { .string($0) }), "fileParts": .array(fileParts),
        ]
        if let mode { ev["queueDispatchMode"] = .string(mode) }
        return .object(ev)
    }

    private let png = FilePart(url: "data:image/png;base64,iVBORw0KGgo=", mediaType: "image/png", filename: "a.png")

    @Test func theQueueFollowsItsEvents() {
        let s = store(FakeServer())
        s.apply(queuedEvent(["first", "second"], mode: "turn-end", sendIds: ["s1"], fileParts: [png.json]))
        let q = s.queued
        #expect(q?.text == "first\n\nsecond")
        #expect(q?.dispatchMode == .turnEnd)
        #expect(q?.fileParts == [png])
        #expect(q?.sendIds == ["s1"])
        #expect(s.hasQueued)
        // No mode means the backend default, after the step.
        s.apply(queuedEvent(["first"]))
        #expect(s.queued?.dispatchMode == .toolEnd)
        #expect(s.queued?.id != q?.id)
        s.apply(queuedEvent([]))
        #expect(s.queued == nil)
        #expect(!s.hasQueued)
    }

    @Test func hiddenEntriesKeepTheQueueBusyWithoutACard() {
        let s = store(FakeServer())
        guard case .object(var ev) = queuedEvent([]) else { return }
        ev["hasQueuedMessages"] = true
        s.apply(.object(ev))
        #expect(s.queued == nil)
        #expect(s.hasQueued)
    }

    @Test func editClearsTheQueueThenReplacesTheComposer() async {
        let server = FakeServer()
        let s = store(server)
        s.draft.setText("typed")
        s.apply(queuedEvent(["queued"], fileParts: [png.json]))
        await s.editQueued()
        #expect(server.bodies("workspace/clearQueue").first == ["workspaceId": "ws"])
        // Not one of this draft's sends: the queue's content replaces the composer's.
        #expect(s.draft.text == "queued")
        #expect(s.draft.visibleAttachments.map(\.filePart) == [png])
    }

    @Test func aFailedClearLeavesTheComposerAlone() async {
        let server = FakeServer()
        let failing = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                                call: { p, b in
                                    if p == "workspace/clearQueue" { throw APIError.rejected("busy") }
                                    return try await server.call(p, b)
                                })
        failing.draft.setText("typed")
        failing.apply(queuedEvent(["queued"]))
        await failing.editQueued()
        #expect(failing.draft.text == "typed")
        #expect(failing.queuedActionError?.message == "busy")
    }

    @Test func editKeepsTextOfSendsTheDraftStillHolds() async throws {
        let server = FakeServer()
        let s = store(server)
        try await s.draft.send(text: "mine", options: [:])
        await settle()
        let id = try #require(server.pendingSends.first?["sendId"]?.string)
        s.draft.setText("later")
        s.apply(queuedEvent(["mine", "other"], sendIds: [id, "s2"]))
        await s.editQueued()
        // The retained send comes back through the draft; only the rest goes in front.
        #expect(s.draft.text == "other\n\nlater")
        server.finishSend()
    }

    @Test func dispatchModeSendsTheWebInputAndReportsAGoneQueue() async {
        let server = FakeServer()
        let s = store(server)
        s.apply(queuedEvent(["q"]))
        server.answers["workspace/setQueuedMessageDispatchMode"] = ["success": true, "data": false]
        await s.setQueueDispatchMode(.turnEnd)
        #expect(server.bodies("workspace/setQueuedMessageDispatchMode").first == ["workspaceId": "ws", "queueDispatchMode": "turn-end"])
        #expect(s.queuedActionError?.message == "The queued message is no longer available.")
        // A new queue projection drops the old card's error.
        s.apply(queuedEvent(["q2"]))
        #expect(s.queuedActionError == nil)
    }

    @Test func sendNowInterruptsOncePerQueuedMessageAndOnlyWhileATurnRuns() async {
        let server = FakeServer()
        let s = store(server)
        s.apply(queuedEvent(["q"]))
        await s.sendQueuedNow()
        #expect(server.bodies("workspace/interruptStream").isEmpty)
        s.apply(["type": "stream-start", "workspaceId": "ws", "messageId": "a1", "model": "m", "historySequence": 1])
        await s.sendQueuedNow()
        await s.sendQueuedNow()
        #expect(server.bodies("workspace/interruptStream") == [["workspaceId": "ws", "options": ["sendQueuedImmediately": true]]])
        s.apply(queuedEvent(["q", "r"]))
        await s.sendQueuedNow()
        #expect(server.bodies("workspace/interruptStream").count == 2)
    }

    @Test func attachmentsTravelAsTheWebSendsThem() async throws {
        let server = FakeServer()
        let s = store(server)
        let image = DraftAttachment(filePart: png)
        let staged = DraftAttachment(kind: .staged(stagedPath: "/ws/.xum/attachments/notes.zip", sizeBytes: 2048),
                                     mediaType: "application/zip", filename: "notes.zip")
        try await s.send("look", attachments: [image, staged], options: ["model": "m", "agentId": "exec"])
        await settle()
        let begun = try #require(server.bodies("drafts/beginSend").first)
        #expect(begun["pendingSend"]?["attachmentIds"] == .array([.string(image.id), .string(staged.id)]))
        #expect(begun["attachments"] == .array([image.json, staged.json]))
        // The stored request keeps the visible text apart from the message with the notice, and
        // no file part copies (they are rebuilt from the attachments).
        #expect(begun["pendingSend"]?["text"] == "look")
        #expect(begun["pendingSend"]?["request"]?["options"]?["fileParts"] == nil)
        let message = try #require(begun["pendingSend"]?["request"]?["message"]?.string)
        #expect(message.hasPrefix("look\n\n<attached-files>\n"))
        #expect(message.contains("- `notes.zip` (`application/zip`, 2.0 KB): `/ws/.xum/attachments/notes.zip`"))
        let sent = try #require(server.bodies("workspace/sendMessage").first)
        #expect(sent["message"]?.string == message)
        #expect(sent["options"]?["fileParts"] == .array([png.json]))
        #expect(sent["options"]?["queueDispatchMode"] == nil)
        server.finishSend()
    }

    @Test func onlyAfterTurnSendsADispatchMode() async throws {
        let server = FakeServer()
        let s = store(server)
        try await s.send("later", options: ["model": "m", "agentId": "exec"], dispatch: .turnEnd)
        await settle()
        let sent = try #require(server.bodies("workspace/sendMessage").first)
        #expect(sent["options"]?["queueDispatchMode"] == "turn-end")
        #expect(sent["options"]?["fileParts"] == nil)
        server.finishSend()
    }

    @Test func providerTypesFollowTheWebRules() {
        #expect(AttachmentRules.providerMediaType(mediaType: "IMAGE/PNG; charset=x", filename: "x") == "image/png")
        #expect(AttachmentRules.providerMediaType(mediaType: nil, filename: "Scan.PDF") == "application/pdf")
        #expect(AttachmentRules.providerMediaType(mediaType: "", filename: "photo.heic") == nil)
        #expect(AttachmentRules.providerMediaType(mediaType: "application/zip", filename: "a.png") == nil)
        #expect(AttachmentRules.providerMediaType(mediaType: "text/plain", filename: "notes.txt") == nil)
    }

    @Test func stagingRefusesFilesOverTheLimit() async throws {
        let noCall: RPCCall = { procedure, _ in Issue.record("called \(procedure)"); return .null }
        await #expect(throws: AttachmentRules.Failure.tooLargeToStage) {
            try await AttachmentRules.pendingKind(noCall, data: Data(count: AttachmentRules.maxStagedBytes + 1))
        }
        let small = try await AttachmentRules.pendingKind(noCall, data: Data("hi".utf8))
        let ok = AttachmentRules.stageRequest(workspaceId: "ws", kind: small, filename: "a.txt", mediaType: "text/plain")
        #expect(ok == ["workspaceId": "ws", "filename": "a.txt", "mediaType": "text/plain", "sizeBytes": 2, "dataBase64": "aGk="])
    }

    /// A large file uploads in order under the first chunk's id. The draft holds only that id, so it
    /// stays under the server's draft limit, and staging names the upload.
    @Test func aLargeFileUploadsInChunksAndStagesByItsUploadId() async throws {
        let data = Data((0..<(AttachmentRules.maxInlineStagedBytes + 5)).map { UInt8(truncatingIfNeeded: $0 % 251) })
        var received = Data()
        var ids: [String?] = []
        let kind = try await AttachmentRules.pendingKind({ procedure, body in
            #expect(procedure == "workspace/uploadAttachmentChunk")
            #expect(body?["offset"]?.int == received.count)
            ids.append(body?["uploadId"]?.string)
            received.append(try #require(body?["dataBase64"]?.string.flatMap { Data(base64Encoded: $0) }))
            return ["success": true, "data": ["uploadId": "up-1"]]
        }, data: data)
        #expect(received == data)
        #expect(ids.first == .some(nil) && ids.dropFirst().allSatisfy { $0 == "up-1" } && ids.count > 1)
        let saved = DraftAttachment(kind: kind, mediaType: "application/zip", filename: "a.zip")
        let restored = try #require(DraftAttachment(json: saved.json))
        #expect(restored == saved && restored.isPendingFile)
        let request = AttachmentRules.stageRequest(workspaceId: "ws", kind: restored.kind, filename: "a.zip", mediaType: nil)
        #expect(request == ["workspaceId": "ws", "filename": "a.zip", "mediaType": .null, "sizeBytes": .number(Double(data.count)), "uploadId": "up-1"])
    }

    @Test func aLargeImageIsScaledToTheWebLimit() throws {
        let side = 2400
        let ctx = try #require(CGContext(data: nil, width: side, height: side / 2, bitsPerComponent: 8, bytesPerRow: 0,
                                         space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let image = try #require(ctx.makeImage())
        let data = NSMutableData()
        let dest = try #require(CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil))
        CGImageDestinationAddImage(dest, image, nil)
        #expect(CGImageDestinationFinalize(dest))
        let a = try AttachmentRules.providerAttachment(data: data as Data, mediaType: "image/png", filename: "wide.png")
        #expect(a.mediaType == "image/png")
        #expect(a.resizeInfo == ["originalWidth": 2400, "originalHeight": 1200, "newWidth": 2000, "newHeight": 1000])
        guard case .provider(let url) = a.kind else { Issue.record("not inline"); return }
        #expect(url.hasPrefix("data:image/png;base64,"))
    }

    @Test func aStagedNoticeRoundTrips() {
        let staged = DraftAttachment(kind: .staged(stagedPath: "/p/a b.txt", sizeBytes: 5 * 1024 * 1024),
                                     mediaType: "text/plain", filename: "a b.txt")
        let message = StagedAttachmentNotice.append("hello", [staged])
        let parsed = StagedAttachmentNotice.parse(message)
        #expect(parsed.text == "hello")
        #expect(parsed.attachments.map(\.kind) == [staged.kind])
        #expect(parsed.attachments.first?.filename == "a b.txt")
        // A notice-shaped block without the web's notice text stays text.
        let fake = "x\n<attached-files>\n- `a` (`b`, 1 B): `/c`\n</attached-files>"
        #expect(StagedAttachmentNotice.parse(fake).text == fake)
    }
}
