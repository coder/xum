import Foundation
import Testing
@testable import Xum

/// The demo end to end: the real app model, list and chat stores against `DemoServer`, with a
/// live transport that fails the test if anything reaches it.
@MainActor
struct DemoModeTests {
    private let model = "anthropic:claude-sonnet-5-5"

    private func enter() async throws -> (app: AppModel, seen: SeenRequests, secrets: MemorySecrets) {
        let seen = SeenRequests()
        let secrets = MemorySecrets()
        let app = AppModel(servers: demoStore(live: noNetwork(seen), secrets: secrets))
        #expect(!app.hasServers)
        app.enterDemo()
        await demoWait { app.servers.currentStatus?.isConnected == true && app.list?.loaded == true && app.modelsLoaded }
        return (app, seen, secrets)
    }

    private func open(_ app: AppModel, _ id: String) async throws -> ChatStore {
        app.open(id)
        app.visibleChatId = id
        let chat = try #require(app.chatStore(id))
        await demoWait { chat.caughtUp && chat.draft.loaded }
        return chat
    }

    /// Leaves the chat and opens it again. `caughtUp` stays true from the last replay until the
    /// new one sends its first event, so the wait is for one more replay to catch up.
    private func reopen(_ chat: ChatStore) async {
        let replays = chat.catchUps
        chat.stop()
        chat.start()
        await demoWait { chat.catchUps > replays }
    }

    @Test func enterListOpenSendReceiveAndExitWithoutTheNetwork() async throws {
        let (app, seen, secrets) = try await enter()
        #expect(app.servers.current?.isDemo == true)
        #expect(app.servers.current?.name == "Demo")
        #expect(app.servers.currentStatus?.isConnected == true)
        #expect(app.servers.current?.lastVersion == "v0.32.6")
        let list = try #require(app.list)
        #expect(list.error == nil)
        #expect(list.projects.map(\.name) == ["harbor-api", "tidepool-web", "lighthouse-docs"])
        #expect(list.workspaces.count == 6)
        #expect(list.activity.count == 6)
        #expect(app.defaultModel == model)
        #expect(app.composerModels.contains(model))

        let id = "4b1e9a70c2"
        let chat = try await open(app, id)
        #expect(chat.caughtUp && chat.connectionError == nil)
        #expect(chat.messages.map(\.role) == [.user, .assistant, .user, .assistant])

        chat.draft.setText("Run the tests")
        try await chat.send("Run the tests", model: model, agentId: "exec", thinking: .medium)
        #expect(chat.isStreaming)
        #expect(chat.draft.text.isEmpty)
        await demoWait { !chat.isStreaming && chat.messages.count == 6 && chat.draft.pendingSends.isEmpty }

        #expect(chat.messages.count == 6)
        #expect(chat.messages[4].role == .user)
        #expect(chat.messages[4].text == "Run the tests")
        let reply = try #require(chat.messages.last)
        #expect(reply.role == .assistant && !reply.isStreaming && !reply.isPartial && reply.failure == nil)
        #expect(reply.model == model)
        let kinds = reply.parts.map { part in
            switch part {
            case .reasoning: "reasoning"
            case .tool: "tool"
            case .text: "text"
            }
        }
        #expect(kinds == ["reasoning", "tool", "text"])
        let tool = try #require(reply.tools.first)
        #expect(tool.name == "bash" && tool.state == .done)
        #expect(tool.output?["output"]?.string?.contains("27 passed") == true)
        #expect(reply.text.contains("scripted agent") && reply.text.contains("| bookings | 12 | Passed |"))
        #expect(chat.draft.text.isEmpty && chat.draft.pendingSends.isEmpty)
        #expect(chat.notSent == nil && chat.lastError == nil && chat.lifecyclePhase == "idle")
        await demoWait { list.activity[id]?.streaming == false }
        #expect(list.activity[id]?.streaming == false)
        #expect(list.workspace(id)?.title == "Add rate limiting to the public API")

        app.exitDemo()
        #expect(!app.hasServers)
        #expect(app.list == nil)
        #expect(app.servers.currentID == nil)
        #expect(seen.all.isEmpty)
        #expect(secrets.items.isEmpty)

        // Coming back starts from the bundled data again.
        app.enterDemo()
        await demoWait { app.list?.loaded == true }
        let again = try await open(app, id)
        #expect(again.messages.count == 4)
        app.exitDemo()
        #expect(seen.all.isEmpty)
    }

    @Test func aQuestionHoldsTheTurnUntilItIsAnswered() async throws {
        let (app, seen, _) = try await enter()
        let chat = try await open(app, "9d03f6a1be")
        try await chat.send("Ask me a question before you start", model: model, agentId: "exec", thinking: .medium)
        await demoWait { chat.pendingQuestion != nil }
        let question = try #require(chat.pendingQuestion)
        #expect(chat.isStreaming)
        #expect(question.questions.first?.options.map(\.label) == ["In memory", "Shared cache"])

        try await chat.answer(toolCallId: question.toolCallId, answers: [question.questions[0].question: "Shared cache"], options: [:])
        await demoWait { !chat.isStreaming && chat.messages.count == 4 }
        let reply = try #require(chat.messages.last)
        #expect(reply.tools.first?.state == .done)
        #expect(reply.tools.first?.output?["ui_only"]?["ask_user_question"]?["answers"]?[question.questions[0].question]?.string == "Shared cache")
        #expect(reply.text.hasPrefix("Thanks."))
        #expect(chat.pendingQuestion == nil && chat.lastError == nil)
        app.exitDemo()
        #expect(seen.all.isEmpty)
    }

    /// workspace/setActiveTurnThinkingLevel: only a running demo turn accepts the nudge; the next
    /// send carries the pick either way (the setActiveTurnServiceTier sibling route).
    @Test func aThinkingNudgeIsAcceptedOnlyWhileATurnRuns() async throws {
        let (app, seen, _) = try await enter()
        let chat = try await open(app, "9d03f6a1be")
        try await chat.send("Ask me a question before you start", model: model, agentId: "exec", thinking: .medium)
        await demoWait { chat.pendingQuestion != nil }
        #expect(chat.isStreaming)
        let client = try #require(app.servers.currentClient)
        let running = try await client.call("workspace/setActiveTurnThinkingLevel",
                                            ["workspaceId": .string("9d03f6a1be"), "thinkingLevel": .string("high")])
        #expect(running["data"]?["accepted"]?.bool == true)

        let question = try #require(chat.pendingQuestion)
        try await chat.answer(toolCallId: question.toolCallId, answers: [question.questions[0].question: "Shared cache"], options: [:])
        await demoWait { !chat.isStreaming && chat.pendingQuestion == nil }
        let idle = try await client.call("workspace/setActiveTurnThinkingLevel",
                                         ["workspaceId": .string("9d03f6a1be"), "thinkingLevel": .string("low")])
        #expect(idle["data"]?["accepted"]?.bool == false)
        app.exitDemo()
        #expect(seen.all.isEmpty)
    }

    @Test func stopAbortsTheTurnAndKeepsWhatItProduced() async throws {
        let (app, seen, _) = try await enter()
        let chat = try await open(app, "9d03f6a1be")
        try await chat.send("One question, then stop", model: model, agentId: "exec", thinking: .medium)
        await demoWait { chat.pendingQuestion != nil }
        try await chat.interrupt()
        await demoWait { !chat.isStreaming && chat.lifecyclePhase == "interrupted" }
        #expect(!chat.isStreaming && !chat.interrupting)
        #expect(chat.lifecyclePhase == "interrupted" && chat.lastAbortReason == "user")
        #expect(chat.messages.count == 4)
        #expect(chat.messages.last?.isPartial == true)
        #expect(chat.messages.last?.isStreaming == false)

        // The chat opened again shows the same partial turn, and a new send still works.
        await reopen(chat)
        #expect(chat.messages.count == 4 && chat.messages.last?.isPartial == true)
        try await chat.send("Carry on", model: model, agentId: "exec", thinking: .medium)
        await demoWait { !chat.isStreaming && chat.messages.count == 6 && chat.draft.pendingSends.isEmpty }
        #expect(chat.messages.last?.isPartial == false)
        #expect(chat.messages.last?.text.isEmpty == false)
        app.exitDemo()
        #expect(seen.all.isEmpty)
    }

    /// A question left open by Stop can still be answered: the saved call is finished in history,
    /// so the card goes now and stays gone once the chat is opened again.
    @Test func aQuestionLeftByStopCanStillBeAnswered() async throws {
        let (app, seen, _) = try await enter()
        let chat = try await open(app, "9d03f6a1be")
        try await chat.send("One question, then stop", model: model, agentId: "exec", thinking: .medium)
        await demoWait { chat.pendingQuestion != nil }
        try await chat.interrupt()
        await demoWait { !chat.isStreaming && chat.lifecyclePhase == "interrupted" }
        let question = try #require(chat.pendingQuestion)
        try await chat.answer(toolCallId: question.toolCallId, answers: [question.questions[0].question: "Shared cache"], options: [:])
        #expect(chat.lastError == nil)
        await demoWait { chat.pendingQuestion == nil }
        #expect(chat.pendingQuestion == nil)

        await reopen(chat)
        #expect(chat.pendingQuestion == nil)
        #expect(chat.messages.last?.tools.first { $0.id == question.toolCallId }?.state == .done)
        app.exitDemo()
        #expect(seen.all.isEmpty)
    }

    /// The queue's Send now stops the turn and runs the queued message next, as a real server
    /// does; a plain Stop would hand it back to the draft instead.
    @Test func sendNowRunsTheQueuedMessageAsTheNextTurn() async throws {
        let (app, seen, _) = try await enter()
        let chat = try await open(app, "9d03f6a1be")
        try await chat.send("One question, then stop", model: model, agentId: "exec", thinking: .medium)
        await demoWait { chat.pendingQuestion != nil }
        try await chat.send("Carry on", model: model, agentId: "exec", thinking: .medium)
        await demoWait { chat.queued != nil }
        await chat.sendQueuedNow()
        await demoWait { !chat.isStreaming && chat.messages.count == 6 && chat.draft.pendingSends.isEmpty }
        #expect(chat.queued == nil && chat.queuedActionError == nil)
        try #require(chat.messages.count == 6)
        #expect(chat.messages[3].isPartial == true)
        #expect(chat.messages[4].role == .user && chat.messages[4].text == "Carry on")
        #expect(chat.messages[5].isPartial == false && chat.messages[5].text.isEmpty == false)
        #expect(!chat.draft.text.contains("Carry on"))
        app.exitDemo()
        #expect(seen.all.isEmpty)
    }

    @Test func aSandboxApprovalRunsTheCallOnceAllowed() async throws {
        let (app, seen, _) = try await enter()
        let chat = try await open(app, "c7a2185e0f")
        try await chat.send("Install it, it needs sandbox approval", model: model, agentId: "exec", thinking: .medium)
        await demoWait { chat.openApproval != nil }
        let approval = try #require(chat.openApproval)
        #expect(approval.script == "npm install --save-dev vitest")
        try await chat.answerSandbox(approval, approved: true)
        await demoWait { !chat.isStreaming && chat.messages.count == 4 }
        #expect(chat.openApproval == nil)
        #expect(chat.messages.last?.tools.first?.state == .done)
        #expect(chat.messages.last?.tools.first?.output?["output"]?.string == "added 41 packages in 2s")
        app.exitDemo()
        #expect(seen.all.isEmpty)
    }
}

/// The turn engine at the wire: what a second client sees while a turn runs.
@MainActor
struct DemoTurnTests {
    private let workspaceId = "9d03f6a1be"

    private func replay(_ client: APIClient) async throws -> [JSONValue] {
        var events: [JSONValue] = []
        for try await event in client.subscribe("workspace/onChat", ["workspaceId": .string(workspaceId), "mode": ["type": "full"]]) {
            events.append(event)
            if event["type"]?.string == "caught-up" { break }
        }
        return events
    }

    private func send(_ client: APIClient, _ text: String, _ sendId: String, afterTurn: Bool = false) -> Task<JSONValue?, Never> {
        Task {
            var options: JSONValue = ["model": "anthropic:claude-sonnet-5-5", "agentId": "exec", "thinkingLevel": "medium", "sendId": .string(sendId)]
            if afterTurn { options = options.setting("queueDispatchMode", "turn-end") }
            return try? await client.call("workspace/sendMessage", [
                "workspaceId": .string(workspaceId), "message": .string(text), "options": options,
            ])
        }
    }

    private func status(_ client: APIClient, _ sendId: String) async throws -> String? {
        try await client.call("workspace/getSendStatus", ["workspaceId": .string(workspaceId), "sendIds": [.string(sendId)]])["data"]?["statuses"]?[0]?["status"]?.string
    }

    @Test func aSubscriberThatJoinsMidTurnGetsTheStreamSoFarAndAQueuedSendStartsTheNextTurn() async throws {
        let demo = DemoServer(pace: .instant)
        let client = APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: demo.transport)
        let first = send(client, "A question, please", "send-1")
        var joined: [JSONValue] = []
        for _ in 0..<200 {
            joined = try await replay(client)
            if joined.contains(where: { $0["toolName"]?.string == "ask_user_question" }) { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(joined.first?["phase"]?.string == "streaming")
        #expect(joined.first?["hadAnyOutput"]?.bool == true)
        #expect(joined.filter { $0["type"]?.string == "message" }.count == 3)
        let start = try #require(joined.first { $0["type"]?.string == "stream-start" })
        #expect(start["replay"]?.bool == true)
        #expect(start["historySequence"]?.int == 3)
        #expect(try await replay(client) == joined)
        #expect(try await status(client, "send-1") == "accepted")

        // A send during the turn is queued: it answers at once and is pending, not accepted.
        let queued = await send(client, "And then run the tests", "send-2", afterTurn: true).value
        #expect(queued?["success"]?.bool == true)
        #expect(try await status(client, "send-2") == "pending")
        let waiting = try await replay(client)
        let queue = try #require(waiting.first { $0["type"]?.string == "queued-message-changed" })
        #expect(queue["sendIds"] == ["send-2"])
        #expect(queue["queueDispatchMode"] == "turn-end")

        let call = try #require(joined.first { $0["type"]?.string == "tool-call-start" }?["toolCallId"]?.string)
        try await client.call("workspace/answerAskUserQuestion", ["workspaceId": .string(workspaceId), "toolCallId": .string(call), "answers": [:]])
        #expect(await first.value?["success"]?.bool == true)
        var done: [JSONValue] = []
        for _ in 0..<200 {
            done = try await replay(client)
            if done.first?["phase"]?.string == "idle", done.filter({ $0["type"]?.string == "message" }).count == 6 { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        let rows = done.filter { $0["type"]?.string == "message" }
        #expect(rows.map { $0["role"]?.string } == ["user", "assistant", "user", "assistant", "user", "assistant"])
        #expect(rows[4]["metadata"]?["sendIds"] == ["send-2"])
        #expect(rows.compactMap { $0["metadata"]?["historySequence"]?.int } == [0, 1, 2, 3, 4, 5])
        #expect(try await status(client, "send-2") == "accepted")
        #expect(try await client.call("workspace/activity/list")[workspaceId]?["streaming"]?.bool == false)

        await #expect(throws: APIError.rejected("No sandbox approval is pending for this tool call")) {
            try await client.call("workspace/answerSandboxApproval", ["workspaceId": .string(workspaceId), "toolCallId": .string(call), "approved": true])
        }
    }

    /// A one-shot override (`skipAiSettingsPersistence`) runs its turn without replacing the chat's
    /// saved model and thinking level; a normal send saves them.
    @Test func aOneShotSendLeavesTheSavedSettingsAlone() async throws {
        let demo = DemoServer()
        let client = APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: demo.transport)
        func saved() async throws -> JSONValue? {
            try await client.call("workspace/list").array?.first { $0["id"]?.string == workspaceId }?["aiSettingsByAgent"]?["exec"]
        }
        // Each turn is checked once it runs, then stopped: the scripts rotate, and one waits for an answer.
        func run(_ model: String, _ thinking: String, oneShot: Bool) async throws {
            var options: [String: JSONValue] = ["model": .string(model), "agentId": "exec", "thinkingLevel": .string(thinking)]
            if oneShot { options["skipAiSettingsPersistence"] = true }
            let turn = Task { try? await client.call("workspace/sendMessage", ["workspaceId": .string(workspaceId), "message": "Run the tests", "options": .object(options)]) }
            for _ in 0..<500 {
                if try await client.call("workspace/activity/list")[workspaceId]?["streaming"]?.bool == true { break }
                try await Task.sleep(nanoseconds: 2_000_000)
            }
            try await client.call("workspace/interruptStream", ["workspaceId": .string(workspaceId)])
            #expect(await turn.value?["success"]?.bool == true)
        }
        try await run("anthropic:claude-sonnet-5-5", "medium", oneShot: false)
        let before = try await saved()
        #expect(before?["model"]?.string == "anthropic:claude-sonnet-5-5")
        try await run("openai:gpt-6", "high", oneShot: true)
        #expect(try await saved() == before)
        try await run("openai:gpt-6", "high", oneShot: false)
        #expect(try await saved()?["model"]?.string == "openai:gpt-6")
    }

    /// Stop partway through the answer keeps the text already shown in the saved partial row, so
    /// a chat opened again does not lose it.
    @Test func stopMidAnswerKeepsTheShownText() async throws {
        let demo = DemoServer(pace: DemoServer.Pace(frame: .milliseconds(30), step: .milliseconds(1)))
        let client = APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: demo.transport)
        let turn = send(client, "Run the tests", "send-1")
        var shown = ""
        for _ in 0..<500 {
            shown = try await replay(client).filter { $0["type"]?.string == "stream-delta" }.compactMap { $0["delta"]?.string }.joined()
            if !shown.isEmpty { break }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        try #require(!shown.isEmpty)
        try await client.call("workspace/interruptStream", ["workspaceId": .string(workspaceId)])
        _ = await turn.value
        let saved = try #require(try await replay(client).last { $0["type"]?.string == "message" })
        #expect(saved["role"]?.string == "assistant" && saved["metadata"]?["partial"]?.bool == true)
        let text = try #require(saved["parts"]?.array?.last { $0["type"]?.string == "text" }?["text"]?.string)
        #expect(text.hasPrefix(shown))
    }

    @Test func aTurnStreamsFrameByFrameInTheServersOrder() async throws {
        let pieces = DemoServer.chunks("one two three four five\nsix seven")
        #expect(pieces == ["one two three ", "four five\nsix ", "seven"])
        #expect(pieces.joined() == "one two three four five\nsix seven")

        let demo = DemoServer(pace: DemoServer.Pace(frame: .milliseconds(5), step: .milliseconds(5)))
        let client = APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: demo.transport)
        var types: [String] = []
        var deltasBeforeEnd = 0
        let events = Task {
            for try await event in client.subscribe("workspace/onChat", ["workspaceId": .string(workspaceId), "mode": ["type": "full"]]) {
                let type = event["type"]?.string ?? ""
                if types.last != type || !type.hasSuffix("-delta") { types.append(type) }
                if type == "stream-delta" { deltasBeforeEnd += 1 }
                if type == "stream-lifecycle", event["phase"]?.string == "idle", types.contains("stream-end") { break }
            }
        }
        await demoWait { types.contains("caught-up") }
        _ = await send(client, "hello", "send-1").value
        _ = await events.result
        let live = Array(types.drop { $0 != "caught-up" }.dropFirst())
        #expect(live == ["message", "stream-lifecycle", "stream-lifecycle", "stream-start", "stream-lifecycle", "reasoning-delta", "reasoning-end",
                         "tool-call-start", "tool-call-execution-start", "bash-output", "tool-call-end", "stream-delta", "stream-lifecycle",
                         "stream-end", "stream-lifecycle"])
        #expect(deltasBeforeEnd > 10)
    }
}
