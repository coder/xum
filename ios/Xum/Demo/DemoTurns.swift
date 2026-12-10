import Foundation

/// One send as `workspace.sendMessage` received it.
nonisolated struct DemoSend: Sendable {
    var message: String
    var options: JSONValue
    var sendId: String?
}

/// The turn a workspace is running.
nonisolated struct DemoTurn: Sendable {
    var messageId: String
    var model: String
    var agentId: String
    var thinkingLevel: String?
    var historySequence: Int
    var startTime: Double
    /// `stream-start` went out, so the turn has a row to end or abort.
    var started = false
    var hadAnyOutput = false
    /// The stream's events so far: a subscriber that joins mid-turn gets them replayed.
    var events: [JSONValue] = []
    /// The assistant row's parts as they complete.
    var parts: [JSONValue] = []
    /// The text or reasoning part still streaming, as far as it was shown: Stop keeps it.
    var inProgress: JSONValue?
    var task: Task<Void, Never>?
    /// The answers the turn waits for, by card kind and tool call id.
    var waiting: [String: AsyncStream<JSONValue>.Continuation] = [:]
}

/// The scripted turn: a send becomes a user row, then a reply that streams the way a real
/// turn does (lifecycle, reasoning, tool calls, text, `stream-end`), with `pace` between frames.
extension DemoServer {
    nonisolated private static let replayable: Set<String> = ["stream-start", "stream-delta", "reasoning-delta", "reasoning-end", "tool-call-start", "tool-call-end"]

    nonisolated private static func now() -> Double { (Date().timeIntervalSince1970 * 1000).rounded() }

    nonisolated private static func tag() -> String {
        String((0..<9).map { _ in "abcdefghijklmnopqrstuvwxyz0123456789".randomElement() ?? "0" })
    }

    /// The text in pieces of a few words, as a model streams it.
    nonisolated static func chunks(_ text: String, words: Int = 3) -> [String] {
        var out: [String] = []
        var current = ""
        var count = 0
        for character in text {
            current.append(character)
            guard character == " " || character == "\n" else { continue }
            count += 1
            if count == words {
                out.append(current)
                current = ""
                count = 0
            }
        }
        if !current.isEmpty { out.append(current) }
        return out
    }

    /// The running turn's stream events, marked as a replay where the server marks them.
    func turnReplay(_ id: String) -> [JSONValue] {
        (state.turns[id]?.events ?? []).map { event in
            Self.replayable.contains(event["type"]?.string ?? "") ? event.setting("replay", true) : event
        }
    }

    func endTurns() {
        for turn in state.turns.values {
            turn.task?.cancel()
            turn.waiting.values.forEach { $0.finish() }
        }
    }

    // MARK: - Procedures

    /// `workspace.sendMessage`: answers when the turn the send started has ended. A send while a
    /// turn runs is queued and starts the next turn.
    func sendMessage(_ body: JSONValue?) async -> Reply {
        guard let id = body?["workspaceId"]?.string, let message = body?["message"]?.string, let options = body?["options"], options.object != nil else {
            return .badRequest
        }
        guard state.workspace(id) != nil else { return .failure(["type": "unknown", "raw": "Workspace not found. It may have been deleted."]) }
        let send = DemoSend(message: message, options: options, sendId: options["sendId"]?.string)
        if let sendId = send.sendId, state.refusedSendIds.contains(sendId) {
            return .failure(["type": "unknown", "raw": "This send was already reported as not accepted; send the message again as a new send."])
        }
        // An edit (agentSession.sendMessage's editMessageId): the turn stops, the edited row and
        // every row after it go, then the edit runs as a new turn. One client, so no fence check.
        if let editId = options["editMessageId"]?.string {
            if let task = state.turns[id]?.task {
                task.cancel()
                await task.value
            }
            truncateHistory(id, from: editId)
        }
        if state.turns[id] != nil {
            state.queued[id, default: []].append(send)
            if let sendId = send.sendId { state.pendingSendIds[id, default: []].insert(sendId) }
            publish(.chat(id), state.queuedMessageChanged(id))
            return .success([:])
        }
        await startTurn(id, [send]).value
        return .success([:])
    }

    private func truncateHistory(_ id: String, from messageId: String) {
        guard let rows = state.histories[id], let start = rows.firstIndex(where: { $0["id"]?.string == messageId }) else { return }
        let removed = rows[start...].compactMap { $0["metadata"]?["historySequence"]?.int }
        state.histories[id] = Array(rows[..<start])
        publish(.chat(id), ["type": "delete", "historySequences": .array(removed.map { .number(Double($0)) })])
    }

    /// Stop. With `sendQueuedImmediately` (the queue's Send now) the queued sends run as the next
    /// turn instead of returning to the draft, as workspaceService.interruptStream does.
    func interruptStream(_ body: JSONValue?) async -> Reply {
        guard let id = body?["workspaceId"]?.string else { return .badRequest }
        guard let task = state.turns[id]?.task else { return .success() }
        let sendNow = body?["options"]?["sendQueuedImmediately"]?.bool == true
        let queued = sendNow ? state.queued.removeValue(forKey: id) ?? [] : []
        if !queued.isEmpty { publish(.chat(id), state.queuedMessageChanged(id)) }
        task.cancel()
        await task.value
        if !queued.isEmpty { _ = startTurn(id, queued) }
        return .success()
    }

    func answer(_ kind: String, _ body: JSONValue?, missing: (String) -> String) -> Reply {
        guard let id = body?["workspaceId"]?.string, let toolCallId = body?["toolCallId"]?.string, let body else { return .badRequest }
        guard let waiting = state.turns[id]?.waiting.removeValue(forKey: "\(kind):\(toolCallId)") else {
            // workspaceService.answerAskUserQuestion's fallback: a question its stopped turn left
            // in history is finalized there. A running turn's questions all have a live waiter.
            if kind == "question", state.turns[id] == nil, finishSavedQuestion(id, toolCallId, answers: body["answers"] ?? [:]) {
                return .success()
            }
            return .failure(.string(missing(id)))
        }
        waiting.yield(body)
        waiting.finish()
        return .success()
    }

    // MARK: - The turn

    private func startTurn(_ id: String, _ sends: [DemoSend]) -> Task<Void, Never> {
        let now = Self.now()
        let options = sends.last?.options ?? [:]
        let model = options["model"]?.string ?? state.config["defaultModel"]?.string ?? ""
        let agentId = options["agentId"]?.string ?? "exec"
        let thinking = options["thinkingLevel"]?.string
        let text = sends.map(\.message).joined(separator: "\n")
        let sequence = ((state.histories[id] ?? []).compactMap { $0["metadata"]?["historySequence"]?.int }.max() ?? -1) + 1

        var retry: [String: JSONValue] = ["model": .string(model), "agentId": .string(agentId)]
        if let thinking { retry["thinkingLevel"] = .string(thinking) }
        var metadata: [String: JSONValue] = ["historySequence": .number(Double(sequence)), "timestamp": .number(now), "retrySendOptions": .object(retry)]
        if let mux = options["muxMetadata"] { metadata["muxMetadata"] = mux }
        let sendIds = sends.compactMap(\.sendId)
        if !sendIds.isEmpty { metadata["sendIds"] = .array(sendIds.map(JSONValue.string)) }
        let files = sends.flatMap { $0.options["fileParts"]?.array ?? [] }.map { $0.setting("type", "file") }
        let row: JSONValue = ["id": .string("user-\(Int(now))-\(Self.tag())"), "role": "user",
                              "parts": .array([["type": "text", "text": .string(text)]] + files), "metadata": .object(metadata)]
        state.histories[id, default: []].append(row)
        for sendId in sendIds { state.pendingSendIds[id]?.remove(sendId) }
        publish(.chat(id), row.setting("type", "message"))
        autoTitle(id, text)

        let messageId = "assistant-\(Int(now))-\(Self.tag())"
        state.turns[id] = DemoTurn(messageId: messageId, model: model, agentId: agentId, thinkingLevel: thinking,
                                   historySequence: sequence + 1, startTime: now)
        setActivity(id, streaming: true)
        // maybePersistAISettingsFromOptions: a one-shot override leaves the saved defaults alone.
        if options["skipAiSettingsPersistence"]?.bool != true { saveSettings(id) }
        lifecycle(id, "preparing")
        let script = DemoScript.pick(state.fixtures.scripts, message: text, after: state.lastScripts[id])
        state.lastScripts[id] = script?.id
        let task = Task { await run(id, messageId, script) }
        state.turns[id]?.task = task
        return task
    }

    private func run(_ id: String, _ messageId: String, _ script: DemoScript?) async {
        do {
            try await Task.sleep(for: pace.step)
            try current(id, messageId)
            lifecycle(id, "streaming")
            state.turns[id]?.started = true
            var start = event(id, "stream-start", ["model": .string(state.turns[id]?.model ?? ""),
                                                   "historySequence": .number(Double(state.turns[id]?.historySequence ?? 0)),
                                                   "startTime": .number(state.turns[id]?.startTime ?? 0),
                                                   "agentId": .string(state.turns[id]?.agentId ?? "exec")])
            if let level = state.turns[id]?.thinkingLevel { start = start.setting("thinkingLevel", .string(level)) }
            stream(id, start)
            for step in script?.steps ?? [] { try await play(id, messageId, step) }
            try current(id, messageId)
            finish(id)
        } catch {
            abort(id, messageId)
        }
    }

    /// Throws once the turn was stopped or the demo was reset under it.
    private func current(_ id: String, _ messageId: String) throws {
        try Task.checkCancellation()
        guard state.turns[id]?.messageId == messageId else { throw CancellationError() }
    }

    private func play(_ id: String, _ messageId: String, _ step: DemoScript.Step) async throws {
        switch step {
        case .reasoning(let text):
            try await deltas(id, messageId, "reasoning-delta", part: "reasoning", text)
            state.turns[id]?.inProgress = nil
            state.turns[id]?.parts.append(["type": "reasoning", "text": .string(text), "timestamp": .number(Self.now())])
            stream(id, event(id, "reasoning-end"))
        case .text(let text):
            try await deltas(id, messageId, "stream-delta", part: "text", text)
            state.turns[id]?.inProgress = nil
            state.turns[id]?.parts.append(["type": "text", "text": .string(text), "timestamp": .number(Self.now())])
        case .tool(let name, let args, let liveOutput, let result, let approval, let denied):
            let call = callStart(id, name, args)
            var approved = true
            if let approval {
                let card: [String: JSONValue] = ["toolCallId": .string(call), "script": args["script"] ?? "", "reason": .string(approval)]
                stream(id, event(id, "bash-sandbox-approval", card.merging(["pending": true, "timestamp": .number(Self.now())]) { a, _ in a }, message: false))
                approved = try await wait(id, messageId, "approval", call)["approved"]?.bool == true
                stream(id, event(id, "bash-sandbox-approval", card.merging(["pending": false, "timestamp": .number(Self.now())]) { a, _ in a }, message: false))
            }
            if approved {
                stream(id, event(id, "tool-call-execution-start", ["toolCallId": .string(call), "timestamp": .number(Self.now())]))
                if let liveOutput {
                    stream(id, event(id, "bash-output", ["toolCallId": .string(call), "text": .string(liveOutput), "isError": false, "timestamp": .number(Self.now())], message: false))
                }
                try await Task.sleep(for: pace.step)
                try current(id, messageId)
            }
            callEnd(id, call, name, approved ? result : denied ?? result)
        case .question(let args):
            let call = callStart(id, "ask_user_question", args)
            let answers = try await wait(id, messageId, "question", call)["answers"] ?? [:]
            callEnd(id, call, "ask_user_question", Self.questionResult(args, answers: answers))
        }
    }

    /// The ask_user_question tool's result for these answers.
    nonisolated private static func questionResult(_ args: JSONValue, answers: JSONValue) -> JSONValue {
        let pairs = (answers.object ?? [:]).sorted { $0.key < $1.key }.map { "\"\($0.key)\"=\"\($0.value.string ?? "")\"" }.joined(separator: ", ")
        let summary = pairs.isEmpty ? "User has answered your questions. You can now continue with the user's answers in mind."
            : "User has answered your questions: \(pairs). You can now continue with the user's answers in mind."
        return ["summary": .string(summary), "ui_only": ["ask_user_question": ["questions": args["questions"] ?? [], "answers": answers]]]
    }

    /// Answers an unanswered question saved in history and tells subscribers, as the server's
    /// synthetic `tool-call-end` does. False when no such question is saved.
    private func finishSavedQuestion(_ id: String, _ toolCallId: String, answers: JSONValue) -> Bool {
        guard let rows = state.histories[id] else { return false }
        for (r, row) in rows.enumerated().reversed() {
            guard let parts = row["parts"]?.array,
                  let i = parts.firstIndex(where: { $0["toolCallId"]?.string == toolCallId && $0["toolName"]?.string == "ask_user_question" }) else { continue }
            guard parts[i]["state"]?.string != "output-available", let messageId = row["id"]?.string else { return false }
            let result = Self.questionResult(parts[i]["input"] ?? [:], answers: answers)
            var updated = parts
            updated[i] = parts[i].setting("state", "output-available").setting("output", result)
            state.histories[id]?[r] = row.setting("parts", .array(updated))
            publish(.chat(id), event(id, "tool-call-end", ["messageId": .string(messageId), "toolCallId": .string(toolCallId),
                                                          "toolName": "ask_user_question", "result": result, "timestamp": .number(Self.now())],
                                     message: false))
            return true
        }
        return false
    }

    private func deltas(_ id: String, _ messageId: String, _ type: String, part: String, _ text: String) async throws {
        var shown = ""
        let start = Self.now()
        for chunk in Self.chunks(text) {
            try await Task.sleep(for: pace.frame)
            try current(id, messageId)
            let tokens = max(1, chunk.split(whereSeparator: \.isWhitespace).count)
            stream(id, event(id, type, ["delta": .string(chunk), "tokens": .number(Double(tokens)), "timestamp": .number(Self.now())]))
            shown += chunk
            state.turns[id]?.inProgress = ["type": .string(part), "text": .string(shown), "timestamp": .number(start)]
        }
    }

    private func callStart(_ id: String, _ name: String, _ args: JSONValue) -> String {
        let call = "toolu_demo_\(Self.tag())"
        let now = Self.now()
        stream(id, event(id, "tool-call-start", ["toolCallId": .string(call), "toolName": .string(name), "args": args, "tokens": 12, "timestamp": .number(now)]))
        state.turns[id]?.parts.append(["type": "dynamic-tool", "toolCallId": .string(call), "toolName": .string(name), "input": args,
                                       "timestamp": .number(now), "state": "input-available"])
        return call
    }

    private func callEnd(_ id: String, _ call: String, _ name: String, _ result: JSONValue) {
        stream(id, event(id, "tool-call-end", ["toolCallId": .string(call), "toolName": .string(name), "result": result, "timestamp": .number(Self.now())]))
        guard let i = state.turns[id]?.parts.firstIndex(where: { $0["toolCallId"]?.string == call }), let part = state.turns[id]?.parts[i] else { return }
        state.turns[id]?.parts[i] = part.setting("state", "output-available").setting("output", result)
    }

    /// Holds the turn until the user answers the card of `call`.
    private func wait(_ id: String, _ messageId: String, _ kind: String, _ call: String) async throws -> JSONValue {
        let (answers, continuation) = AsyncStream<JSONValue>.makeStream()
        state.turns[id]?.waiting["\(kind):\(call)"] = continuation
        for await answer in answers {
            try current(id, messageId)
            return answer
        }
        throw CancellationError()
    }

    private func finish(_ id: String) {
        guard let turn = state.turns[id] else { return }
        lifecycle(id, "completing")
        let rows = state.histories[id]?.count ?? 0
        let output = turn.parts.reduce(0) { $0 + ($1["text"]?.string?.split(whereSeparator: \.isWhitespace).count ?? 40) }
        let usage: JSONValue = ["inputTokens": .number(Double(6000 + rows * 900)), "outputTokens": .number(Double(output)),
                                "totalTokens": .number(Double(6000 + rows * 900 + output))]
        var metadata: [String: JSONValue] = ["model": .string(turn.model), "agentId": .string(turn.agentId), "usage": usage, "contextUsage": usage,
                                             "duration": .number(Self.now() - turn.startTime), "systemMessageTokens": 0]
        if let level = turn.thinkingLevel { metadata["thinkingLevel"] = .string(level) }
        publish(.chat(id), event(id, "stream-end", ["metadata": .object(metadata), "parts": .array(turn.parts)]))
        metadata["historySequence"] = .number(Double(turn.historySequence))
        metadata["timestamp"] = .number(turn.startTime)
        state.histories[id, default: []].append(["id": .string(turn.messageId), "role": "assistant", "parts": .array(turn.parts), "metadata": .object(metadata)])
        state.turns[id] = nil
        lifecycle(id, "idle")
        setActivity(id, streaming: false)
        publish(.stats(id), state.stats(id))
        publish(.timeline(id), state.timelineSnapshot(id))
        guard let queued = state.queued.removeValue(forKey: id), !queued.isEmpty else { return }
        publish(.chat(id), state.queuedMessageChanged(id))
        _ = startTurn(id, queued)
    }

    /// Stop: the stream aborts, what it produced stays as a partial row, and queued sends go
    /// back to the draft (their ids are no longer pending, so `drafts.resolveSends` returns them).
    private func abort(_ id: String, _ messageId: String) {
        guard let turn = state.turns[id], turn.messageId == messageId else { return }
        turn.waiting.values.forEach { $0.finish() }
        if turn.started {
            lifecycle(id, "completing")
            publish(.chat(id), event(id, "stream-abort", ["abortReason": "user"]))
            let parts = turn.parts + (turn.inProgress.map { [$0] } ?? [])
            if !parts.isEmpty {
                var metadata: [String: JSONValue] = ["historySequence": .number(Double(turn.historySequence)), "timestamp": .number(turn.startTime),
                                                     "model": .string(turn.model), "agentId": .string(turn.agentId), "partial": true]
                if let level = turn.thinkingLevel { metadata["thinkingLevel"] = .string(level) }
                state.histories[id, default: []].append(["id": .string(turn.messageId), "role": "assistant", "parts": .array(parts), "metadata": .object(metadata)])
            }
        }
        state.turns[id] = nil
        lifecycle(id, "interrupted", abortReason: "user", hadAnyOutput: turn.hadAnyOutput)
        setActivity(id, streaming: false)
        if state.queued.removeValue(forKey: id) != nil {
            state.pendingSendIds[id] = nil
            publish(.chat(id), state.queuedMessageChanged(id))
        }
    }

    // MARK: - Events

    private func event(_ id: String, _ type: String, _ fields: [String: JSONValue] = [:], message: Bool = true) -> JSONValue {
        var event = fields
        event["type"] = .string(type)
        event["workspaceId"] = .string(id)
        if message, let messageId = state.turns[id]?.messageId { event["messageId"] = .string(messageId) }
        return .object(event)
    }

    /// A stream event: sent now and kept for a subscriber that joins before the turn ends.
    private func stream(_ id: String, _ event: JSONValue) {
        let type = event["type"]?.string
        if state.turns[id]?.hadAnyOutput == false, type != "stream-start" {
            state.turns[id]?.hadAnyOutput = true
            lifecycle(id, "streaming")
        }
        state.turns[id]?.events.append(event)
        publish(.chat(id), event)
    }

    private func lifecycle(_ id: String, _ phase: String, abortReason: String? = nil, hadAnyOutput: Bool? = nil) {
        let event = state.lifecycle(id, phase: phase, hadAnyOutput: hadAnyOutput ?? (state.turns[id]?.hadAnyOutput ?? false), abortReason: abortReason)
        state.lifecycles[id] = event
        publish(.chat(id), event)
    }

    private func setActivity(_ id: String, streaming: Bool) {
        var activity = state.activity[id]?.object ?? ["lastModel": .null, "lastThinkingLevel": .null, "goal": .null]
        activity["streaming"] = .bool(streaming)
        if streaming, let turn = state.turns[id] {
            activity["recency"] = .number(turn.startTime)
            activity["streamingGeneration"] = .number((activity["streamingGeneration"]?.double ?? 0) + 1)
            activity["lastModel"] = .string(turn.model)
            activity["lastThinkingLevel"] = turn.thinkingLevel.map(JSONValue.string) ?? .null
        } else {
            activity["hasTodos"] = false
        }
        state.activity[id] = .object(activity)
        publish(.activity, ["type": "activity", "workspaceId": .string(id), "activity": .object(activity)])
    }

    /// The server saves a send's agent, model and thinking level on the workspace.
    private func saveSettings(_ id: String) {
        guard let turn = state.turns[id], let i = state.workspaces.firstIndex(where: { $0["id"]?.string == id }) else { return }
        var settings: [String: JSONValue] = ["model": .string(turn.model)]
        if let level = turn.thinkingLevel { settings["thinkingLevel"] = .string(level) }
        var byAgent = state.workspaces[i]["aiSettingsByAgent"]?.object ?? [:]
        byAgent[turn.agentId] = .object(settings)
        let saved = state.workspaces[i].setting("aiSettingsByAgent", .object(byAgent)).setting("agentId", .string(turn.agentId))
        guard saved != state.workspaces[i] else { return }
        state.workspaces[i] = saved
        publish(.metadata, ["workspaceId": .string(id), "metadata": saved])
    }
}
