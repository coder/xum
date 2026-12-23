import Foundation
import Testing
@testable import Xum

/// Bash-only mode (#3927): `xum tool` calls have no part in the message. The server sends each as a
/// `bridge-call` event that names its bash call, and the app dropped them, so a question asked
/// that way had no card.
@MainActor
struct BridgedCallsTests {
    private func store(_ server: FakeServer = FakeServer()) -> ChatStore {
        ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                  call: { p, b in try await server.call(p, b) })
    }

    private func bashRow(_ id: String = "a1", bash: String = "b1", sequence: Int = 1) -> JSONValue {
        let tool: JSONValue = ["type": "dynamic-tool", "toolCallId": .string(bash), "toolName": "bash", "state": "output-available",
                               "input": ["command": "xum tool ..."], "output": ["success": true, "output": "", "exitCode": 0]]
        return ["id": .string(id), "role": "assistant", "parts": [tool],
                "metadata": ["historySequence": .number(Double(sequence)), "toolMode": "bashOnly"]]
    }

    private func call(_ tool: String, _ input: JSONValue, id: String = "xumtool-1", message: String = "a1", bash: String = "b1",
                      ts: Double = 1, result: JSONValue = ["output": [:], "ui_only": .null, "ok": true, "ts": 2]) -> JSONValue {
        ["callId": .string(id), "messageId": .string(message), "parentToolCallId": .string(bash), "toolName": .string(tool),
         "input": input, "ts": .number(ts), "processId": .null, "work": .null, "result": result]
    }

    private func question(_ text: String = "Which?", id: String = "xumtool-1", message: String = "a1") -> JSONValue {
        call("ask_user_question", ["questions": [["question": .string(text), "header": "H", "multiSelect": false,
                                                  "options": [["label": "A", "description": "a"], ["label": "B", "description": "b"]]]]],
             id: id, message: message,
             result: ["output": ["summary": "Questions shown to the user."], "ui_only": ["ask_user_question": ["answers": [:], "answerDelivery": "message"]],
                      "ok": true, "ts": 2])
    }

    private func event(_ call: JSONValue, replay: Bool = false) -> JSONValue {
        ["type": "bridge-call", "workspaceId": "ws", "call": call, "replay": .bool(replay)]
    }

    @Test func aReplayedQuestionIsOpenWhicheverComesFirst() {
        for events in [[bashRow(), event(question(), replay: true)], [event(question(), replay: true), bashRow()]] {
            let s = store()
            events.forEach(s.apply)
            s.apply(["type": "caught-up"])
            #expect(s.pendingQuestion?.toolCallId == "xumtool-1")
            #expect(s.pendingQuestion?.questions.first?.options.map(\.label) == ["A", "B"])
        }
    }

    @Test func aLiveQuestionOpensOnceItsCallEndsAndUpdatesItsReaders() async {
        let s = store()
        s.apply(bashRow())
        s.apply(["type": "caught-up"])
        let version = s.structureVersion
        s.apply(event(question().setting("result", .null)))
        #expect(s.pendingQuestion == nil)
        s.apply(event(question()))
        #expect(s.pendingQuestion != nil)
        #expect(s.structureVersion > version)
        // The Inbox and the notifications read the same replay.
        #expect(WorkspaceListStore.observation(s).attention == .question("Which?"))
    }

    @Test func anAnswerNamesTheBridgedCallAndClosesIt() async throws {
        let server = FakeServer()
        let s = store(server)
        s.apply(bashRow())
        s.apply(event(question(), replay: true))
        s.apply(["type": "caught-up"])
        let q = try #require(s.pendingQuestion)
        let answers = QuestionAnswers(answers: ["Which?": "B"], selections: [.init(optionNumbers: [2], otherText: "")])
        let answering = Task { try await s.answer(q, answers: answers, options: [:]) }
        while server.bodies("workspace/sendMessage").isEmpty { await Task.yield() }
        server.finishSend()
        try await answering.value
        #expect(s.pendingQuestion == nil)
        let sent = try #require(server.bodies("workspace/sendMessage").first)
        #expect(sent["options"]?["muxMetadata"]?["askUserQuestionAnswer"]?["toolCallId"]?.string == "xumtool-1")
        #expect(sent["message"]?.string?.contains("(tool call xumtool-1)") == true)
    }

    /// A reconnect keeps the transcript on screen, its question included, until the replay is in.
    @Test func aReconnectKeepsTheQuestionAndAnAnswerRowClosesIt() {
        let s = store()
        s.apply(bashRow())
        s.apply(event(question(), replay: true))
        s.apply(["type": "caught-up"])
        s.beginReplay()
        #expect(s.pendingQuestion != nil)
        s.apply(bashRow())
        s.apply(["id": "u1", "role": "user", "parts": [["type": "text", "text": "The user answered"]],
                 "metadata": ["historySequence": 2, "muxMetadata": ["type": "normal", "askUserQuestionAnswer": ["toolCallId": "xumtool-1", "answers": ["Which?": "A"]]]]])
        s.apply(event(question(), replay: true))
        s.apply(["type": "caught-up"])
        #expect(s.pendingQuestion == nil)
    }

    @Test func aQuestionWithoutItsBashCallIsNotShown() {
        let s = store()
        s.apply(bashRow())
        s.apply(event(question(message: "gone"), replay: true))
        s.apply(["type": "caught-up"])
        #expect(s.pendingQuestion == nil)
    }

    @Test func theTodoLineShowsTheLatestBridgedList() {
        func todos(_ text: String, id: String, ts: Double) -> JSONValue {
            event(call("todo_write", ["todos": [["content": .string(text), "status": "in_progress"]]], id: id, ts: ts))
        }
        let s = store()
        s.apply(bashRow())
        s.apply(["type": "caught-up"])
        s.apply(todos("second", id: "xumtool-2", ts: 20))
        s.apply(todos("first", id: "xumtool-1", ts: 10))
        #expect(s.todos.map(\.content) == ["second"])
        #expect(s.lineTodos.map(\.content) == ["second"])
        s.apply(event(call("todo_write", ["todos": [["content": "bad"]]], id: "xumtool-3", ts: 30, result: ["output": ["error": "x"], "ui_only": .null, "ok": false, "ts": 31])))
        #expect(s.todos.map(\.content) == ["second"])
    }

    @Test func anOlderPageBringsItsQuestions() async {
        let server = FakeServer()
        server.answers["workspace/history/loadMore"] = ["messages": [bashRow("old", bash: "b0", sequence: 1)], "hasOlder": false,
                                                        "bridgeCalls": [question("Older?", id: "xumtool-0", message: "old").setting("parentToolCallId", "b0")]]
        let s = store(server)
        s.apply(bashRow(sequence: 5))
        s.apply(["type": "caught-up", "hasOlderHistory": true])
        await s.loadOlder()
        #expect(s.pendingQuestion?.questions.first?.question == "Older?")
    }
}
