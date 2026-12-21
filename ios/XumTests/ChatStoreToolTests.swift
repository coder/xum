import Foundation
import Testing
@testable import Xum

@MainActor
struct ChatStoreToolTests {
    private func store() -> ChatStore {
        ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"))
    }

    private func tool(_ id: String, state: String, at ms: Double, extra: [String: JSONValue] = [:]) -> JSONValue {
        var p: [String: JSONValue] = ["type": "dynamic-tool", "toolCallId": .string(id), "toolName": "bash",
                                      "input": [:], "state": .string(state), "timestamp": .number(ms)]
        p.merge(extra) { $1 }
        return .object(p)
    }

    private func tools(_ parts: [ChatPart]) -> [ToolCall] {
        parts.compactMap { if case .tool(let t) = $0 { t } else { nil } }
    }

    @Test func adjacentPersistedReasoningPartsJoinWithoutSeparators() {
        let parts = ChatReplay.parseTimedParts([
            ["type": "reasoning", "text": "I'm checking whether the"],
            ["type": "reasoning", "text": " 13:28 archive still"],
            ["type": "reasoning", "text": " matches"],
            tool("a", state: "output-available", at: 1000, extra: ["output": ["success": true]]),
            ["type": "reasoning", "text": "Next"],
        ], messageId: "m").parts
        let reasoning = parts.compactMap { if case .reasoning(_, let t) = $0 { t } else { nil } }
        #expect(reasoning == ["I'm checking whether the 13:28 archive still matches", "Next"])
    }

    @Test func redactedToolsAreFinished() {
        let t = tools(ChatReplay.parseTimedParts([
            tool("a", state: "output-redacted", at: 1000),
            tool("b", state: "output-redacted", at: 2000, extra: ["failed": true]),
        ], messageId: "m").parts)
        #expect(t.map(\.state) == [.done, .failed])
    }

    @Test func mcpErrorResultsAreFailed() {
        let marker: JSONValue = ["type": "content", "value": [["type": "text", "text": "[Tool reported an error]"]]]
        let t = tools(ChatReplay.parseTimedParts([
            tool("a", state: "output-available", at: 1000, extra: ["output": ["content": [], "isError": true]]),
            tool("b", state: "output-available", at: 2000, extra: ["output": marker]),
            tool("c", state: "output-available", at: 3000, extra: ["output": ["content": [], "isError": false]]),
        ], messageId: "m").parts)
        #expect(t.map(\.state) == [.failed, .failed, .done])
    }

    @Test func persistedToolEndsWhenTheNextCallWasEmitted() {
        let t = tools(ChatReplay.parseTimedParts([
            tool("a", state: "output-available", at: 1000, extra: ["executionStartedAt": 4000, "output": ["success": true]]),
            tool("b", state: "output-available", at: 9000, extra: ["output": ["success": true]]),
        ], messageId: "m").parts)
        #expect(t[0].duration == 5)
        // The last call has no later call, so its end time and duration are unknown.
        #expect(t[1].duration == nil)
    }

    private static let attachFileResult: JSONValue = .object([
        "type": .string("content"),
        "value": .array([
            .object(["type": .string("text"), "text": .string("[Attachment prepared: shot.png]")]),
            .object(["type": .string("media"), "data": .string("aGVsbG8="),
                     "mediaType": .string("image/png"), "filename": .string("shot.png")]),
        ]),
    ])

    @Test func onlyDisplayedReplaysRetainAttachmentPayloads() throws {
        let part = tool("a", state: "output-available", at: 1000, extra: ["toolName": .string("attach_file"), "output": Self.attachFileResult])
        let row: JSONValue = ["id": "m", "role": "assistant", "parts": [part]]
        let replay = ChatReplay()
        replay.applyEvent(row)
        let background = try #require(replay.messages.first?.tools.first)
        #expect(background.output == nil && background.attachmentCards.isEmpty)
        let chat = store()
        chat.apply(row)
        #expect(chat.messages.first?.tools.first?.attachmentCards ==
                [.image(dataUrl: "data:image/png;base64,aGVsbG8=", mediaType: "image/png", filename: "shot.png")])
    }

    /// #3843: after a model switch the context meter follows the running turn, as the web's does.
    @Test func contextMeterFollowsTheRunningTurnThenTheSelectedModel() {
        let s = store()
        s.apply(["type": "stream-start", "messageId": "a", "model": "astra", "startTime": 0, "historySequence": 1])
        s.apply(["type": "stream-end", "messageId": "a", "metadata": ["model": "astra"]])
        #expect(s.contextModel(selected: "opus") == "opus")
        #expect(s.contextModel(selected: nil) == "astra")
        s.apply(["type": "stream-start", "messageId": "b", "model": "opus", "startTime": 0, "historySequence": 2])
        #expect(s.contextModel(selected: "sonnet") == "opus")
    }

    @Test func liveToolEndCarriesAttachmentCards() {
        let s = store()
        s.apply(["type": "stream-start", "messageId": "m", "model": "x", "startTime": 0, "historySequence": 1])
        s.apply(["type": "tool-call-start", "messageId": "m", "toolCallId": "a", "toolName": "attach_file", "args": [:], "timestamp": 1000])
        #expect(s.messages.first?.tools.first?.attachmentCards.isEmpty == true)
        s.apply(["type": "tool-call-end", "messageId": "m", "toolCallId": "a", "result": Self.attachFileResult, "timestamp": 2000])
        #expect(s.messages.first?.tools.first?.attachmentCards ==
                [.image(dataUrl: "data:image/png;base64,aGVsbG8=", mediaType: "image/png", filename: "shot.png")])
    }

    @Test func liveTimerStartsAtExecution() {
        let s = store()
        s.apply(["type": "stream-start", "messageId": "m", "model": "x", "startTime": 0, "historySequence": 1])
        s.apply(["type": "tool-call-start", "messageId": "m", "toolCallId": "a", "toolName": "bash", "args": [:], "timestamp": 1000])
        #expect(s.messages.first?.tools.first?.startedAt == nil)
        s.apply(["type": "tool-call-execution-start", "messageId": "m", "toolCallId": "a", "timestamp": 6000])
        #expect(s.messages.first?.tools.first?.startedAt == Date(timeIntervalSince1970: 6))
    }

    @Test func abortInterruptsRunningToolsAndKeepsFinishedOnes() {
        let s = store()
        s.apply(["type": "stream-start", "messageId": "m", "model": "x", "startTime": 0, "historySequence": 1])
        s.apply(["type": "tool-call-start", "messageId": "m", "toolCallId": "a", "toolName": "bash", "args": [:], "timestamp": 1000])
        s.apply(["type": "tool-call-end", "messageId": "m", "toolCallId": "a", "toolName": "bash", "result": ["success": true], "timestamp": 2000])
        s.apply(["type": "tool-call-start", "messageId": "m", "toolCallId": "b", "toolName": "bash", "args": [:], "timestamp": 3000])
        s.apply(["type": "stream-abort", "messageId": "m"])
        #expect(s.messages.first?.tools.map(\.state) == [.done, .interrupted])
    }

    private func question(_ id: String, byMessage: Bool) -> JSONValue {
        var p: [String: JSONValue] = ["type": "dynamic-tool", "toolCallId": .string(id), "toolName": "ask_user_question",
                                      "input": ["questions": [["question": "Pick", "options": [["label": "A"]]]]]]
        if byMessage {
            p["state"] = "output-available"
            p["output"] = ["ui_only": ["ask_user_question": ["answerDelivery": "message"]]]
        } else {
            p["state"] = "input-available"
        }
        return .object(p)
    }

    private func row(_ id: String, role: String, seq: Int, parts: [JSONValue]) -> JSONValue {
        ["type": "message", "id": .string(id), "role": .string(role), "parts": .array(parts),
         "metadata": ["historySequence": .number(Double(seq))]]
    }

    @Test func answeringOneMessageQuestionMovesToTheNextOpenOne() {
        let s = store()
        s.apply(row("q", role: "assistant", seq: 1, parts: [question("older", byMessage: true), question("newer", byMessage: true)]))
        s.apply(row("a", role: "user", seq: 2, parts: [["type": "text", "text": "answer"]]))
        s.apply(["type": "caught-up", "historyReplayStatus": "complete"])
        #expect(s.pendingQuestion?.toolCallId == "newer")
        // The answer row for "newer", as the server stores it.
        s.apply(["type": "message", "id": "a2", "role": "user", "parts": [["type": "text", "text": "x"]],
                 "metadata": ["historySequence": 3, "muxMetadata": ["type": "normal", "askUserQuestionAnswer": ["toolCallId": "newer", "answers": [:]]]]])
        #expect(s.pendingQuestion?.toolCallId == "older")
        // Another client truncates history to before that answer: "newer" is open again.
        s.apply(["type": "delete", "historySequences": [3]])
        #expect(s.pendingQuestion?.toolCallId == "newer")
    }

    @Test func questionWaitsForTheReplayToFinish() {
        let s = store()
        s.apply(row("q", role: "assistant", seq: 1, parts: [question("ask", byMessage: true)]))
        #expect(s.pendingQuestion == nil)
        s.apply(["type": "caught-up", "historyReplayStatus": "complete"])
        #expect(s.pendingQuestion?.toolCallId == "ask")
    }

    @Test(arguments: [(true, true), (false, false)])
    func unrelatedUserRowEndsOnlyBlockingQuestions(byMessage: Bool, stillOpen: Bool) {
        let s = store()
        s.apply(row("q", role: "assistant", seq: 1, parts: [question("ask", byMessage: byMessage)]))
        s.apply(row("u", role: "user", seq: 2, parts: [["type": "text", "text": "unrelated"]]))
        s.apply(["type": "caught-up", "historyReplayStatus": "complete"])
        #expect((s.pendingQuestion != nil) == stillOpen)
    }
}

@MainActor
struct SandboxApprovalTests {
    @Test func pendingApprovalShowsUntilAnsweredOrEnded() {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"))
        s.apply(["type": "bash-sandbox-approval", "toolCallId": "a", "script": "curl x", "reason": "network", "pending": true, "timestamp": 1])
        #expect(s.sandboxApprovals.map(\.toolCallId) == ["a"])
        s.apply(["type": "bash-sandbox-approval", "toolCallId": "a", "script": "curl x", "reason": "network", "pending": false, "timestamp": 2])
        #expect(s.sandboxApprovals.isEmpty)
        s.apply(["type": "bash-sandbox-approval", "toolCallId": "b", "script": "ls", "reason": "r", "pending": true, "timestamp": 3])
        s.apply(["type": "tool-call-end", "messageId": "m", "toolCallId": "b", "result": [:], "timestamp": 4])
        #expect(s.sandboxApprovals.isEmpty)
    }
}

struct ChangesParserTests {
    @Test func pathsWithTabsNewlinesAndRenamesSurvive() {
        let out = "BASE f7da711ca4\u{0}3\t1\tsrc/a.ts\u{0}2\t0\t\u{0}old name.ts\u{0}new\tname.ts\u{0}-\t-\tlogo.png\u{0}UNTRACKED\u{0}1\u{0}tab\tnl\nname.txt\u{0}"
        let (base, files) = WorkspaceInfoStore.parseChanges(out)
        #expect(base == "f7da711c")
        #expect(files.map(\.path) == ["src/a.ts", "new\tname.ts", "logo.png", "tab\tnl\nname.txt"])
        #expect(files.map(\.added) == [3, 2, 0, 1])
        #expect(files.map(\.untracked) == [false, false, false, true])
    }
}

extension ChangesParserTests {
    @Test func aFileInBothTheStagedAndWorkingTreeDiffsIsListedOnce() {
        let out = "BASE f7da711ca4\u{0}1\t0\ta.txt\u{0}2\t1\ta.txt\u{0}1\t1\tb.txt\u{0}UNTRACKED\u{0}"
        let files = WorkspaceInfoStore.parseChanges(out).files
        #expect(files.map(\.path) == ["a.txt", "b.txt"])
        #expect(files.map(\.added) == [1, 1])
    }
}

struct APIResultErrorTests {
    @Test(arguments: [
        (JSONValue.string("nope"), "nope"),
        (JSONValue.object(["type": "invalid", "message": "Bad input"]), "Bad input"),
        (JSONValue.object(["type": "unknown", "raw": "Workspace not found"]), "Workspace not found"),
        (JSONValue.object(["type": "api_key_not_found", "provider": "anthropic"]), "api key not found: anthropic"),
    ] as [(JSONValue, String)])
    func readsStringOrObjectErrors(error: JSONValue, message: String) {
        #expect(APIClient.resultError(error) == message)
    }
}

struct ModelCatalogTests {
    @Test func offersConfiguredProvidersAndTheirOwnModels() {
        let providers: JSONValue = [
            "anthropic": ["isConfigured": false, "isEnabled": true],
            "openai": ["isConfigured": true, "isEnabled": false],
            "omlx": ["isConfigured": true, "isEnabled": true, "models": ["GLM-5.3-Flash", ["id": "qwen-small"]]],
            "google": ["isConfigured": true, "isEnabled": true],
        ]
        let google = ModelName.builtIn.filter { $0.hasPrefix("google:") }
        #expect(google.contains("google:gemini-3.1-pro-preview"))
        #expect(ModelName.catalog(providers: providers) == google + ["omlx:GLM-5.3-Flash", "omlx:qwen-small"])
    }

    @Test func gatewayOffersEveryBuiltIn() {
        let providers: JSONValue = ["openrouter": ["isConfigured": true, "isEnabled": true]]
        #expect(ModelName.catalog(providers: providers) == ModelName.builtIn)
    }

    @Test func providerWithoutItsOwnListStillHasModels() {
        let providers: JSONValue = ["xai": ["isConfigured": true, "isEnabled": true]]
        #expect(ModelName.catalog(providers: providers) == ["xai:grok-4.7"])
    }
}

@MainActor
struct ReturnedInputTests {
    private func store() -> ChatStore {
        ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"))
    }

    @Test func restoreIsTakenOnceAndHeldInputsFollowTheServer() {
        let s = store()
        s.apply(["type": "restore-to-input", "workspaceId": "ws", "text": "follow up", "heldInputIds": ["h1"]])
        let r = s.takeRestoredInput()
        #expect(r?.text == "follow up")
        #expect(r?.heldInputIds == ["h1"])
        #expect(r?.textOnly == true)
        #expect(s.takeRestoredInput() == nil)
        s.apply(["type": "held-inputs-changed", "workspaceId": "ws", "heldInputs": [
            ["id": "h1", "reason": "interrupted", "displayText": "follow up", "attachmentCount": 0, "reviewCount": 0],
        ]])
        #expect(s.heldInputs.map(\.id) == ["h1"])
        s.apply(["type": "held-inputs-changed", "workspaceId": "ws", "heldInputs": []])
        #expect(s.heldInputs.isEmpty)
    }
}
