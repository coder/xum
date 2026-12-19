import Foundation
import Testing
import Observation
@testable import Xum

struct ChatActivityTests {
    @Test func autoRetryEventsBecomeAStatus() {
        let s = AutoRetryStatus(event: ["type": "auto-retry-scheduled", "attempt": 2, "scheduledAt": 1_000_000, "delayMs": 20_000])
        #expect(s == .scheduled(attempt: 2, retryAt: Date(timeIntervalSince1970: 1020)))
        #expect(s?.isActive == true)
        #expect(AutoRetryStatus(event: ["type": "auto-retry-abandoned", "reason": "user_interrupt"])?.isActive == false)
        #expect(AutoRetryStatus(event: ["type": "stream-start"]) == nil)
    }

    @Test func countdownRoundsUpAndEndsAtZero() {
        let at = Date(timeIntervalSince1970: 100)
        let s = AutoRetryStatus.scheduled(attempt: 3, retryAt: at)
        #expect(s.line(now: Date(timeIntervalSince1970: 80.2)).contains("20 s"))
        #expect(!s.line(now: Date(timeIntervalSince1970: 101)).contains(" s,"))
    }

    @Test func onlyContextExceededOffersCompact() {
        #expect(StreamFailure(message: "", type: "context_exceeded").isContextFull)
        #expect(!StreamFailure(message: "", type: "rate_limit").isContextFull)
        // Transport failures share one title; an unknown type falls back to the generic one.
        #expect(StreamFailure(message: "", type: "network").title == StreamFailure(message: "", type: "server_error").title)
        #expect(StreamFailure(message: "", type: "whatever").title == StreamFailure(message: "", type: "unknown").title)
    }

    @Test func statusLineIsHiddenWithoutATurn() {
        var a = ChatActivity()
        a.isStreamingText = true
        #expect(a.phrase == nil)
    }

    @Test func statusLinePrecedence() {
        var a = ChatActivity(turnActive: true)
        let starting = a.phrase
        a.hasOutput = true
        #expect(a.phrase != starting)
        a.runningToolName = "bash"
        #expect(a.phrase == "Running bash")
        a.workspaceStatusMessage = "Running the tests"
        #expect(a.phrase == "Running the tests")
        a.runtimeDetail = "Starting Coder workspace…"
        #expect(a.phrase == "Starting Coder workspace…")
        let interrupting = { var b = a; b.interrupting = true; return b.phrase }()
        a.reconnecting = true
        a.interrupting = true
        #expect(a.phrase != interrupting)
        #expect(a.phrase == ChatActivity(turnActive: true, reconnecting: true).phrase)
    }

    @Test func liveGroupReplacesWorkButNotLifecycleFeedback() {
        var activity = ChatActivity(turnActive: true, runningToolName: "bash")
        #expect(activity.lifecyclePhrase == nil)
        activity.interrupting = true
        let stopping = activity.lifecyclePhrase
        #expect(stopping != nil)
        #expect(stopping == activity.phrase)
        activity.runningToolName = nil
        activity.isReasoning = true
        activity.reconnecting = true
        #expect(activity.lifecyclePhrase != stopping)
        #expect(activity.lifecyclePhrase == activity.phrase)
        activity.reconnecting = false
        activity.interrupting = false
        #expect(activity.lifecyclePhrase == nil)
    }

    @Test func allDocksShowWhenThereIsRoom() {
        let r = ChatDock.visible([.notSent, .queued, .connection], short: false)
        #expect(r.shown == [.connection, .queued, .notSent])
        #expect(r.hidden == 0)
    }

    @Test func shortWindowKeepsTheMostImportantDock() {
        #expect(ChatDock.visible([.connection, .queued, .notSent], short: true) == ([.connection], 2))
        #expect(ChatDock.visible([.queued, .notSent], short: true) == ([.notSent], 1))
        #expect(ChatDock.visible([.queued], short: true) == ([.queued], 0))
    }

    /// The layout loop: the decision folds or unfolds the docks, which hands their room to the
    /// transcript or takes it back, and the next layout decides again.
    private func settledShort(roomAboveComposer room: CGFloat, allDocks: CGFloat, oneDock: CGFloat) -> [Bool] {
        var docks: CGFloat = 0, expanded: CGFloat?, decisions: [Bool] = []
        for _ in 0..<6 {
            let short = ChatDock.isShort(transcript: room - docks, docks: docks, expandedDocks: expanded)
            decisions.append(short)
            docks = short ? oneDock : allDocks
            if !short { expanded = docks }
        }
        return decisions
    }

    @Test func foldingTheDocksDoesNotUnfoldThemAgain() {
        // Every dock leaves the transcript 160 pt, one dock 250 pt: above the limit.
        #expect(settledShort(roomAboveComposer: 330, allDocks: 170, oneDock: 80) == [false] + Array(repeating: true, count: 5))
        #expect(settledShort(roomAboveComposer: 500, allDocks: 170, oneDock: 80) == Array(repeating: false, count: 6))
    }

    @Test func reconnectBackoff() {
        #expect((1...6).map(ReconnectBackoff.delay(attempt:)) == [1, 2, 4, 8, 15, 15])
        #expect([64, 65, Int.max].map(ReconnectBackoff.delay(attempt:)) == [15, 15, 15])
    }
}

struct AgentAndModelPickerTests {
    @Test func agentMenuFallsBackToExecAndPlan() {
        #expect(AgentDescriptor.menuSections(nil).builtIn.map(\.id) == ["exec", "plan"])
        #expect(AgentDescriptor.menuSections([]).builtIn.map(\.id) == ["exec", "plan"])
    }

    @Test func agentMenuKeepsSelectableAgentsAndSplitsCustomOnes() {
        let list: [JSONValue] = [
            ["id": "exec", "name": "Exec", "scope": "built-in", "uiSelectable": true],
            ["id": "compact", "name": "Compact", "scope": "built-in", "uiSelectable": false],
            ["id": "review", "name": "Review", "scope": "project", "uiSelectable": true, "uiColor": "#22c55e"],
            ["id": "mine", "name": "Mine", "scope": "global", "uiSelectable": true, "uiColor": "var(--color-x)"],
        ]
        let agents = list.compactMap(AgentDescriptor.init(json:))
        let sections = AgentDescriptor.menuSections(agents)
        #expect(sections.builtIn.map(\.id) == ["exec"])
        #expect(sections.custom.map(\.id) == ["review", "mine"])
        #expect(sections.custom.map(\.tag) == ["Project", "Yours"])
        #expect(agents[2].colorHex == "#22c55e")
        #expect(agents[3].colorHex == nil)
    }

    @Test func scratchDiscoversIndependentlyOfTheSelectedProject() {
        let scratch = NewChatView.StartFrom.scratch
        #expect(scratch.agentPath("/repo") == scratch.agentPath(nil))
        #expect(scratch.agentPath(nil) != nil)
        #expect(NewChatView.StartFrom.workspace.agentPath("/repo") == "/repo")
        #expect(NewChatView.StartFrom.fork.agentPath("/another") == "/another")
    }

    @Test func changingProjectsPreservesAnAgentUntilDiscoveryRulesItOut() {
        let shared = AgentDescriptor(id: "mine", name: "Mine", scope: .global)
        let agents = AgentDescriptor.fallback + [shared]
        #expect(AgentDescriptor.selection("mine", preferred: "exec", afterDiscovery: nil) == "mine")
        #expect(AgentDescriptor.selection("mine", preferred: "exec", afterDiscovery: agents) == "mine")
        #expect(AgentDescriptor.selection("old", preferred: "mine", afterDiscovery: agents) == "mine")
        #expect(AgentDescriptor.selection("old", preferred: "mine", afterDiscovery: AgentDescriptor.fallback) == "exec")
    }

    @Test func modelSearchKeepsServerOrderAndMatchesIdsAliasesAndNames() {
        let catalog = ["anthropic:claude-opus-5-5", "openai:gpt-6-luna", "anthropic:claude-sonnet-5-5", "google:gemini-3.1-pro-preview"]
        #expect(ModelCatalog.filtered(catalog, query: "") == catalog)
        // Only the alias "gemini-pro" contains this query.
        #expect(ModelCatalog.filtered(catalog, query: "gemini-pro") == ["google:gemini-3.1-pro-preview"])
        #expect(ModelCatalog.filtered(catalog, query: "claude") == ["anthropic:claude-opus-5-5", "anthropic:claude-sonnet-5-5"])
        #expect(ModelCatalog.filtered(catalog, query: "opus 5.5") == ["anthropic:claude-opus-5-5"])
        #expect(ModelCatalog.filtered(catalog, query: "luna") == ["openai:gpt-6-luna"])
        #expect(ModelCatalog.filtered(catalog, query: "nothing").isEmpty)
    }

    @Test func modelSearchCombinesProviderDisplayNameVersionAndAliasInAnyOrder() {
        let direct = "openai:gpt-6.3-astra"
        let routed = "openrouter:openai/gpt-6.3-astra"
        let gemini = "google-vertex:gemini-3.1-pro-preview"
        let gateway = "openrouter:google/gemini-3.1-pro-preview"
        let catalog = [routed, "openai:gpt-6.2-astra", direct, "openai:gpt-6.2-sol", gemini, gateway]
        #expect(ModelCatalog.filtered(catalog, query: "  ASTRA  6.3  gpt ") == [routed, direct])
        #expect(ModelCatalog.filtered(catalog, query: "OpenRouter astra") == [routed])
        #expect(ModelCatalog.filtered(catalog, query: "Vertex AI 3.1") == [gemini])
        #expect(ModelCatalog.filtered(catalog, query: "gemini-pro openrouter") == [gateway])
        #expect(ModelCatalog.filtered(catalog, query: "astra sol").isEmpty)
    }

    @Test func providerIsNamedOnlyWhereTwoRowsShareAModelName() {
        let shared = ModelCatalog.sharedNames(["anthropic:claude-opus-5-5", "openrouter:claude-opus-5-5", "openai:gpt-6-luna"])
        #expect(shared == ["claude-opus-5-5"])
    }
}

@MainActor
struct ChatStoreTurnTests {
    private func store(_ server: FakeServer = FakeServer()) -> ChatStore {
        ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                  call: { try await server.call($0, $1) })
    }

    private func row(_ id: String, _ role: String, _ text: String, metadata: [String: JSONValue] = [:]) -> JSONValue {
        ["type": "message", "id": .string(id), "role": .string(role),
         "parts": [["type": "text", "text": .string(text)]], "metadata": .object(metadata)]
    }

    @Test func reconnectKeepsTheTranscriptUntilTheReplayCatchesUp() {
        let s = store()
        s.apply(row("u1", "user", "hi"))
        s.apply(row("a1", "assistant", "hello"))
        s.apply(["type": "caught-up"])
        s.beginReplay()
        #expect(s.hasLoaded)
        #expect(s.messages.map(\.id) == ["u1", "a1"])
        s.apply(row("u1", "user", "hi"))
        #expect(s.messages.map(\.id) == ["u1", "a1"])
        s.apply(row("a1", "assistant", "hello"))
        s.apply(row("u2", "user", "more"))
        s.apply(["type": "caught-up"])
        #expect(s.messages.map(\.id) == ["u1", "a1", "u2"])
    }

    @Test func firstLoadShowsNothingUntilCaughtUp() {
        let s = store()
        s.beginReplay()
        s.apply(row("u1", "user", "hi"))
        #expect(!s.hasLoaded)
    }

    private nonisolated final class Flag: @unchecked Sendable { nonisolated(unsafe) var fired = false }

    private func watchTranscript(_ s: ChatStore) -> Flag {
        let flag = Flag()
        withObservationTracking { _ = (s.messages, s.structuralMessages) } onChange: { flag.fired = true }
        return flag
    }

    /// Each replayed row used to re-render the hidden transcript; a long chat took seconds to open.
    @Test func aReplayPublishesItsRowsOnceItCatchesUp() {
        let s = store()
        s.beginReplay()
        let early = watchTranscript(s)
        s.apply(row("u1", "user", "hi"))
        s.apply(row("a1", "assistant", "hello"))
        #expect(!early.fired)
        s.apply(["type": "caught-up"])
        #expect(early.fired)
        #expect(s.messages.map(\.id) == ["u1", "a1"])
        let live = watchTranscript(s)
        s.apply(row("u2", "user", "more"))
        #expect(live.fired)
    }

    @Test func aFailedReplayPublishesWhatItHas() {
        let s = store()
        s.beginReplay()
        s.apply(row("u1", "user", "hi"))
        let early = watchTranscript(s)
        s.apply(["type": "caught-up", "historyReplayStatus": "failed"])
        #expect(early.fired)
        #expect(s.messages.map(\.id) == ["u1"])
    }

    @Test func persistedErrorAndPartialRowsCarryTheirState() {
        let s = store()
        s.apply(row("a1", "assistant", "cut", metadata: ["partial": true]))
        s.apply(row("a2", "assistant", "", metadata: ["error": "slow down", "errorType": "rate_limit"]))
        s.apply(["type": "caught-up"])
        #expect(s.messages[0].isPartial)
        #expect(s.messages[0].failure == nil)
        #expect(s.messages[1].failure == StreamFailure(message: "slow down", type: "rate_limit"))
    }

    @Test func aChatWhoseNewestRowFailedIsStoppedUntilANewTurnFollows() {
        let s = store()
        s.apply(row("u1", "user", "hi"))
        s.apply(row("a1", "assistant", "", metadata: ["error": "slow down", "errorType": "rate_limit"]))
        s.apply(["type": "caught-up"])
        #expect(WorkspaceListStore.observation(s).attention == .error("slow down"))
        s.apply(row("u2", "user", "again"))
        s.apply(row("a2", "assistant", "done"))
        #expect(WorkspaceListStore.observation(s).attention == nil)
    }

    @Test func liveStreamErrorMarksItsMessageAndEndsTheTurn() {
        let s = store()
        s.apply(["type": "caught-up"])
        s.apply(["type": "stream-start", "messageId": "m", "model": "x", "startTime": 0, "historySequence": 1])
        #expect(s.isStreaming)
        s.apply(["type": "stream-error", "messageId": "m", "error": "overloaded", "errorType": "server_error"])
        #expect(!s.isStreaming)
        #expect(s.messages.last?.failure?.type == "server_error")
    }

    @Test func autoRetryClearsWhenTheNextStreamStarts() {
        let s = store()
        s.apply(["type": "caught-up"])
        s.apply(["type": "auto-retry-scheduled", "attempt": 1, "scheduledAt": 0, "delayMs": 1000])
        #expect(s.autoRetry?.isActive == true)
        s.apply(["type": "stream-start", "messageId": "m", "model": "x", "startTime": 0, "historySequence": 1])
        #expect(s.autoRetry == nil)
    }

    @Test func stopRetryingInterruptsWithAutoRetryOff() async {
        let server = FakeServer()
        let s = store(server)
        await s.stopRetrying()
        let call = server.calls.last { $0.procedure == "workspace/interruptStream" }
        #expect(call?.body?["options"]?["disableAutoRetry"]?.bool == true)
    }

    @Test func retryTurnsAutoRetryOnForOneAttemptThenResumes() async {
        let server = FakeServer()
        let s = store(server)
        await s.retry(options: ["model": "x"])
        let names = server.calls.map(\.procedure).filter { $0.hasPrefix("workspace/") }
        #expect(names.prefix(2) == ["workspace/setAutoRetryEnabled", "workspace/resumeStream"])
        #expect(server.calls.first { $0.procedure == "workspace/setAutoRetryEnabled" }?.body?["persist"]?.bool == false)
    }

    @Test func removingTheQueuedMessageClearsTheQueueWithoutRestoringIt() async {
        let server = FakeServer()
        let s = store(server)
        s.apply(["type": "queued-message-changed", "workspaceId": "ws", "hasQueuedMessages": true,
                 "queuedMessages": ["later"], "displayText": "later"])
        await s.removeQueued()
        #expect(server.calls.contains { $0.procedure == "workspace/clearQueue" })
        #expect(s.draft.text.isEmpty)
    }
}

@MainActor
struct ChatStoreReplayOrderTests {
    @Test func replayedErrorBeforeTheHistoryLandsOnItsRowInPlace() {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"))
        s.apply(["type": "stream-error", "messageId": "a1", "error": "slow down", "errorType": "rate_limit", "replay": true])
        s.apply(["type": "message", "id": "u1", "role": "user", "parts": [["type": "text", "text": "hi"]], "metadata": [:]])
        s.apply(["type": "message", "id": "a1", "role": "assistant", "parts": [["type": "text", "text": "…"]], "metadata": ["partial": true]])
        s.apply(["type": "caught-up"])
        #expect(s.messages.map(\.id) == ["u1", "a1"])
        #expect(s.messages.last?.failure?.type == "rate_limit")
        #expect(!s.isStreaming)
    }
}

@MainActor
struct ChatStoreLiveUsageTests {
    @Test func liveUsageFollowsTheRunningTurnOnlyUntilItEnds() {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"))
        s.apply(["type": "caught-up"])
        s.apply(["type": "stream-start", "workspaceId": "ws", "messageId": "a1", "model": "anthropic:m", "historySequence": 1])
        #expect(s.liveUsage == nil)
        s.apply(["type": "usage-delta", "workspaceId": "ws", "messageId": "a1", "usage": ["inputTokens": 300],
                 "cumulativeUsage": ["inputTokens": 500, "cachedInputTokens": 300, "outputTokens": 9],
                 "cumulativeProviderMetadata": ["anthropic": ["cacheCreationInputTokens": 150]]])
        let live = s.liveUsage
        #expect(live?.model == "anthropic:m")
        #expect([live?.input.tokens, live?.cached.tokens, live?.cacheCreate.tokens, live?.output.tokens] == [50, 300, 150, 9])
        s.apply(["type": "stream-end", "workspaceId": "ws", "messageId": "a1", "parts": [], "metadata": [:]])
        #expect(s.liveUsage == nil)
    }
}

@MainActor
struct ChatStoreDeltaCoalescingTests {
    private func store() -> ChatStore {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"))
        s.receive(["type": "caught-up"])
        s.receive(["type": "stream-start", "messageId": "a1", "model": "m", "historySequence": 1])
        return s
    }

    @Test func deltasWaitAndApplyTogether() async throws {
        let s = store()
        s.receive(["type": "stream-delta", "messageId": "a1", "delta": "Hel"])
        s.receive(["type": "stream-delta", "messageId": "a1", "delta": "lo"])
        #expect(s.messages.last?.text == "")
        try await Task.sleep(for: ChatStore.deltaInterval * 4)
        #expect(s.messages.last?.text == "Hello")
    }

    @Test func anotherEventAppliesHeldDeltasFirst() {
        let s = store()
        s.receive(["type": "reasoning-delta", "messageId": "a1", "delta": "think"])
        s.receive(["type": "stream-delta", "messageId": "a1", "delta": "Hi"])
        s.receive(["type": "tool-call-start", "messageId": "a1", "toolCallId": "t1", "toolName": "bash", "args": [:]])
        s.receive(["type": "stream-delta", "messageId": "a1", "delta": " there"])
        s.receive(["type": "stream-end", "messageId": "a1", "metadata": [:]])
        let parts = s.messages.last?.parts.map(\.id) ?? []
        #expect(parts == ["a1-r0", "a1-t1", "t1", "a1-t3"])
        #expect(s.messages.last?.text == "Hi there")
        #expect(!s.isStreaming)
    }

    @Test func aNewReplayDropsHeldDeltas() async throws {
        let s = store()
        s.receive(["type": "stream-delta", "messageId": "a1", "delta": "stale"])
        s.beginReplay()
        s.receive(["type": "message", "id": "a1", "role": "assistant", "parts": [["type": "text", "text": "fresh"]], "metadata": [:]])
        s.receive(["type": "caught-up"])
        try await Task.sleep(for: ChatStore.deltaInterval * 4)
        #expect(s.messages.map(\.text) == ["fresh"])
    }

    @Test func aRewindTakesBackOnlyThePartsInItsWindow() {
        let s = store()
        s.receive(["type": "tool-call-start", "messageId": "a1", "toolCallId": "t1", "toolName": "bash", "args": [:], "timestamp": 10])
        s.receive(["type": "reasoning-delta", "messageId": "a1", "delta": "refused thought", "timestamp": 20])
        s.receive(["type": "stream-delta", "messageId": "a1", "delta": "refused text", "timestamp": 30])
        s.receive(["type": "stream-rewind", "messageId": "a1", "fromTimestamp": 20, "timestamp": 40])
        s.receive(["type": "stream-delta", "messageId": "a1", "delta": "fallback text", "timestamp": 50])
        // A reconnect can deliver the same rewind again, after the fallback's parts.
        s.receive(["type": "stream-rewind", "messageId": "a1", "replay": true, "fromTimestamp": 20, "timestamp": 40])
        #expect(s.messages.last?.parts.map(\.id) == ["t1", "a1-t1"])
        #expect(s.messages.last?.text == "fallback text")
    }
}

@MainActor
struct ChatStoreStructureObservationTests {
    /// Whether `apply(ev)` notifies an observer of `read`.
    private func notifies(_ s: ChatStore, _ read: @escaping () -> Void, after ev: JSONValue) -> Bool {
        nonisolated final class Flag: @unchecked Sendable { var fired = false }
        let flag = Flag()
        withObservationTracking(read) { flag.fired = true }
        s.apply(ev)
        return flag.fired
    }

    @Test func textDeltasDoNotNotifyStructuralReaders() {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"))
        s.apply(["type": "caught-up"])
        s.apply(["type": "stream-start", "messageId": "a1", "model": "m", "historySequence": 1])
        let structural = { _ = s.pendingQuestion; _ = s.todos; _ = s.latestPlanToolId; _ = s.lastModel }
        #expect(!notifies(s, structural, after: ["type": "stream-delta", "messageId": "a1", "delta": "Hi"]))
        #expect(!notifies(s, structural, after: ["type": "reasoning-delta", "messageId": "a1", "delta": "hm"]))
        #expect(notifies(s, { _ = s.messages }, after: ["type": "stream-delta", "messageId": "a1", "delta": "!"]))
        #expect(notifies(s, structural, after: ["type": "tool-call-start", "messageId": "a1", "toolCallId": "t1", "toolName": "todo_write",
                                                "args": ["todos": [["content": "x", "status": "pending"]]]]))
        #expect(s.todos.map(\.content) == ["x"])
    }
}
