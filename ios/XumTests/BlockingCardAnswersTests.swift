import Foundation
import Testing
@testable import Xum

@MainActor
struct BlockingCardAnswersTests {
    private func store(_ server: FakeServer, gate: ReplyGate, held: String) -> ChatStore {
        server.answers["workspace/setAutoRetryEnabled"] = ["success": true, "data": ["previousEnabled": true]]
        server.answers["workspace/resumeStream"] = ["success": true, "data": ["started": true]]
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { p, b in
                              let reply = try await server.call(p, b)
                              if p == held { await gate.pass() }
                              return reply
                          })
        s.apply(["type": "caught-up"])
        return s
    }

    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    private let approvalEvent: JSONValue = ["type": "bash-sandbox-approval", "toolCallId": "b1", "pending": true, "script": "ls", "reason": "r"]

    private func messageQuestionRow() -> JSONValue {
        let tool: JSONValue = [
            "type": "dynamic-tool", "toolCallId": "q1", "toolName": "ask_user_question", "state": "output-available",
            "input": ["questions": [["question": "Which?", "header": "H", "options": [["label": "A"], ["label": "B"]]]]],
            "output": ["ui_only": ["ask_user_question": ["answerDelivery": "message"]]],
        ]
        return ["id": "a1", "role": "assistant", "parts": [tool], "metadata": ["historySequence": 1]]
    }

    @Test func anApprovalTakesOneAnswerAndAStaleReplayDoesNotReopenIt() async throws {
        let server = FakeServer()
        let gate = ReplyGate()
        gate.holding = true
        let s = store(server, gate: gate, held: "workspace/answerSandboxApproval")
        s.apply(approvalEvent)
        let approval = try #require(s.openApproval)
        let deny = Task { try await s.answerSandbox(approval, approved: false) }
        await settle()
        // The card was remounted with fresh state and the opposite choice was tapped.
        let allow = Task { try await s.answerSandbox(approval, approved: true) }
        await settle()
        gate.release()
        _ = try? await deny.value
        _ = try? await allow.value
        #expect(server.bodies("workspace/answerSandboxApproval").map { $0["approved"]?.bool } == [false])
        s.beginReplay()
        s.apply(approvalEvent)
        s.apply(["type": "caught-up"])
        #expect(s.openApproval == nil)
    }

    @Test func aBlockingQuestionTakesOneSubmitWhileTheFirstIsInFlight() async {
        let server = FakeServer()
        let gate = ReplyGate()
        gate.holding = true
        let s = store(server, gate: gate, held: "workspace/answerAskUserQuestion")
        let first = Task { try await s.answer(toolCallId: "q1", answers: ["Which?": "A"], options: [:]) }
        await settle()
        let second = Task { try await s.answer(toolCallId: "q1", answers: ["Which?": "B"], options: [:]) }
        await settle()
        gate.release()
        _ = try? await first.value
        _ = try? await second.value
        #expect(server.bodies("workspace/answerAskUserQuestion").count == 1)
        #expect(s.lastError == nil)
    }

    @Test func aReplayDoesNotBringBackAQuestionWhoseAnswerIsOnItsWay() async throws {
        let server = FakeServer()
        let s = store(server, gate: ReplyGate(), held: "")
        s.apply(messageQuestionRow())
        let q = try #require(s.pendingQuestion)
        #expect(q.answerByMessage)
        let answering = Task { try await s.answer(q, answers: QuestionAnswers(answers: ["Which?": "A"]), options: [:]) }
        await settle()
        #expect(s.pendingQuestion == nil)
        // The stream drops while the answer is unserved: the replay has no answer row yet.
        s.beginReplay()
        s.apply(messageQuestionRow())
        s.apply(["type": "caught-up"])
        #expect(s.pendingQuestion == nil)
        server.finishSend()
        _ = try? await answering.value
    }
}
