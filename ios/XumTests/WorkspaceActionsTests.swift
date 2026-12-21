import Foundation
import Testing
@testable import Xum

/// Records each call and answers from `replies` (or fails with `failure`).
@MainActor
final class CallRecorder {
    var calls: [(procedure: String, body: JSONValue?)] = []
    var replies: [String: JSONValue] = [:]
    var failure: Error?

    func call(_ procedure: String, _ body: JSONValue?) async throws -> JSONValue {
        calls.append((procedure, body))
        if let failure { throw failure }
        return replies[procedure] ?? .null
    }

    var actions: WorkspaceActions { WorkspaceActions(callRaw: call) }
    func bodies(_ procedure: String) -> [JSONValue] { calls.filter { $0.procedure == procedure }.compactMap(\.body) }
}

func workspaceJSON(_ id: String, project: String = "/p/app", pinnedAt: String? = nil, parent: String? = nil,
                   kind: String? = nil, title: String? = nil, createdAt: String? = nil, heartbeat: Bool = false) -> JSONValue {
    var o: [String: JSONValue] = ["id": .string(id), "name": .string(id), "projectPath": .string(project), "projectName": "app"]
    if let pinnedAt { o["pinnedAt"] = .string(pinnedAt) }
    if let parent { o["parentWorkspaceId"] = .string(parent) }
    if let kind { o["kind"] = .string(kind) }
    if let title { o["title"] = .string(title) }
    if let createdAt { o["createdAt"] = .string(createdAt) }
    if heartbeat { o["heartbeat"] = ["enabled": .bool(true)] }
    return .object(o)
}

@MainActor
struct WorkspaceActionsTests {
    private let client = APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t")

    private func store(_ server: CallRecorder, _ ws: [JSONValue] = [], defaults: UserDefaults? = nil) -> WorkspaceListStore {
        let d = defaults ?? UserDefaults(suiteName: "test.\(UUID().uuidString)")!
        let s = WorkspaceListStore(client: client, defaults: d, actions: server.actions)
        ws.compactMap(Workspace.init(json:)).forEach(s.upsert)
        return s
    }

    @Test func aTitleEditSendsTheTrimmedTitleAndSkipsUnchangedOrEmptyOnes() async throws {
        let server = CallRecorder()
        let s = store(server, [workspaceJSON("w1", title: "Old")])
        let w = try #require(s.workspace("w1"))
        try await s.updateTitle(w, to: "  New title \n")
        try await s.updateTitle(w, to: " Old ")
        await #expect(throws: APIError.rejected("Title cannot be empty")) { try await s.updateTitle(w, to: "   ") }
        #expect(server.bodies("workspace/updateTitle") == [["workspaceId": "w1", "title": "New title"]])
    }

    @Test func pinningSendsSetPinnedAndAppendsTheRowToPinnedAtOnce() async throws {
        let server = CallRecorder()
        let s = store(server, [workspaceJSON("a", pinnedAt: "2030-01-01T00:00:00.000Z"), workspaceJSON("b")])
        try await s.setPinned("b", true)
        #expect(server.bodies("workspace/setPinned") == [["workspaceId": "b", "pinned": true]])
        // A new pin sorts after every existing pin, even one dated in the future.
        #expect(s.sections.first?.allItems.map(\.id) == ["a", "b"])
        try await s.setPinned("a", false)
        #expect(server.bodies("workspace/setPinned").last == ["workspaceId": "a", "pinned": false])
        // Pinned rows lead their own section (the web's comparePinnedPlacement).
        #expect(s.sections.first?.allItems.map(\.id) == ["b", "a"])
    }

    @Test func pinMovesOnlyUseTheVisibleNeighborsAndKeepOtherMenuActions() async throws {
        let server = CallRecorder()
        let list = store(server, [workspaceJSON("a", pinnedAt: "2026-01-01T00:00:00.000Z"),
                                  workspaceJSON("hidden", pinnedAt: "2026-01-02T00:00:00.000Z"),
                                  workspaceJSON("b", pinnedAt: "2026-01-03T00:00:00.000Z"),
                                  workspaceJSON("c", pinnedAt: "2026-01-04T00:00:00.000Z"), workspaceJSON("recent")])
        let rows = try #require(list.listSections.first).allItems.filter { $0.id != "hidden" }
        try #require(rows.map(\.id) == ["a", "b", "c", "recent"])
        #expect(WorkspaceAction.pinnedMoves(in: rows, at: 0) == [.movePinnedDown(after: "b")])
        let moves = WorkspaceAction.pinnedMoves(in: rows, at: 1)
        #expect(moves == [.movePinnedUp(before: "a"), .movePinnedDown(after: "c")])
        let groups = WorkspaceAction.groups(rows[1], unread: true, pinnedMoves: moves)
        #expect(groups.first == [.togglePinned] + moves)
        #expect(groups.joined().contains(.rename))
        #expect(WorkspaceAction.pinnedMoves(in: rows, at: 2) == [.movePinnedUp(before: "b")])
        #expect(WorkspaceAction.pinnedMoves(in: rows, at: 3).isEmpty)
        try await list.movePinned("b", before: "a")
        #expect(server.bodies("workspace/reorderPinned") == [["workspaceIds": ["b", "a"]]])
    }

    @Test func aRefusedMoveKeepsTheOrderAndStaleMenuActionsAreIgnored() async throws {
        let server = CallRecorder()
        let list = store(server, [workspaceJSON("a", pinnedAt: "2026-01-01T00:00:00.000Z"),
                                  workspaceJSON("b", pinnedAt: "2026-01-02T00:00:00.000Z")])
        server.failure = APIError.rejected("Offline")
        await #expect(throws: APIError.self) { try await list.movePinned("b", before: "a") }
        #expect(list.listSections.first?.items.map(\.id) == ["a", "b"])
        #expect(list.pinning.isEmpty)
        try await list.movePinned("a", before: "b")
        list.upsert(try #require(Workspace(json: workspaceJSON("b"))))
        try await list.movePinned("b", before: "a")
        #expect(server.bodies("workspace/reorderPinned").count == 1)
    }

    @Test func aRefusedPinPutsTheRowBack() async {
        let server = CallRecorder()
        server.failure = APIError.rejected("Sub-agent chats cannot be pinned")
        let s = store(server, [workspaceJSON("b")])
        await #expect(throws: APIError.self) { try await s.setPinned("b", true) }
        #expect(s.workspace("b")?.isPinned == false)
        #expect(s.sections.map(\.id) == ["project:/p/app"])
    }

    @Test func generateTitleSendsTheWorkspaceId() async throws {
        let server = CallRecorder()
        let s = store(server, [workspaceJSON("w1")])
        try await s.regenerateTitle("w1")
        #expect(server.bodies("workspace/regenerateTitle") == [["workspaceId": "w1"]])
    }

    @Test func archiveAsksFirstAndSendsTheAcknowledgedPathsOnConfirm() async throws {
        let server = CallRecorder()
        let confirmation: JSONValue = ["kind": "confirm-lossy-untracked-files", "paths": ["a.txt"],
                                       "subagents": [["workspaceId": "sub1", "paths": ["b.txt"]]]]
        server.replies["workspace/archive"] = ["success": true, "data": confirmation]
        guard case .needsConfirmation(let c) = try await server.actions.archive("w1") else { Issue.record("no confirmation"); return }
        server.replies["workspace/archive"] = ["success": true, "data": ["kind": "archived"]]
        guard case .archived = try await server.actions.archive("w1", acknowledging: c) else { Issue.record("not archived"); return }
        #expect(server.bodies("workspace/archive") == [
            ["workspaceId": "w1"],
            ["workspaceId": "w1", "acknowledgedUntrackedPaths": ["a.txt"], "acknowledgedSubagentUntrackedPaths": ["sub1": ["b.txt"]]],
        ])
    }

    @Test func archiveReviewsUnknownRecordsOnceAndRetainsFileConsent() async throws {
        let server = CallRecorder()
        let unknown: JSONValue = ["recordPath": "/record", "state": "unknown", "reason": "missing"]
        let refusal: JSONValue = ["success": false, "error": "blocked", "backgroundProcesses": [unknown]]
        server.replies["workspace/archive"] = refusal
        let files: JSONValue = ["paths": ["a.txt"]]
        guard case .unknownProcesses(let records) = try await server.actions.archive("w1", acknowledging: files) else {
            Issue.record("no review"); return
        }
        await #expect(throws: APIError.self) {
            try await server.actions.archive("w1", acknowledging: files, processRecords: records.map(\.recordPath))
        }
        #expect(server.bodies("workspace/archive").last == ["workspaceId": "w1", "acknowledgedUntrackedPaths": ["a.txt"],
                                                          "acknowledgedUnknownProcessRecords": ["/record"]])
        server.replies["workspace/archive"] = refusal.setting("backgroundProcesses", [unknown, ["recordPath": "/live", "state": "running"]])
        await #expect(throws: APIError.self) { try await server.actions.archive("w1") }
    }

    @Test func unarchiveAndTheArchivedListUseTheWebsInputs() async throws {
        let server = CallRecorder()
        server.replies["workspace/list"] = [workspaceJSON("old")]
        let archived = try await server.actions.listArchived()
        try await server.actions.unarchive("old")
        #expect(archived.map(\.id) == ["old"])
        #expect(server.bodies("workspace/list") == [["archived": true]])
        #expect(server.bodies("workspace/unarchive") == [["workspaceId": "old"]])
    }

    @Test func storageBatchesOnlyKeptWorktreesAndNeverGuessesDiskUsage() async throws {
        let server = CallRecorder()
        func archived(_ id: String, runtime: JSONValue = ["type": "worktree"]) -> JSONValue {
            workspaceJSON(id).setting("runtimeConfig", runtime).setting("archivedAt", "2026-10-12T00:00:00Z").setting("namedWorkspacePath", "/checkout")
        }
        server.replies["workspace/list"] = [
            archived("kept"), archived("legacy", runtime: ["type": "local", "srcBaseDir": ""]),
            archived("missing"), archived("unsupported"), archived("failed"), archived("omitted"),
            archived("local", runtime: ["type": "local"]), archived("remote", runtime: ["type": "ssh"]),
            archived("gone").setting("transcriptOnly", true), archived("shared").setting("taskIsolation", "none"),
            archived("removing").setting("isRemoving", true), archived("starting").setting("isInitializing", true),
            archived("foreign").setting("projects", [["projectPath": "/other"]]),
            archived("live").setting("unarchivedAt", "2026-10-13T00:00:00Z"), archived("scratch").setting("kind", "scratch"),
        ]
        server.replies["workspace/getStorageStatuses"] = [
            "kept": ["status": "ok", "allocatedBytes": 80, "apparentBytes": 125, "privateBytes": 60, "sharedBytes": 20, "reclaimableEstimateBytes": 60],
            "legacy": ["status": "ok", "apparentBytes": 100, "privateBytes": .null, "sharedBytes": 0], "missing": ["status": "missing"],
            "unsupported": ["status": "unsupported"], "failed": ["status": "unknown", "error": "denied"],
        ]
        let items = try await server.actions.listArchived()
        #expect(server.bodies("workspace/getStorageStatuses").isEmpty)
        let statuses = try await server.actions.storageStatuses(items)
        #expect(server.bodies("workspace/getStorageStatuses") == [["workspaceIds": ["kept", "legacy", "missing", "unsupported", "failed", "omitted"]]])
        #expect(statuses == ["kept": .measured(allocated: 80, apparent: 125, privateBytes: 60, shared: 20, reclaimableEstimate: 60),
                             "legacy": .measured(allocated: nil, apparent: 100, privateBytes: nil, shared: 0, reclaimableEstimate: nil),
                             "missing": .missing, "unsupported": .unsupported, "failed": .unknown("denied"), "omitted": .unknown(nil)])
        server.failure = APIError.transport("offline")
        await #expect(throws: APIError.transport("offline")) { try await server.actions.storageStatuses(items) }
    }

    @Test func cancelledStorageRequestsDiscardLateResults() async throws {
        let server = FakeServer()
        let route = "workspace/getStorageStatuses"
        server.held.insert(route)
        server.answers[route] = ["kept": ["status": "ok", "allocatedBytes": 1]]
        let actions = WorkspaceActions(callRaw: server.call)
        let item = try #require(Workspace(json: ["id": "kept", "runtimeConfig": ["type": "worktree"], "namedWorkspacePath": "/checkout",
                                                 "archivedAt": "2026-10-12T00:00:00Z"]))
        let request = Task { try await actions.storageStatuses([item]) }
        await demoWait { !server.bodies(route).isEmpty }
        #expect(server.bodies(route).count == 1)
        request.cancel()
        server.release(route)
        await #expect(throws: CancellationError.self) { try await request.value }
    }

    @Test func cleanupDistinguishesRunsFromNoOpsAndMalformedReplies() async throws {
        let server = CallRecorder()
        server.replies["workspace/runCleanup"] = ["success": true, "data": ["ran": true]]
        #expect(try await server.actions.runCleanup("old") == .ran)
        #expect(server.bodies("workspace/runCleanup") == [["workspaceId": "old"]])
        #expect(server.bodies("workspace/getStorageStatuses").isEmpty)
        server.replies["workspace/runCleanup"] = ["success": true, "data": ["ran": false]]
        #expect(try await server.actions.runCleanup("old") == .skipped)
        server.replies["workspace/runCleanup"] = ["success": true, "data": [:]]
        await #expect(throws: APIError.decoding) { try await server.actions.runCleanup("old") }
    }

    @Test func aResponseForkNamesTheMessageAndAWorkspaceForkDoesNot() async throws {
        let server = CallRecorder()
        server.replies["workspace/fork"] = ["success": true, "metadata": workspaceJSON("fork1"), "projectPath": "/p/app"]
        let fork = try await server.actions.fork("w1", sourceMessageId: "msg-7")
        _ = try await server.actions.fork("w1")
        #expect(fork.id == "fork1")
        // chatCommands.forkWorkspace: no newName, and no auto title without a start message.
        #expect(server.bodies("workspace/fork") == [
            ["sourceWorkspaceId": "w1", "sourceMessageId": "msg-7", "pendingAutoTitle": false],
            ["sourceWorkspaceId": "w1", "pendingAutoTitle": false],
        ])
    }

    @Test func aRefusedForkReportsTheServersError() async {
        let server = CallRecorder()
        server.replies["workspace/fork"] = ["success": false, "error": "Scratch chats cannot be forked"]
        await #expect(throws: APIError.rejected("Scratch chats cannot be forked")) { try await server.actions.fork("w1") }
    }

    /// chatCommands.openSideChat: only the parent goes to the server, which answers the side chat.
    @Test func aSideChatIsCreatedFromItsParent() async throws {
        let server = CallRecorder()
        server.replies["workspace/createSideChat"] = ["success": true, "metadata": .object(
            workspaceJSON("side1").object!.merging(["sideChatParentWorkspaceId": "w1"]) { a, _ in a })]
        let side = try await server.actions.createSideChat("w1")
        #expect(side.id == "side1" && side.isSideChat && side.parentWorkspaceId == "w1")
        #expect(server.bodies("workspace/createSideChat") == [["parentWorkspaceId": "w1"]])

        server.replies["workspace/createSideChat"] = ["success": false, "error": "Side chats cannot be nested."]
        await #expect(throws: APIError.rejected("Side chats cannot be nested.")) { try await server.actions.createSideChat("side1") }
    }

    @Test func unreadFollowsTheWebsReadMarker() {
        let recency = Date(timeIntervalSince1970: 1_000)
        // No marker yet means read (useWorkspaceUnread never coerces a missing marker to 0).
        #expect(!WorkspaceListStore.isUnread(recency: recency, lastRead: nil))
        #expect(WorkspaceListStore.isUnread(recency: recency, lastRead: 0))
        #expect(!WorkspaceListStore.isUnread(recency: recency, lastRead: 1_000_000))
        #expect(!WorkspaceListStore.isUnread(recency: nil, lastRead: 0))
    }

    @Test func readMarkersPersistPerServer() {
        let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
        let server = CallRecorder()
        store(server, defaults: defaults).markUnread("w1")
        #expect(store(server, defaults: defaults).lastRead["w1"] == 0)
        let other = WorkspaceListStore(client: APIClient(baseURL: URL(string: "http://10.0.0.2:3000")!, token: "t"), defaults: defaults)
        #expect(other.lastRead["w1"] == nil)
    }

    @Test func readMarkersSurviveAFailoverToAnotherAddressOfTheServer() {
        let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
        func list(_ url: String, _ id: String) -> WorkspaceListStore {
            WorkspaceListStore(client: APIClient(baseURL: URL(string: url)!, token: "t"), serverID: id, defaults: defaults)
        }
        // A marker an older build kept by address is still read.
        defaults.set(["w0": 5.0], forKey: "xum.lastRead.http://10.0.0.1:3000")
        let first = list("http://10.0.0.1:3000", "s1")
        #expect(first.lastRead["w0"] == 5)
        first.markUnread("w1")
        #expect(list("http://192.168.1.2:3000", "s1").lastRead == ["w0": 5, "w1": 0])
        #expect(list("http://192.168.1.2:3000", "s2").lastRead.isEmpty)
    }
}
