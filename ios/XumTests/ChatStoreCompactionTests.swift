import Foundation
import Testing
@testable import Xum

@MainActor
struct ChatStoreCompactionTests {
    private func store() -> ChatStore {
        ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"))
    }

    private func row(_ id: String, role: String, seq: Int, text: String, metadata: [String: JSONValue] = [:]) -> JSONValue {
        var meta = metadata
        meta["historySequence"] = .number(Double(seq))
        return ["type": "message", "id": .string(id), "role": .string(role),
                "parts": [["type": "text", "text": .string(text)]], "metadata": .object(meta)]
    }

    @Test func replayFromBoundaryMarksSummaryAndOlderHistory() {
        let s = store()
        s.apply(row("sum", role: "assistant", seq: 3, text: "Summary",
                    metadata: ["compacted": "idle", "muxMetadata": ["type": "compaction-summary"]]))
        s.apply(["type": "caught-up", "historyReplayStatus": "complete"])
        #expect(s.messages.first?.compaction == .summary(source: "idle"))
        #expect(s.hasOlder)
    }

    @Test func fullHistoryHasNoOlderRows() {
        let s = store()
        s.apply(row("u", role: "user", seq: 0, text: "Hi"))
        s.apply(["type": "caught-up", "historyReplayStatus": "complete"])
        #expect(!s.hasOlder)
        #expect(s.messages.first?.compaction == nil)
    }

    @Test func syntheticCompactionRequestShowsAsCommandMarker() {
        let s = store()
        s.apply(row("req", role: "user", seq: 2, text: "Summarize this conversation…",
                    metadata: ["synthetic": true, "muxMetadata": ["type": "compaction-request", "rawCommand": "/compact -t 2000\nContinue"]]))
        #expect(s.messages.first?.compaction == .request(command: "/compact -t 2000", parsed: nil))
    }

    @Test func compactAgentStreamIsALiveSummary() {
        let s = store()
        s.apply(["type": "auto-compaction-triggered"])
        s.apply(["type": "stream-start", "messageId": "m", "agentId": "compact", "model": "x"])
        #expect(s.messages.first?.compaction == .summary(source: "auto"))
        #expect(s.messages.first?.isStreaming == true)
    }

    @Test func failedReplayIsNotCaughtUp() {
        let s = store()
        s.apply(row("u", role: "user", seq: 4, text: "Hi"))
        s.apply(["type": "caught-up", "historyReplayStatus": "failed"])
        #expect(!s.caughtUp)
        #expect(s.replayFailed)
        #expect(!s.hasOlder)
    }

    /// Issue #8399: "Compact & retry" resends the failed turn's user message as the compaction's
    /// follow-up (useCompactAndRetry.ts), not a plain compaction.
    @Test func compactRetryResendsTheFailedTurnsUserMessage() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.apply(row("u", role: "user", seq: 0, text: "List the build targets"))
        s.apply(row("a", role: "assistant", seq: 1, text: "",
                    metadata: ["error": "Context length exceeded", "errorType": "context_exceeded"]))
        let task = Task { await s.compactAndRetry(options: ["model": "m1"]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        let followUp = try #require(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"])
        #expect(followUp["text"]?.string == "List the build targets")
        server.finishSend()
        _ = await task.result
    }

    /// The retried message's review notes reach the follow-up once, in the blocks it was sent
    /// with: the text keeps them and `reviews` stays unset, since the backend's redispatch would
    /// format `reviews` into the text a second time (prepareUserMessageForSend).
    @Test func compactRetryCarriesTheMessagesReviewNotesOnce() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        let note = ReviewNote.data(filePath: "a.txt", lines: [ReviewDiffLine(raw: "+x", oldLine: nil, newLine: 2)], note: "why?")
        let sent = ReviewNote.message([note], text: "please check")
        s.apply(row("u", role: "user", seq: 0, text: sent, metadata: ["muxMetadata": ["type": "normal", "reviews": [note]]]))
        s.apply(row("a", role: "assistant", seq: 1, text: "",
                    metadata: ["error": "Context length exceeded", "errorType": "context_exceeded"]))
        #expect(s.messages.first?.editText == "please check")
        let task = Task { await s.compactAndRetry(options: ["model": "m1"]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        let followUp = try #require(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"])
        #expect(followUp["text"]?.string == sent)
        #expect(followUp["reviews"] == nil)
        #expect(followUp["muxMetadata"]?["reviews"] == [note])
        server.finishSend()
        _ = await task.result
    }

    @Test func compactRetryCarriesTheUserRowsFiles() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.apply(["type": "message", "id": "u", "role": "user", "metadata": ["historySequence": 0],
                 "parts": [["type": "text", "text": .string("What is in this shot?")],
                           ["type": "file", "url": .string("data:image/png;base64,AA"),
                            "mediaType": .string("image/png"), "filename": .string("shot.png")]]])
        s.apply(row("a", role: "assistant", seq: 1, text: "",
                    metadata: ["error": "Context length exceeded", "errorType": "context_exceeded"]))
        let task = Task { await s.compactAndRetry(options: ["model": "m1"]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        let followUp = try #require(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"])
        #expect(followUp["text"]?.string == "What is in this shot?")
        let part = try #require(followUp["fileParts"]?.array?.first)
        #expect(part["url"]?.string == "data:image/png;base64,AA")
        #expect(part["filename"]?.string == "shot.png")
        server.finishSend()
        _ = await task.result
    }

    /// No user row to resend (an error before any message): compact only, like the web's fallback.
    @Test func compactRetryWithoutAUserRowCompactsWithoutAFollowUp() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        let task = Task { await s.compactAndRetry(options: [:]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        #expect(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"] == nil)
        server.finishSend()
        _ = await task.result
    }

    /// A failed /compact whose parsed settings are gone (a legacy row) compacts plainly: an unrelated
    /// older turn is never retried.
    @Test func compactRetryOfALegacyCompactionRequestDoesNotResendAnOlderTurn() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.apply(row("u", role: "user", seq: 0, text: "List the build targets"))
        s.apply(row("req", role: "user", seq: 2, text: "Summarize this conversation…",
                    metadata: ["synthetic": true, "muxMetadata": ["type": "compaction-request", "rawCommand": "/compact"]]))
        let task = Task { await s.compactAndRetry(options: [:]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        #expect(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"] == nil)
        server.finishSend()
        _ = await task.result
    }

    /// A failed /compact is retried with its original settings and nested follow-up, never as an
    /// unrelated turn's retry (the web's `source.compactionRequest` branch).
    @Test func compactRetryOfAFailedCompactionKeepsItsSettingsAndFollowUp() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.apply(row("u", role: "user", seq: 0, text: "Old finished turn"))
        s.apply(row("req", role: "user", seq: 2, text: "Summarize this conversation…",
                    metadata: ["synthetic": true, "muxMetadata": ["type": "compaction-request", "rawCommand": "/compact -t 4000",
                                                                  "parsed": ["model": .string("m9"), "maxOutputTokens": .number(4000),
                                                                             "followUpContent": ["text": .string("Continue the refactor")]]]]))
        let task = Task { await s.compactAndRetry(options: ["model": "m1"]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        let opts = try #require(body["options"])
        #expect(opts["model"]?.string == "m9")
        #expect(opts["maxOutputTokens"]?.int == 4000)
        let followUp = try #require(opts["muxMetadata"]?["parsed"]?["followUpContent"])
        #expect(followUp["text"]?.string == "Continue the refactor")
        server.finishSend()
        _ = await task.result
    }

    /// A retried failed /compact keeps the nested follow-up's own model and agent even when the
    /// selection changed meanwhile (the web's prepareCompactionMessage fills in only missing fields).
    @Test func compactRetryKeepsTheNestedFollowUpsModelAndAgent() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.apply(row("req", role: "user", seq: 0, text: "Summarize this conversation…",
                    metadata: ["synthetic": true, "muxMetadata": ["type": "compaction-request", "rawCommand": "/compact",
                                                                  "parsed": ["followUpContent": ["text": .string("Continue the refactor"),
                                                                                                 "model": .string("m-old"), "agentId": .string("planner")]]]]))
        let task = Task { await s.compactAndRetry(options: ["model": "m-new", "agentId": "exec"]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        let followUp = try #require(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"])
        #expect(followUp["model"]?.string == "m-old")
        #expect(followUp["agentId"]?.string == "planner")
        server.finishSend()
        _ = await task.result
    }

    /// A retried failed /compact keeps the nested follow-up's workspace-agent restriction, so
    /// recovery cannot select agent definitions the original turn excluded (the web's
    /// pickPreservedSendOptions preserves it).
    @Test func compactRetryKeepsTheNestedFollowUpsDisableWorkspaceAgents() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.apply(row("req", role: "user", seq: 0, text: "Summarize this conversation…",
                    metadata: ["synthetic": true, "muxMetadata": ["type": "compaction-request", "rawCommand": "/compact",
                                                                  "parsed": ["followUpContent": ["text": .string("Continue the refactor"),
                                                                                                 "disableWorkspaceAgents": .bool(true)]]]]))
        let task = Task { await s.compactAndRetry(options: [:]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        let followUp = try #require(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"])
        #expect(followUp["disableWorkspaceAgents"] == .bool(true))
        server.finishSend()
        _ = await task.result
    }

    /// The compact agent's reasoning override applies to the compaction turn only: the follow-up
    /// keeps the caller's reasoning mode (the web builds the follow-up before
    /// applyCompactionOverrides).
    @Test func compactionOverrideDoesNotLeakIntoTheFollowUpsReasoningMode() async throws {
        let server = FakeServer()
        server.answers["config/getConfig"] = ["agentAiDefaults": ["compact": ["reasoningMode": .string("pro")]]]
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.apply(row("u", role: "user", seq: 0, text: "Fix the flaky test"))
        s.apply(row("a", role: "assistant", seq: 1, text: "",
                    metadata: ["error": "Context length exceeded", "errorType": "context_exceeded"]))
        let task = Task { await s.compactAndRetry(options: ["reasoningMode": .string("standard")]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        #expect(body["options"]?["reasoningMode"]?.string == "pro")
        let followUp = try #require(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"])
        #expect(followUp["reasoningMode"]?.string == "standard")
        server.finishSend()
        _ = await task.result
    }

    /// A retried failed /compact keeps the nested follow-up's automatic-turn provenance, so the
    /// backend still revalidates goal state and blocks set_goal for the resumed turn (the web's
    /// prepareCompactionMessage preserves the whole nested content).
    @Test func compactRetryKeepsTheNestedFollowUpsAutomaticTurnProvenance() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.apply(row("req", role: "user", seq: 0, text: "Summarize this conversation…",
                    metadata: ["synthetic": true, "muxMetadata": ["type": "compaction-request", "rawCommand": "/compact",
                                                                  "parsed": ["followUpContent": ["text": .string("Continue the refactor"),
                                                                                                 "goalKind": .string("goal"),
                                                                                                 "goalId": .string("g1"),
                                                                                                 "taskTurnKind": .string("goal-work")]]]]))
        let task = Task { await s.compactAndRetry(options: [:]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        let followUp = try #require(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"])
        #expect(followUp["goalKind"]?.string == "goal")
        #expect(followUp["goalId"]?.string == "g1")
        #expect(followUp["taskTurnKind"]?.string == "goal-work")
        server.finishSend()
        _ = await task.result
    }

    /// A retried failed /compact keeps the nested follow-up's tool policy, so a restricted turn's
    /// retry is not redispatched allow-all (the web's pickPreservedSendOptions preserves it).
    @Test func compactRetryKeepsTheNestedFollowUpsToolPolicy() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        let policy: JSONValue = .array([.object(["regex_match": .string(".*"), "action": .string("disable")])])
        s.apply(row("req", role: "user", seq: 0, text: "Summarize this conversation…",
                    metadata: ["synthetic": true, "muxMetadata": ["type": "compaction-request", "rawCommand": "/compact",
                                                                  "parsed": ["followUpContent": ["text": .string("Continue the refactor"),
                                                                                                 "toolPolicy": policy]]]]))
        let task = Task { await s.compactAndRetry(options: [:]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        let followUp = try #require(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"])
        #expect(followUp["toolPolicy"] == policy)
        server.finishSend()
        _ = await task.result
    }

    /// A context-budget warning row is never the trigger: the request it warns about is re-sent
    /// (the web's findTriggerUserMessage skips contextBudgetWarning).
    @Test func compactRetrySkipsContextBudgetWarnings() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.apply(row("u", role: "user", seq: 0, text: "Fix the flaky test",
                    metadata: ["muxMetadata": ["agentSkillRefs": [["skillName": "debug", "scope": "global", "source": "inline"]]]]))
        s.apply(row("warn", role: "user", seq: 1, text: "Handoff target: 80%",
                    metadata: ["synthetic": true, "muxMetadata": ["type": "context-budget-warning"]]))
        s.apply(row("a", role: "assistant", seq: 2, text: "",
                    metadata: ["error": "Context length exceeded", "errorType": "context_exceeded"]))
        let task = Task { await s.compactAndRetry(options: [:]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        let followUp = try #require(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"])
        #expect(followUp["text"]?.string == "Fix the flaky test")
        let refs = try #require(followUp["muxMetadata"]?["agentSkillRefs"]?.array?.first)
        #expect(refs["skillName"]?.string == "debug")
        server.finishSend()
        _ = await task.result
    }

    /// A retried failed /compact keeps the nested follow-up's review notes, so fixes requested
    /// with reviews survive recovery; a review-only follow-up is still sent (the web's
    /// prepareCompactionMessage preserves the whole nested content).
    @Test func compactRetryKeepsTheNestedFollowUpsReviews() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        let reviews: JSONValue = .array([.object(["filePath": .string("src/a.ts"), "lineRange": .string("1-10")])])
        s.apply(row("req", role: "user", seq: 0, text: "Summarize this conversation…",
                    metadata: ["synthetic": true, "muxMetadata": ["type": "compaction-request", "rawCommand": "/compact",
                                                                  "parsed": ["followUpContent": ["reviews": reviews]]]]))
        let task = Task { await s.compactAndRetry(options: [:]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        let followUp = try #require(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"])
        #expect(followUp["reviews"] == reviews)
        server.finishSend()
        _ = await task.result
    }

    /// The retried follow-up keeps the trigger row's skill metadata, so the skill instructions
    /// survive compaction (the web's buildFollowUpFromSource preserves them).
    @Test func compactRetryCarriesTheUserRowsSkillMetadata() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.apply(row("u", role: "user", seq: 0, text: "Review the diff",
                    metadata: ["muxMetadata": ["agentSkillRefs": [["skillName": "code-review", "scope": "project", "source": "inline"]]]]))
        s.apply(row("a", role: "assistant", seq: 1, text: "",
                    metadata: ["error": "Context length exceeded", "errorType": "context_exceeded"]))
        let task = Task { await s.compactAndRetry(options: [:]) }
        for _ in 0..<20 { await Task.yield() }
        let body = try #require(server.bodies("workspace/sendMessage").first)
        let followUp = try #require(body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"])
        let refs = try #require(followUp["muxMetadata"]?["agentSkillRefs"]?.array?.first)
        #expect(refs["skillName"]?.string == "code-review")
        server.finishSend()
        _ = await task.result
    }

    @Test func attachmentOnlyMessageKeepsItsFiles() {
        let s = store()
        s.apply(["type": "message", "id": "u", "role": "user", "metadata": ["historySequence": 0],
                 "parts": [["type": "file", "url": "data:image/png;base64,AA", "mediaType": "image/png", "filename": "shot.png"],
                           ["type": "file", "url": "data:text/plain;base64,AA", "mediaType": "text/plain"]]])
        #expect(s.messages.first?.files == [AttachedFile(name: "shot.png", mediaType: "image/png", url: "data:image/png;base64,AA"),
                                            AttachedFile(name: "File", mediaType: "text/plain", url: "data:text/plain;base64,AA")])
        #expect(s.messages.first?.files.map(\.isImage) == [true, false])
    }
}

struct ConnectionLinkTransportTests {
    @Test(arguments: [
        ("https://devbox.example.com/?token=t", true),
        ("http://127.0.0.1:3000/?token=t", true),
        ("http://localhost:3000/?token=t", true),
        ("http://100.100.16.68:3000/?token=t", false),
        ("http://devbox.tail4e2c.ts.net:3000/?token=t", false),
        ("http://192.168.1.20:3000/?token=t", false),
        ("http://devbox.local:3000/?token=t", false),
        ("http://127.attacker.example:3000/?token=t", false),
        ("http://[::1]:3000/?token=t", true),
        ("http://[fd7a:115c:a1e0::1]:3000/?token=t", false),
    ])
    func protectedTransport(link: String, protected: Bool) throws {
        let parsed = try #require(ConnectionLink.parse(link))
        #expect(parsed.isProtectedTransport == protected)
    }

    @Test func urlStringRoundTrips() throws {
        let link = try #require(ConnectionLink.parse("http://10.0.0.2:3000/proxy/?token=a%2Bb%2Fc"))
        #expect(ConnectionLink.parse(link.urlString) == link)
    }
}
