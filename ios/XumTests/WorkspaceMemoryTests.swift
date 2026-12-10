import Foundation
import Testing
@testable import Xum

/// Workspace Info's Memory tab (web RightSidebar MemoryTab + MemoryBrowser): the chat's global,
/// project, workspace and session memories over the memory/* routes, with the Settings surface
/// staying global-only.
@MainActor
struct WorkspaceMemoryTests {
    private func demoClient() -> APIClient {
        APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: DemoServer(pace: .instant).transport)
    }

    private func refused(_ client: APIClient, _ procedure: String, _ body: JSONValue? = nil) async -> String? {
        do {
            try await client.call(procedure, body)
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    @Test func aChatListsEveryScopeAndItsWritesStayScoped() async throws {
        let client = demoClient()
        try await client.call("experiments/set", ["experimentId": "memory", "enabled": true])
        let ws = "4b1e9a70c2"
        // The demo fixtures seed one memory file per scope; a workspace-scoped list serves them all.
        let files = try await client.call("memory/list", ["workspaceId": .string(ws)])["data"]?["files"]?.array ?? []
        #expect(Set(files.compactMap { $0["scope"]?.string }) == ["global", "project", "workspace", "session"])
        #expect(files.contains { $0["path"]?.string == "/memories/project/api-limits.md" && $0["scope"]?.string == "project" })

        // A file created through the workspace stays out of the Settings surface, which has no
        // workspace and so only serves global memory (MemoryBrowser with workspaceId: null).
        let path = "/memories/workspace/rate-limiter-notes.md"
        let sha = try await client.call("memory/save", ["workspaceId": .string(ws), "path": .string(path),
                                                        "content": .string("Ship the limiter.\n"), "expectedSha256": .null])["data"]?["sha256"]?.string
        #expect(sha != nil)
        let global = try await client.call("memory/list", ["workspaceId": .null])["data"]?["files"]?.array ?? []
        #expect(global.contains { $0["path"]?.string == path } == false)
        // And the workspace's file cannot be read or pinned without its workspace id.
        #expect(await refused(client, "memory/read", ["workspaceId": .null, "path": .string(path)]) != nil)
        #expect(await refused(client, "memory/setPinned", ["workspaceId": .null, "path": .string(path), "pinned": true]) != nil)
        // Reads, pins and deletes through the workspace reach it.
        #expect(try await client.call("memory/read", ["workspaceId": .string(ws), "path": .string(path)])["data"]?["content"]?.string == "Ship the limiter.\n")
        try await client.call("memory/setPinned", ["workspaceId": .string(ws), "path": .string(path), "pinned": true])
        #expect(try await client.call("memory/list", ["workspaceId": .string(ws)])["data"]?["files"]?.array?.contains { $0["path"]?.string == path && $0["pinned"]?.bool == true } == true)
        try await client.call("memory/delete", ["workspaceId": .string(ws), "path": .string(path)])
        #expect(try await client.call("memory/list", ["workspaceId": .string(ws)])["data"]?["files"]?.array?.contains { $0["path"]?.string == path } == false)
    }

    @Test func theMemoryTabOffersConsolidation() async throws {
        let client = demoClient()
        try await client.call("experiments/set", ["experimentId": "memory", "enabled": true])
        let ws = "4b1e9a70c2"
        let status = try await client.call("memory/consolidationStatus", ["workspaceId": .string(ws)])
        #expect(status["success"]?.bool == true)
        let run = try await client.call("memory/consolidate", ["workspaceId": .string(ws)])
        #expect(run["data"]?["trigger"]?.string == "manual")
        let after = try await client.call("memory/consolidationStatus", ["workspaceId": .string(ws)])
        #expect(after["data"]?["workspaceRecord"]?["lastRunAt"] != nil)
    }

    @Test func aMemoryFileNamesItselfByItsScope() {
        let file = MemoryFile(json: ["path": "/memories/project/api-limits.md", "scope": "project", "description": "Rate limits"])
        #expect(file?.name == "api-limits.md")
        #expect(MemoryCalls.scopeRelativeName("/memories/global/user-prefs.md") == "user-prefs.md")
        #expect(MemoryCalls.scopeRelativeName("loose.md") == "loose.md")
    }

    /// Turning the memory experiment off while the Memory tab is selected falls back to Stats,
    /// leaving the sheet with a selected tab and a body (the strip drops the gated tab).
    @Test func aMemoryTabWhoseExperimentTurnedOffFallsBackToStats() {
        let all = WorkspaceInfoView.Tab.allCases
        #expect(WorkspaceInfoView.visibleTabs(memoryOn: true) == all)
        #expect(WorkspaceInfoView.visibleTabs(memoryOn: false) == all.filter { $0 != .memory })
        #expect(WorkspaceInfoView.effectiveTab(.memory, visible: WorkspaceInfoView.visibleTabs(memoryOn: false)) == .stats)
        #expect(WorkspaceInfoView.effectiveTab(.memory, visible: all) == .memory)
        // Other tabs never fall back.
        #expect(WorkspaceInfoView.effectiveTab(.goal, visible: all) == .goal)
    }

    /// Pull to refresh on the Stats tab a Memory selection fell back to reloads the Stats data,
    /// not the hidden Memory tab's list (#8494).
    @Test func refreshingTheFallbackTabReloadsWhatItShows() async {
        let server = ArtifactShelfTests.Server([:])
        let store = WorkspaceInfoStore(workspaceId: "w", client: APIClient(
            baseURL: URL(string: "http://127.0.0.1:9/")!, credential: nil, transport: HTTPTransport { try await server.reply($0) }))
        await WorkspaceInfoView.refresh(.memory, visible: WorkspaceInfoView.visibleTabs(memoryOn: false), store: store, consolidationOn: true)
        #expect(server.bodies("workspace/getSessionUsage").count == 1)
        #expect(server.bodies("memory/list").isEmpty)
        #expect(server.bodies("memory/consolidationStatus").isEmpty)

        // With the tab shown, the same selection reloads memory and its consolidation status.
        await WorkspaceInfoView.refresh(.memory, visible: WorkspaceInfoView.visibleTabs(memoryOn: true), store: store, consolidationOn: true)
        #expect(server.bodies("memory/list").count == 1)
        #expect(server.bodies("memory/consolidationStatus").count == 1)
        #expect(server.bodies("workspace/getSessionUsage").count == 1)
    }

    private func record(_ scope: String, at ms: Double = 1_700_000_000_000, trigger: String = "compaction",
                        spent: Double? = nil, note: String? = nil) -> WorkspaceInfoStore.ConsolidationRecord? {
        var j: [String: JSONValue] = ["lastRunAt": .number(ms), "trigger": .string(trigger), "summary": "",
                                      "ops": [["applied": true, "path": .string("/memories/\(scope)/a.md")]]]
        if let spent { j["spentUsd"] = .number(spent) }
        if let note { j["note"] = .string(note) }
        return WorkspaceInfoStore.ConsolidationRecord(json: .object(j), scope: scope)
    }

    private func footer(workspace: WorkspaceInfoStore.ConsolidationRecord? = nil, project: WorkspaceInfoStore.ConsolidationRecord? = nil,
                        projectAvailable: Bool = true, global: WorkspaceInfoStore.ConsolidationRecord? = nil,
                        harvest: JSONValue? = nil) -> ConsolidationFooter {
        ConsolidationFooter(workspace: workspace, project: project, projectAvailable: projectAvailable, global: global,
                            harvest: WorkspaceInfoStore.HarvestRecord(json: harvest), relative: { _ in "then" })
    }

    private func occurrences(_ needle: String, in f: ConsolidationFooter) -> Int {
        (f.scopeLines.map(\.text) + [f.sharedRunLine, f.harvest].compactMap { $0 })
            .reduce(0) { $0 + $1.components(separatedBy: needle).count - 1 }
    }

    /// One pass writes its record to every scope it covers: its cost and early-stop note show
    /// once, on a line naming those scopes, so three scopes of a $0.90 run do not read as $2.70
    /// (web formatConsolidationScopes, #8484).
    @Test func aRunSharedByScopesShowsItsCostAndNoteOnce() throws {
        let note = "stopped at the cost ceiling"
        let f = footer(workspace: record("workspace", spent: 0.9, note: note),
                       project: record("project", at: 1_600_000_000_000, spent: 0.25),
                       global: record("global", spent: 0.9, note: note))
        #expect(occurrences("$0.90", in: f) == 1)
        #expect(occurrences(note, in: f) == 1)
        let shared = try #require(f.sharedRunLine)
        #expect(shared.contains("$0.90") && shared.contains(note))
        #expect(shared.contains("workspace") && shared.contains("global") && !shared.contains("project"))
        // The project ran on its own: that line keeps its cost, and every line keeps its changes.
        #expect(f.scopeLines[1].text.contains("$0.25"))
        #expect(f.scopeLines.allSatisfy { $0.text.contains("1 change") })

        // A run on one line keeps its cost there, and no shared line appears.
        let single = footer(workspace: record("workspace", spent: 0.004, note: note))
        #expect(single.sharedRunLine == nil)
        #expect(single.scopeLines[0].text.contains("~$0.00") && single.scopeLines[0].text.contains(note))
        // A shared run with neither cost nor note has nothing to show on a shared line.
        #expect(footer(workspace: record("workspace"), global: record("global")).sharedRunLine == nil)
        // An unavailable project never joins a shared run.
        let unavailable = footer(workspace: record("workspace", spent: 0.9), project: record("project", spent: 0.9),
                                 projectAvailable: false)
        #expect(unavailable.sharedRunLine == nil && unavailable.scopeLines[0].text.contains("$0.90"))
    }

    /// The Harvest line always shows; its error shows only for a failed harvest, and records
    /// written before the analyzer count inbox candidates rather than edits (web formatHarvestRecord).
    @Test func theHarvestLineReportsTheLatestHarvest() {
        #expect(footer().harvest == "never" && footer().harvestError == nil)
        let failed = footer(harvest: ["status": "failed", "acceptedCandidates": 2, "skippedCandidates": 1, "ops": [],
                                      "spentUsd": .number(0.12), "error": "Provider returned 429"])
        #expect(failed.harvestError == "Provider returned 429")
        #expect(failed.harvest.hasPrefix("failed") && failed.harvest.contains("2 edits / 1 rejected") && failed.harvest.contains("$0.12"))
        let completed = footer(harvest: ["status": "completed", "acceptedCandidates": 1, "skippedCandidates": 0, "ops": [],
                                         "error": "an earlier attempt failed", "note": "edit budget ran out"])
        #expect(completed.harvestError == nil)
        #expect(completed.harvest.contains("1 edit / 0 rejected") && completed.harvest.hasSuffix("edit budget ran out"))
        let legacy = footer(harvest: ["status": "completed", "acceptedCandidates": 3, "skippedCandidates": 2])
        #expect(legacy.harvest.contains("3 accepted / 2 skipped"))
    }

    /// A consolidation record counts the applied edits of its own scope only
    /// (the web's countScopeChanges counts an op whose path OR newPath is in the scope).
    @Test func aConsolidationRecordCountsItsScopeEdits() {
        let record = WorkspaceInfoStore.ConsolidationRecord(
            json: ["lastRunAt": 1_700_000_000_000, "trigger": "dream", "summary": "Tuned limits.",
                   "ops": [["applied": true, "path": "/memories/workspace/a.md"],
                           ["applied": false, "path": "/memories/workspace/b.md"],
                           ["applied": true, "path": "/memories/global/g.md"],
                           // A rename counts in the scope of either end (web countScopeChanges).
                           ["applied": true, "path": "/memories/global/old.md", "newPath": "/memories/workspace/new.md"]],
                   "note": "stopped at the cost ceiling"],
            scope: "workspace")
        #expect(record?.trigger == "dream")
        #expect(record?.changes == 2)
        // A run that ended early keeps its note (the web's formatRunCostParts); a finished one has none.
        #expect(record?.note == "stopped at the cost ceiling")
        #expect(WorkspaceInfoStore.ConsolidationRecord(
            json: ["lastRunAt": 1_700_000_000_000, "trigger": "dream", "summary": "", "ops": []],
            scope: "workspace")?.note == nil)
    }

    @Test func theStoreLoadsScopedMemoryAndConsolidation() async throws {
        let demo = DemoServer(pace: .instant)
        let client = APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: demo.transport)
        try await client.call("experiments/set", ["experimentId": "memory", "enabled": true])
        let store = WorkspaceInfoStore(workspaceId: "4b1e9a70c2", client: client)

        await store.loadMemory()
        #expect(store.memoriesLoaded)
        #expect(store.memoryError == nil)
        #expect(Set(store.memories.map(\.scope)) == ["global", "project", "workspace", "session"])
        #expect(store.memories.first { $0.path == "/memories/project/api-limits.md" }?.name == "api-limits.md")

        // No run yet; a multi-scope status still marks project consolidation available.
        await store.loadConsolidation()
        #expect(store.workspaceConsolidation == nil && store.globalConsolidation == nil)
        #expect(store.projectConsolidationAvailable)

        // The manual run records the last consolidation, read back per scope.
        try await store.consolidate()
        await store.loadConsolidation()
        let record = try #require(store.workspaceConsolidation)
        #expect(record.trigger == "manual")
        #expect(store.globalConsolidation?.lastRunAt == record.lastRunAt)
        // The demo run covers the workspace and global scopes, so its cost shows once, shared.
        let footer = ConsolidationFooter(workspace: store.workspaceConsolidation, project: store.projectConsolidation,
                                         projectAvailable: store.projectConsolidationAvailable,
                                         global: store.globalConsolidation, harvest: store.latestHarvest)
        #expect(record.spentUsd != nil && footer.sharedRunLine != nil)

        // A refused listing (the experiment off) initializes with an error, not a crash.
        try await client.call("experiments/set", ["experimentId": "memory", "enabled": false])
        await store.loadMemory()
        #expect(store.memoriesLoaded)
        #expect(store.memoryError != nil)
    }
}
