import Foundation
import Testing
@testable import Xum

@MainActor
struct PlanAndCommandsTests {
    private func store(_ server: FakeServer, gate: ReplyGate = ReplyGate(), held: String = "") -> ChatStore {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { p, b in
                              let reply = try await server.call(p, b)
                              if p == held { await gate.pass() }
                              return reply
                          })
        return s
    }

    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    private let planRow: JSONValue = [
        "id": "a1", "role": "assistant", "metadata": ["historySequence": 1],
        "parts": [[
            "type": "dynamic-tool", "toolCallId": "p1", "toolName": "propose_plan", "state": "output-available",
            "input": ["plan": "# Ship it\n\n1. One\n"], "output": ["success": true, "planPath": "/x/plan.md"],
        ]],
    ]
    private let implementRow: JSONValue = [
        "id": "u2", "role": "user", "metadata": ["historySequence": 2], "parts": [["type": "text", "text": "Implement the plan"]],
    ]

    private func planStore(_ server: FakeServer) throws -> (ChatStore, ToolCall) {
        let s = store(server)
        s.apply(planRow)
        s.apply(["type": "caught-up"])
        let plan = try #require(s.messages.last?.tools.first)
        #expect(s.latestPlanToolId == plan.id)
        return (s, plan)
    }

    @Test func aPlanIsImplementedOnceEvenWhenAskedAgainWhileItsMessageIsOnItsWay() async throws {
        let server = FakeServer()
        let (s, plan) = try planStore(server)
        let first = Task { try await s.implement(plan: plan, planFile: nil, options: [:]) }
        await settle()
        // The chat was left and reopened: a new view asks again.
        let second = Task { try await s.implement(plan: plan, planFile: nil, options: [:]) }
        await settle()
        server.finishSend()
        _ = try? await first.value
        _ = try? await second.value
        #expect(server.bodies("workspace/sendMessage").count == 1)
    }

    @Test func aCutReplyOfAnImplementTheServerTookIsNoError() async throws {
        let server = FakeServer()
        server.sendReply = .failure(URLError(.networkConnectionLost))
        let (s, plan) = try planStore(server)
        let implementing = Task { try await s.implement(plan: plan, planFile: nil, options: [:]) }
        await settle()
        // The network changes: the stream drops with the turn-long request.
        s.beginReplay()
        server.finishSend()
        _ = try? await implementing.value
        s.apply(planRow)
        s.apply(implementRow)
        s.apply(["type": "caught-up"])
        #expect(s.lastError == nil)
    }

    @Test func aRefusedImplementIsReportedOnceTheReplayShowsNoMessage() async throws {
        let server = FakeServer()
        server.sendReply = .failure(URLError(.networkConnectionLost))
        let (s, plan) = try planStore(server)
        let implementing = Task { try await s.implement(plan: plan, planFile: nil, options: [:]) }
        await settle()
        s.beginReplay()
        server.finishSend()
        _ = try? await implementing.value
        s.apply(planRow)
        s.apply(["type": "caught-up"])
        #expect(s.lastError?.hasPrefix("Could not start the plan") == true)
    }

    @Test func aSecondCompactWhileTheFirstStartsSendsNothing() async {
        let server = FakeServer()
        let gate = ReplyGate()
        gate.holding = true
        let s = store(server, gate: gate, held: "config/getConfig")
        s.apply(["type": "caught-up"])
        let first = Task { await s.compact(maxOutputTokens: nil, model: nil, continueMessage: nil, typed: "/compact", attachments: [], options: [:]) }
        await settle()
        let second = Task { await s.compact(maxOutputTokens: nil, model: nil, continueMessage: nil, typed: "/compact", attachments: [], options: [:]) }
        await settle()
        gate.release()
        await settle()
        server.finishSend()
        await first.value
        await second.value
        #expect(server.bodies("workspace/sendMessage").count == 1)
    }

    @Test func textTypedWhileCompactStartsIsKept() async {
        let server = FakeServer()
        let gate = ReplyGate()
        gate.holding = true
        let s = store(server, gate: gate, held: "config/getConfig")
        s.apply(["type": "caught-up"])
        s.draft.setText("/compact")
        let compacting = Task { await s.compact(maxOutputTokens: nil, model: nil, continueMessage: nil, typed: "/compact", attachments: [], options: [:]) }
        await settle()
        s.draft.setText("next question")
        gate.release()
        await settle()
        #expect(s.draft.text == "next question")
        server.finishSend()
        await compacting.value
    }

    @Test func planStartHereWaitsForTheReplay() async throws {
        let server = FakeServer()
        let (s, plan) = try planStore(server)
        s.beginReplay()
        await #expect(throws: (any Error).self) { try await s.startHere(plan: plan, planFile: nil) }
        #expect(server.bodies("workspace/replaceChatHistory").isEmpty)
    }
}
