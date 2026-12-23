import Foundation
import Testing
@testable import Xum

/// A fake server that holds the replies of `held` procedures until the test releases them, in any
/// order; every other procedure answers from `replies` (else `null`) at once.
actor HeldNet {
    private let held: Set<String>
    private let replies: [String: JSONValue]
    private var waiting: [(procedure: String, reply: CheckedContinuation<(Int, JSONValue), Never>)] = []
    private(set) var sent: [(procedure: String, body: JSONValue?)] = []

    init(held: Set<String>, replies: [String: JSONValue] = [:]) {
        self.held = held
        self.replies = replies
    }

    nonisolated var transport: HTTPTransport {
        HTTPTransport { req in
            let (code, body) = await self.answer(req)
            let data = (try? JSONEncoder().encode(body)) ?? Data()
            return (data, HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
    }

    private func answer(_ req: URLRequest) async -> (Int, JSONValue) {
        let procedure = String(req.url!.path.dropFirst("/api/".count))
        sent.append((procedure, req.httpBody.flatMap(JSONValue.parse)))
        guard held.contains(procedure) else { return (200, replies[procedure] ?? .null) }
        return await withCheckedContinuation { waiting.append((procedure, $0)) }
    }

    func count(_ procedure: String) -> Int { sent.filter { $0.procedure == procedure }.count }

    /// Waits (up to `ms` milliseconds) until `n` requests of `procedure` are held.
    func waitFor(_ procedure: String, _ n: Int = 1, ms: Int = 2000) async throws {
        for _ in 0..<ms {
            if waiting.filter({ $0.procedure == procedure }).count >= n { return }
            try await Task.sleep(nanoseconds: 1_000_000)
        }
        throw CancellationError()
    }

    /// Answers the oldest (or newest) held request of `procedure`.
    func release(_ procedure: String, _ body: JSONValue = .null, status: Int = 200, newest: Bool = false) {
        let matches = waiting.indices.filter { waiting[$0].procedure == procedure }
        guard let i = newest ? matches.last : matches.first else { return }
        waiting.remove(at: i).reply.resume(returning: (status, body))
    }

    func releaseAll(_ procedure: String, _ body: JSONValue = .null, status: Int = 200) {
        while waiting.contains(where: { $0.procedure == procedure }) { release(procedure, body, status: status) }
    }
}

@MainActor
@Suite(.timeLimit(.minutes(1)))
struct WorkspaceListMergeTests {
    private func store(_ net: HeldNet, _ ws: [JSONValue] = []) -> WorkspaceListStore {
        let s = WorkspaceListStore(client: APIClient(baseURL: URL(string: "http://127.0.0.1:1/")!, credential: nil, transport: net.transport), defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!)
        ws.compactMap(Workspace.init(json:)).forEach(s.upsert)
        return s
    }

    @Test func aWorkspaceInAProjectMadeElsewhereKeepsItsSectionWhenAnOlderProjectListAnswers() async throws {
        let w = workspaceJSON("w1", project: "/p/new")
        let net = HeldNet(held: ["projects/list"], replies: ["workspace/list": [w], "workspace/activity/list": [:]])
        let s = store(net)
        let refresh = Task { await s.refresh() }
        try await net.waitFor("projects/list")
        // The desktop made project /p/new after the server read its project list.
        s.applyMetadata(["type": "snapshot", "workspaces": [w]])
        await net.release("projects/list", [["/p/app", [:]]])
        await refresh.value
        #expect(s.sections.flatMap(\.allItems).map(\.id) == ["w1"])
    }

    /// The web's syncProjects after a Settings write: New Chat reads the shared project configs.
    @Test func syncingProjectsAfterASettingsWriteReplacesTheSharedConfigsAndTrust() async throws {
        let net = HeldNet(held: ["projects/list"], replies: ["projects/setTrust": ["success": true]])
        let s = store(net)
        let trust = Task { try await s.trust("/p/app") }
        try await net.waitFor("projects/list")
        await net.release("projects/list", [["/p/app", ["trusted": true]]])
        try await trust.value
        #expect(s.isTrusted("/p/app") == true)
        // Settings turned trust off and set a default isolation.
        let sync = Task { await s.syncProjects() }
        try await net.waitFor("projects/list")
        await net.release("projects/list", [["/p/app", ["trusted": false, "defaultIsolation": "worktree"]]])
        await sync.value
        #expect(s.isTrusted("/p/app") == false)
        #expect(s.projectConfigs["/p/app"]?["defaultIsolation"] == "worktree")
    }

    @Test func aLostPinReplyDoesNotUndoTheServersNewerState() async throws {
        let net = HeldNet(held: ["workspace/setPinned"])
        let s = store(net, [workspaceJSON("w1")])
        let pin = Task { try await s.setPinned("w1", true) }
        try await net.waitFor("workspace/setPinned")
        // The server pinned it and said so on the metadata stream; only the reply is lost.
        s.applyMetadata(["type": "update", "workspaceId": "w1", "metadata": workspaceJSON("w1", pinnedAt: "2030-01-01T00:00:00.000Z")])
        await net.release("workspace/setPinned", status: 503)
        _ = await pin.result
        #expect(s.workspace("w1")?.pinnedAt == "2030-01-01T00:00:00.000Z")
    }

    @Test func aSecondPinTapWhileTheFirstIsInFlightSendsNothing() async throws {
        let net = HeldNet(held: ["workspace/setPinned"])
        let s = store(net, [workspaceJSON("w1")])
        let pin = Task { try await s.setPinned("w1", true) }
        try await net.waitFor("workspace/setPinned")
        let unpin = Task { try await s.setPinned("w1", false) }
        try? await net.waitFor("workspace/setPinned", 2, ms: 200)
        await net.releaseAll("workspace/setPinned", status: 503)
        _ = await pin.result
        _ = await unpin.result
        #expect(await net.count("workspace/setPinned") == 1)
        // Both refused: the row is back where the server has it.
        #expect(s.workspace("w1")?.isPinned == false)
    }

    @Test func aSecondArchiveWhileThePreflightRunsSendsNothing() async throws {
        let net = HeldNet(held: ["workspace/preflightArchive"])
        let s = store(net, [workspaceJSON("w1")])
        let first = Task { try await s.preflightArchive("w1") }
        try await net.waitFor("workspace/preflightArchive")
        let second = Task { try await s.preflightArchive("w1") }
        try? await net.waitFor("workspace/preflightArchive", 2, ms: 200)
        await net.releaseAll("workspace/preflightArchive", ["success": true, "data": ["kind": "ready"]])
        #expect(try await first.value == .ready)
        #expect(try await second.value == nil)
        #expect(await net.count("workspace/preflightArchive") == 1)
        // The archive itself marks the row from here; a later archive may preflight again.
        #expect(s.archiving.isEmpty)
    }

    @Test func anOlderActivityListDoesNotUndoANewerReconcile() async throws {
        let net = HeldNet(held: ["workspace/activity/list"],
                          replies: ["projects/list": [["/p/app", [:]]], "workspace/list": [workspaceJSON("w1")]])
        let s = store(net)
        let refresh = Task { await s.refresh() }
        try await net.waitFor("workspace/activity/list")
        // The activity stream reconnects; a turn started while it was down.
        let reconcile = Task { await s.reconcileActivity() }
        try await net.waitFor("workspace/activity/list", 2)
        await net.release("workspace/activity/list", ["w1": ["recency": 2, "streaming": true]], newest: true)
        await reconcile.value
        await net.release("workspace/activity/list", ["w1": ["recency": 1, "streaming": false]])
        await refresh.value
        #expect(s.activity["w1"]?.streaming == true)
    }
}

/// Chat replays the test feeds by hand, one per `workspace/onChat` subscription, in open order.
@MainActor
final class FakeChats {
    private(set) var opened: [(id: String, feed: AsyncThrowingStream<JSONValue, Error>.Continuation)] = []

    func open(_ id: String) -> AsyncThrowingStream<JSONValue, Error> {
        AsyncThrowingStream { opened.append((id, $0)) }
    }

    /// Waits (up to `ms` milliseconds) until `n` replays are open.
    func waitFor(_ n: Int, ms: Int = 2000) async throws {
        for _ in 0..<ms {
            if opened.count >= n { return }
            try await Task.sleep(nanoseconds: 1_000_000)
        }
        throw CancellationError()
    }
}

/// Waits (up to two seconds) until `condition` holds.
@MainActor
func eventually(_ condition: () -> Bool) async {
    for _ in 0..<2000 where !condition() { try? await Task.sleep(nanoseconds: 1_000_000) }
}

@MainActor
@Suite(.timeLimit(.minutes(1)))
struct InboxAttentionTests {
    private let approval: JSONValue = ["type": "bash-sandbox-approval", "toolCallId": "a", "script": "curl x", "reason": "network", "pending": true, "timestamp": 1]
    private let turnStarted: JSONValue = ["type": "activity", "workspaceId": "w1", "activity": ["recency": 1, "streaming": true]]

    private func store(_ chats: FakeChats) -> WorkspaceListStore {
        let s = WorkspaceListStore(client: APIClient(baseURL: URL(string: "http://127.0.0.1:1/")!, credential: nil),
                                   defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!)
        s.openChat = chats.open
        s.watchRetryDelay = .milliseconds(10)
        Workspace(json: workspaceJSON("w1")).map(s.upsert)
        return s
    }

    @Test func replayWaitsForApprovalsBeforeQuestionsAndReopensDeletedAnswers() {
        let replay = ChatReplay()
        replay.applyEvent(["type": "message-batch", "messages": [
            ["id": "m", "role": "assistant", "parts": [["type": "dynamic-tool", "toolName": "ask_user_question",
                "toolCallId": "q", "state": "output-available", "input": ["questions": [["question": "Which?"]]],
                "output": ["ui_only": ["ask_user_question": ["answerDelivery": "message"]]]]]],
            ["id": "u", "role": "user", "metadata": ["historySequence": 2, "muxMetadata": ["askUserQuestionAnswer": ["toolCallId": "q"]]]],
        ]])
        replay.applyEvent(["type": "caught-up"])
        #expect(WorkspaceListStore.observation(replay).attention == nil)
        replay.applyEvent(["type": "delete", "historySequences": [2]])
        replay.applyEvent(approval)
        #expect(WorkspaceListStore.observation(replay).attention == .approval("curl x"))
        replay.applyEvent(["type": "tool-call-end", "toolCallId": "a"])
        #expect(WorkspaceListStore.observation(replay).attention == .question("Which?"))
    }

    @Test func aWatcherWhoseStreamDropsIsReplacedWhileTheTurnRuns() async throws {
        let chats = FakeChats()
        let s = store(chats)
        await s.applyActivity(turnStarted)
        try await chats.waitFor(1)
        chats.opened[0].feed.finish(throwing: URLError(.networkConnectionLost))
        try await chats.waitFor(2)
        chats.opened[1].feed.yield(approval)
        chats.opened[1].feed.yield(["type": "caught-up"])
        await eventually { s.attention["w1"] != nil }
        #expect(s.attention["w1"] == .approval("curl x"))
    }

    @Test func aSlowerScanDoesNotEraseTheWatchersNewerApproval() async throws {
        let chats = FakeChats()
        let s = store(chats)
        await s.applyActivity(turnStarted)
        try await chats.waitFor(1)
        let scan = Task { await s.scan("w1") }
        try await chats.waitFor(2)
        // The watcher sees the approval before the main actor gets to the scan's older caught-up.
        chats.opened[0].feed.yield(approval)
        chats.opened[0].feed.yield(["type": "caught-up"])
        await eventually { s.attention["w1"] != nil }
        chats.opened[1].feed.yield(["type": "caught-up"])
        await scan.value
        #expect(s.attention["w1"] == .approval("curl x"))
    }
}
