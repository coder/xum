import Foundation
import Testing
@testable import Xum

@MainActor
struct FirstSendTests {
    /// A first send whose connection dropped while the server ran the turn is not handed back.
    @Test func aCutConnectionAfterTheServerTookItIsNotReportedAsUnsent() async throws {
        var calls: [String] = []
        var sentId: String?
        let result = await FirstSend.run({ procedure, body in
            calls.append(procedure)
            switch procedure {
            case "workspace/sendMessage":
                sentId = body?["options"]?["sendId"]?.string
                throw APIError.transport("The network connection was lost.")
            case "workspace/getSendStatus":
                let ids = body?["sendIds"]?.array?.compactMap(\.string) ?? []
                return ["success": true, "data": ["receiverId": "r1", "statuses": .array(ids.map { ["sendId": .string($0), "status": "accepted"] })]]
            default:
                return ["revision": 1, "text": "", "attachments": []]
            }
        }, workspaceId: "ws", message: "hello", options: [:])
        #expect(result == nil)
        #expect(sentId != nil)
    }

    /// A refused first send comes back to the chat, which restores it through its own draft:
    /// nothing else writes that draft meanwhile, so neither the message nor a follow-up is lost.
    @Test func aRefusedFirstSendIsHandedBackWithoutWritingTheDraft() async throws {
        var calls: [String] = []
        let result = await FirstSend.run({ procedure, _ in
            calls.append(procedure)
            if procedure == "workspace/sendMessage" { throw APIError.rejected("Model not available") }
            return ["revision": 1, "text": "", "attachments": []]
        }, workspaceId: "ws", message: "hello", options: [:])
        #expect(result?.reason == "Model not available")
        #expect(result?.text == "hello")
        #expect(!calls.contains { $0.hasPrefix("drafts/") })
    }
}

extension FirstSendTests {
    @Test(arguments: ["not-accepted", nil]) func aCutConnectionIsHandedBackWhenTheServerDoesNotHoldIt(status: String?) async throws {
        let result = await FirstSend.run({ procedure, body in
            switch procedure {
            case "workspace/sendMessage": throw APIError.transport("The network connection was lost.")
            case "workspace/getSendStatus":
                // nil: the server stays unreachable.
                guard let status else { throw APIError.transport("offline") }
                let ids = body?["sendIds"]?.array?.compactMap(\.string) ?? []
                return ["success": true, "data": ["receiverId": "r1", "statuses": .array(ids.map { ["sendId": .string($0), "status": .string(status)] })]]
            default: return .null
            }
        }, workspaceId: "ws", message: "hello", options: [:], lookupDelay: { _ in .milliseconds(1) })
        #expect(result?.text == "hello")
    }
}

extension FirstSendTests {
    /// Text set before the draft loads goes after the stored draft once, also when it has
    /// several paragraphs or the stored draft is where it started.
    @Test(arguments: [
        ("one\n\ntwo", "one\n\ntwo", "one\n\ntwo"),
        ("first", "first\n\nmore", "first\n\nmore"),
        ("theirs", "mine", "theirs\n\nmine"),
    ]) func textSetBeforeTheDraftLoadsIsNotDoubled(remote: String, local: String, expected: String) {
        let d = ComposerDraft(workspaceId: "ws", call: { _, _ in .null })
        d.setText(local)
        d.applyEvent(["type": "snapshot", "drafts": [[
            "scope": ["kind": "workspace", "workspaceId": "ws"], "text": .string(remote), "attachments": [], "revision": 1,
            "pendingSends": [],
        ]]])
        #expect(d.text == expected)
    }
}
