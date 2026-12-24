import Foundation
import Testing
@testable import Xum

/// The rest of the app against the demo: workspace actions, the info screens and every
/// settings write read back, plus what the demo refuses.
@MainActor
struct DemoBreadthTests {
    private let workspaceId = "4b1e9a70c2"
    private let project = "/home/demo/src/harbor-api"

    private func entered() async throws -> (app: AppModel, list: WorkspaceListStore, seen: SeenRequests) {
        let seen = SeenRequests()
        let app = AppModel(servers: demoStore(live: noNetwork(seen)))
        app.enterDemo()
        await demoWait { app.servers.currentStatus?.isConnected == true && app.list?.loaded == true && app.modelsLoaded }
        return (app, try #require(app.list), seen)
    }

    private func demoClient(_ demo: DemoServer = DemoServer(pace: .instant)) -> APIClient {
        APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: demo.transport)
    }

    private func refused(_ client: APIClient, _ procedure: String, _ body: JSONValue? = nil) async -> String? {
        do {
            try await client.call(procedure, body)
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    // MARK: - Workspaces

    @Test func aNewChatTakesItsFirstMessageAndIsNamedAfterIt() async throws {
        let (app, list, seen) = try await entered()
        let id = try await app.createWorkspace(projectPath: project, runtimeConfig: ["type": "local"], trunk: "main", send: .init(message: "Add a health check endpoint",
                                               model: app.defaultModel, agentId: "exec", thinking: .medium))
        let chat = try #require(app.chatStore(id))
        await demoWait { chat.caughtUp && !chat.isStreaming && chat.messages.count == 2 && list.workspace(id)?.title != nil }
        #expect(chat.messages.map(\.role) == [.user, .assistant])
        #expect(chat.messages.first?.text == "Add a health check endpoint")
        #expect(chat.messages.last?.text.isEmpty == false && chat.lastError == nil)
        #expect(app.takeUnsentFirstMessage(id) == nil)
        let created = try #require(list.workspace(id))
        #expect(created.title == "Add a health check endpoint")
        #expect(created.projectPath == project && created.runtime == .local)
        let listed = try await #require(app.servers.currentClient).call("projects/list").array?.first { $0[0]?.string == project }?[1]
        #expect(listed?["workspaces"]?.array?.contains { $0["id"]?.string == id && $0["path"]?.string == project } == true)

        let scratch = try await app.createScratch(send: .init(message: "Explain token buckets", model: app.defaultModel, agentId: "exec", thinking: .medium))
        let scratchChat = try #require(app.chatStore(scratch))
        await demoWait { scratchChat.caughtUp && !scratchChat.isStreaming && scratchChat.messages.count == 2 }
        #expect(list.workspace(scratch)?.isScratch == true)
        #expect(list.workspace(scratch)?.title == "Explain token buckets")
        #expect(seen.all.isEmpty)
    }

    @Test func pinnedChatsMoveThroughTheMetadataStreamAndStayMovedOnRefresh() async throws {
        let (app, list, seen) = try await entered()
        let second = "9d03f6a1be"
        try await list.actions.setPinned(second, true)
        await demoWait { list.workspace(second)?.isPinned == true }
        try await list.reorderPinned([second, workspaceId])
        func pins() -> [String] {
            list.listSections.first { $0.projectPath == project }?.items.filter(\.isPinned).map(\.id) ?? []
        }
        await demoWait { pins().first == second }
        #expect(pins() == [second, workspaceId])
        await list.refresh()
        #expect(pins() == [second, workspaceId])
        #expect(app.list === list && seen.all.isEmpty)
    }

    @Test func renamePinArchiveForkAndRemoveReachTheList() async throws {
        let (app, list, seen) = try await entered()
        let actions = list.actions

        try await actions.updateTitle(workspaceId, "Rate limits per plan")
        await demoWait { list.workspace(workspaceId)?.title == "Rate limits per plan" }
        #expect(list.workspace(workspaceId)?.title == "Rate limits per plan")
        #expect(try await actions.regenerateTitle(workspaceId) == "Add a rate limiter to the public API")

        try await actions.setPinned("9d03f6a1be", true)
        await demoWait { list.workspace("9d03f6a1be")?.pinnedAt != nil }
        #expect(list.workspace("9d03f6a1be")?.pinnedAt != nil)
        try await actions.setPinned("9d03f6a1be", false)
        await demoWait { list.workspace("9d03f6a1be")?.pinnedAt == nil }
        #expect(list.workspace("9d03f6a1be")?.pinnedAt == nil)

        let fork = try await actions.fork(workspaceId)
        #expect(fork.title == "Add a rate limiter to the public API (1)" && fork.projectPath == project)
        let forked = try #require(app.chatStore(fork.id))
        await demoWait { forked.caughtUp }
        #expect(forked.messages.count == 4)

        #expect(try await actions.preflightArchive("2e6fb04d93") == .ready)
        guard case .archived = try await actions.archive("2e6fb04d93") else { Issue.record("not archived"); return }
        await demoWait { list.workspace("2e6fb04d93") == nil }
        #expect(list.workspace("2e6fb04d93") == nil)
        let archived = try await actions.listArchived()
        #expect(Set(archived.map(\.id)) == ["2e6fb04d93", "a91c0e55d7"])
        let kept = try #require(archived.first { $0.canRunCleanup })
        let storage = try await actions.storageStatuses(archived)
        guard case let .measured(allocated?, _, owned?, shared?, _)? = storage[kept.id] else {
            Issue.record("Kept checkout has no measured storage breakdown")
            return
        }
        #expect(allocated == owned + shared)
        #expect(try await actions.runCleanup(kept.id) == .skipped)
        #expect(try await actions.storageStatuses(try await actions.listArchived()) == storage)
        try await actions.unarchive("a91c0e55d7")
        await demoWait { list.workspace("a91c0e55d7") != nil }
        #expect(list.workspace("a91c0e55d7")?.isArchived == false)
        await #expect(throws: APIError.self) { try await actions.runCleanup(kept.id) }
        #expect(try await actions.listArchived().map(\.id) == ["2e6fb04d93"])

        let removed = try await actions.remove(fork.id)
        #expect(removed.success && removed.error == nil)
        await demoWait { list.workspace(fork.id) == nil }
        #expect(list.workspace(fork.id) == nil)
        await #expect(throws: APIError.rejected("Workspace not found")) { try await actions.updateTitle(fork.id, "gone") }
        #expect(seen.all.isEmpty)
    }

    /// /side: a hidden copy of the chat that streams on its own and is removed when it closes,
    /// leaving the main chat as it was.
    @Test func aSideChatStreamsBesideItsChatAndIsDiscardedOnClose() async throws {
        let (app, list, seen) = try await entered()
        let main = try #require(app.chatStore(workspaceId))
        await demoWait { main.caughtUp }
        let mainMessages = main.messages.map(\.id)

        let side = try await app.openSideChat(from: workspaceId)
        #expect(side.isSideChat && side.parentWorkspaceId == workspaceId)
        #expect(list.workspace(side.id)?.isSideChat == true)
        #expect(!list.visibleWorkspaces.contains { $0.id == side.id })
        let tree = WorkspaceTree.build(roots: list.visibleWorkspaces, all: list.workspaces, activity: list.activity)
        #expect(tree[workspaceId]?.contains { $0.id == side.id } != true)

        let chat = try #require(app.chatStore(side.id))
        await demoWait { chat.caughtUp }
        #expect(chat.messages.count == mainMessages.count)
        try await chat.send("Why a token bucket?", options: ["model": .string(app.defaultModel), "agentId": "exec", "thinkingLevel": "medium"])
        await demoWait { !chat.isStreaming && chat.messages.count == mainMessages.count + 2 }
        #expect(chat.messages.last?.role == .assistant && chat.messages.last?.text.isEmpty == false)

        await app.discardSideChat(side)
        await demoWait { list.workspace(side.id) == nil }
        #expect(list.workspace(side.id) == nil)
        #expect(main.messages.map(\.id) == mainMessages)
        #expect(await refused(try #require(app.servers.currentClient), "workspace/updateTitle", ["workspaceId": .string(side.id), "title": "x"]) != nil)
        #expect(seen.all.isEmpty)
    }

    @Test func theInfoScreensReadChangesUsageAndTimingWithoutRunningAnything() async throws {
        let (app, list, seen) = try await entered()
        await list.refreshDiffStats()
        #expect(list.diffStats[workspaceId].map { [$0.added, $0.removed] } == [32, 0])
        #expect(list.diffStats["9d03f6a1be"].map { [$0.added, $0.removed] } == [0, 0])

        let info = WorkspaceInfoStore(workspaceId: workspaceId, client: try #require(app.servers.currentClient))
        info.projectPath = project
        await info.loadChanges()
        #expect(info.changesError == nil && info.changesBase == "3f9c2a71")
        #expect(info.changes.map(\.path) == ["src/server/routes.ts", "src/server/rateLimit.ts", "test/rate-limit.test.ts"])
        #expect(info.changes.map(\.untracked) == [false, false, true])
        for file in info.changes {
            let diff = try await info.diff(file)
            #expect(diff.hasPrefix("diff --git a/\(file.path) b/\(file.path)"))
            #expect(diff.split(separator: "\n").filter { $0.hasPrefix("+") && !$0.hasPrefix("+++") }.count == file.added)
        }
        await info.loadUsage()
        #expect(info.usage.map(\.model) == [app.defaultModel])
        #expect(info.usage.first?.input.tokens == 40300 && info.usage.first?.output.tokens == 950)
        #expect(info.totalCost > 0 && !info.hasUnknownCosts)
        await info.loadContextBreakdown(model: app.defaultModel)
        #expect(info.contextBreakdown?.files.map(\.path) == ["src/server/routes.ts"])
        #expect(info.contextBreakdown?.consumers.contains { $0.name == "file_read" } == true)
        await info.loadPostCompaction()
        #expect(info.postCompaction?.trackedFilePaths == ["src/server/routes.ts"])
        await info.setExcluded([PostCompactionState.fileItem("src/server/routes.ts")], true)
        await info.loadPostCompaction()
        #expect(info.postCompaction?.excluded == ["file:src/server/routes.ts"] && info.postCompactionError == nil)
        await info.artifacts.load()
        #expect(info.artifacts.unavailable?.contains("Artifacts experiment") == true)

        let timing = Task { await info.followTiming() }
        await demoWait { info.timing != nil }
        #expect(info.timing?.session?.totals.responseCount == 2 && info.timing?.lastRequest?.model == app.defaultModel)
        #expect(info.timing?.session?.byModel.map(\.model) == [app.defaultModel])
        // Clear stats empties the timing the demo reports, as the server's does.
        await info.clearStats()
        await demoWait { info.timing?.hasAnyData == false }
        timing.cancel()
        #expect(info.clearStatsError == nil && info.timing?.session?.byModel.isEmpty == true)
        #expect(seen.all.isEmpty)
    }

    @Test func theBranchPickerRunsOnTheDemoServer() async throws {
        let (app, list, seen) = try await entered()
        let client = try #require(app.servers.currentClient)
        let store = WorkspaceInfoStore(workspaceId: workspaceId, client: client)
        await store.loadBranches()
        #expect(store.branchIsGit == true)
        #expect(store.branch == "rate-limit")
        // The fixture carries more locals than the web's 100-branch cap, so the display is capped.
        #expect(store.localBranches.count == 100)
        #expect(store.localBranchesTruncated == true)
        #expect(store.localBranches.first == "rate-limit")
        #expect(store.localBranches.contains("main") && store.localBranches.contains("rate-limit-v2"))
        #expect(store.remotes == ["origin"])
        await store.loadRemoteBranches("origin")
        #expect(store.remoteBranches["origin"] == ["origin/main", "origin/rate-limit", "origin/rate-limit-v2"])
        await store.checkoutBranch("origin/main", isRemote: true)
        #expect(store.checkoutError == nil && store.branch == "main")
        let reread = WorkspaceInfoStore(workspaceId: workspaceId, client: client)
        await reread.loadBranches()
        #expect(reread.branch == "main")

        let side = try await app.openSideChat(from: workspaceId)
        let sideInfo = WorkspaceInfoStore(workspaceId: side.id, client: client)
        await sideInfo.loadBranches()
        #expect(sideInfo.branchIsGit == true && sideInfo.branch == "main")
        await sideInfo.checkoutBranch("origin/rate-limit", isRemote: true)
        #expect(sideInfo.checkoutError == nil && sideInfo.branch == "rate-limit")
        await app.discardSideChat(side)
        await demoWait { list.workspace(side.id) == nil }
        let parentAfterSide = WorkspaceInfoStore(workspaceId: workspaceId, client: client)
        await parentAfterSide.loadBranches()
        #expect(parentAfterSide.branch == "rate-limit")

        // A fork reads as its own fresh checkout named after the fork, without moving its source.
        let fork = try await list.actions.fork(workspaceId)
        let forkInfo = WorkspaceInfoStore(workspaceId: fork.id, client: client)
        await forkInfo.loadBranches()
        #expect(forkInfo.branchIsGit == true && forkInfo.branch == fork.name)
        #expect(forkInfo.localBranches == [fork.name, "main"] && forkInfo.remotes == ["origin"])
        await forkInfo.loadRemoteBranches("origin")
        #expect(forkInfo.remoteBranches["origin"] == ["origin/main"])
        await forkInfo.checkoutBranch("main")
        #expect(forkInfo.checkoutError == nil && forkInfo.branch == "main")
        await forkInfo.loadBranches()
        #expect(forkInfo.localBranches.contains(fork.name))
        await forkInfo.checkoutBranch(fork.name)
        #expect(forkInfo.branch == fork.name && forkInfo.checkoutError == nil)
        let sourceAfterFork = WorkspaceInfoStore(workspaceId: workspaceId, client: client)
        await sourceAfterFork.loadBranches()
        #expect(sourceAfterFork.branch == "rate-limit")

        for workspace in list.workspaces + (try await list.actions.listArchived()) where !workspace.isSideChat {
            let info = WorkspaceInfoStore(workspaceId: workspace.id, client: client)
            await info.loadBranches()
            #expect(info.branchIsGit == true && info.branch == workspace.name, "\(workspace.name)")
            #expect(info.localBranches.contains(workspace.name))
        }

        // A scratch chat is not a git repository.
        let scratch = try await client.call("workspace/createScratch", ["title": "Scratch"])
        let scratchId = try #require(scratch["metadata"]?["id"]?.string)
        let scratchInfo = WorkspaceInfoStore(workspaceId: scratchId, client: client)
        await scratchInfo.loadBranches()
        #expect(scratchInfo.branchIsGit == false)
        #expect(seen.all.isEmpty)
    }

    @Test func clearingAChatEmptiesItAndTheQueueEndpointsAnswer() async throws {
        let (app, _, _) = try await entered()
        let chat = try #require(app.chatStore(workspaceId))
        await demoWait { chat.caughtUp && chat.draft.loaded }
        let client = try #require(app.servers.currentClient)
        let scope: JSONValue = ["workspaceId": .string(workspaceId)]
        #expect(try await client.call("workspace/clearQueue", scope)["success"]?.bool == true)
        #expect(try await client.call("workspace/history/loadMore", ["workspaceId": .string(workspaceId), "cursor": .null])["hasOlder"]?.bool == false)
        #expect(await refused(client, "workspace/getPlanContent", scope)?.hasPrefix("Plan file not found at /home/demo/") == true)
        let background = Task { () -> JSONValue? in
            for try await event in client.subscribe("workspace/backgroundBashes/subscribe", scope) { return event }
            return nil
        }
        #expect(try await background.value?["processes"]?.array?.isEmpty == true)
        // Start Here on the last reply adds a boundary row and keeps what came before.
        try await chat.startHere(from: try #require(chat.messages.last))
        await demoWait { chat.messages.count == 5 }
        #expect(chat.messages.count == 5 && chat.messages.last?.role == .assistant && chat.lastError == nil)
        #expect(chat.messages.last?.text == chat.messages[3].text)
        #expect(try await client.call("workspace/truncateHistory", ["workspaceId": .string(workspaceId), "percentage": 1])["success"]?.bool == true)
        await demoWait { chat.messages.isEmpty }
        #expect(chat.messages.isEmpty)
    }

    @Test func stoppingADemoWatcherDropsItFromTheList() async throws {
        let client = demoClient()
        let line = ActivityLineStore(workspaceId: workspaceId, client: client)
        let follow = Task { await line.followWatchers() }
        defer { follow.cancel() }
        await demoWait { !line.watchers.isEmpty }
        #expect(Set(line.watchers.map(\.badge)) == [.waiting, .running, .backoff])
        let name = try #require(line.watchers.first?.name)
        await line.stopWatcher(name)
        await demoWait { !line.watchers.contains { $0.name == name } }
        #expect(line.watchers.count == 2 && line.stoppingWatchers.isEmpty && line.watcherErrors.isEmpty)
        await line.stopWatcher(line.watchers[0].name)
        await demoWait { line.watchers.count == 1 }
        #expect(await refused(client, "workspace/watchers/stop", ["workspaceId": .string(workspaceId), "name": .string(name)]) == "No watcher named \"\(name)\"")
    }

    // MARK: - Settings

    @Test func cleanupIsPerProjectAndRejectedWritesLeaveThePolicyIntact() async throws {
        let client = demoClient()
        func read(_ path: String) async throws -> JSONValue {
            let request = CompactionSettings.getIdleCleanup(path)
            return try await client.call(request.procedure, request.body)
        }
        #expect(try await read(project) == ["mode": "manual", "hours": .null])
        let policy: JSONValue = ["projectPath": .string(project), "mode": "idle", "hours": 12]
        try await client.call("projects/idleCleanup/set", policy)
        #expect(try await read("/home/demo/src/tidepool-web") == ["mode": "manual", "hours": .null])
        for hours: JSONValue in [0, .number(1.5), 721] {
            #expect(await refused(client, "projects/idleCleanup/set", policy.setting("hours", hours)) != nil)
        }
        #expect(await refused(client, "projects/idleCleanup/set", policy.setting("mode", "auto")) != nil)
        #expect(try await read(project) == ["mode": "idle", "hours": 12])
        let setting = try CompactionSettings.setIdleCleanup(project, hours: 12, mode: .onArchive)
        try await client.call(setting.procedure, setting.body)
        #expect(try await read(project) == ["mode": "on-archive", "hours": 12])
    }

    @Test func everySettingsWriteReadsBack() async throws {
        let demo = DemoServer(pace: .instant)
        let client = demoClient(demo)
        var changes = 0
        var following = false
        let follow = Task { for try await _ in client.subscribe("config/onConfigChanged", nil, opened: { following = true }) { changes += 1 } }
        defer { follow.cancel() }
        await demoWait { following }
        func config() async throws -> JSONValue { try await client.call("config/getConfig") }
        @discardableResult func perform(_ call: SettingsCall) async throws -> JSONValue { try await client.call(call.procedure, call.body) }

        try await perform(SettingsCalls.preference(["appearance", "theme"], "dark"))
        try await perform(SettingsCalls.toggle(.keepScreenAwake, true))
        try await perform(SettingsCalls.experiment("memory", true))
        let initialTasks = try await config()["taskSettings"]
        var tasks = TaskSettings(json: initialTasks)
        tasks.maxParallelAgentTasks = 8
        try await perform(SettingsCalls.taskSettings(tasks))
        try await perform(ModelCalls.setDefault("openai:gpt-6"))
        try await perform(ModelCalls.setHidden(["anthropic:claude-haiku-5-5"]))
        try await perform(ModelClassSettings.call("small", "haiku+0"))
        try await perform(HeartbeatSettings.promptCall("Check in"))
        try await perform(HeartbeatSettings.intervalCall("10"))
        try await perform(RuntimeCalls.archiveBehavior(coder: "delete", worktree: "snapshot"))
        try await perform(RuntimeCalls.updateEnablement(["runtimeEnablement": ["docker": false]]))
        let saved = try await config()
        #expect(saved["userPreferences"]?["appearance"]?["theme"]?.string == "dark")
        #expect(saved["keepScreenAwake"]?.bool == true && saved["experiments"]?["memory"]?.bool == true)
        #expect(saved["taskSettings"]?["maxParallelAgentTasks"]?.int == 8)
        #expect(saved["taskSettings"]?["maxTaskNestingDepth"] == initialTasks?["maxTaskNestingDepth"])
        #expect(saved["defaultModel"]?.string == "openai:gpt-6" && saved["hiddenModels"] == ["anthropic:claude-haiku-5-5"])
        #expect(saved["heartbeatDefaultPrompt"]?.string == "Check in" && saved["heartbeatDefaultIntervalMs"]?.int == 600_000)
        #expect(saved["coderWorkspaceArchiveBehavior"]?.string == "delete" && saved["worktreeArchiveBehavior"]?.string == "snapshot")
        #expect(saved["runtimeEnablement"]?["docker"]?.bool == false && saved["runtimeEnablement"]?["ssh"]?.bool == true)
        #expect(ModelClassSettings.map(saved)["small"] == "haiku+0")
        try await perform(HeartbeatSettings.promptCall(""))
        #expect(try await config()["heartbeatDefaultPrompt"] == nil)
        try await perform(ModelClassSettings.call("small", nil))
        #expect(ModelClassSettings.map(try await config())["small"] == nil)
        await demoWait { changes >= 13 }
        #expect(changes == 13)

        // Providers and models. The key itself is never kept or sent back.
        try await perform(ProviderCalls.set("google", ["apiKey"], "not-a-real-key"))
        try await perform(ProviderCalls.setEnabled("openai", false))
        try await perform(ModelCalls.setModels("anthropic", ["claude-custom"]))
        let added = try await perform(ProviderCalls.addCustom(provider: "lab", type: "openai-compatible", displayName: "Lab", baseUrl: "https://llm.example.com/v1",
                                                               apiKey: "not-a-real-key", apiKeyFile: "", initialModel: "lab-1"))
        #expect(added["data"]?["isCustom"]?.bool == true)
        var providers = try await perform(ProviderCalls.getConfig)
        #expect(providers["google"]?["apiKeySet"]?.bool == true && providers["google"]?["isConfigured"]?.bool == true)
        #expect(providers["openai"]?["isEnabled"]?.bool == false && providers["openai"]?["isConfigured"]?.bool == false)
        #expect(providers["anthropic"]?["models"] == ["claude-custom"])
        #expect(providers["lab"]?["models"] == ["lab-1"] && providers["lab"]?["displayName"]?.string == "Lab")
        #expect(!String(decoding: try JSONEncoder().encode(providers), as: UTF8.self).contains("not-a-real-key"))
        try await perform(ProviderCalls.removeCustom("lab"))
        providers = try await perform(ProviderCalls.getConfig)
        #expect(providers["lab"] == nil)
        let found = try await perform(ModelCalls.searchCatalog("claude"))
        #expect(found["models"]?.array?.count == ModelSettings.catalogPageSize && found["nextOffset"]?.int == ModelSettings.catalogPageSize)
        #expect(found["models"]?.array?.allSatisfy { $0["id"]?.string?.contains("claude") == true } == true)
        let rest = try await perform(ModelCalls.searchCatalog("claude", offset: (found["total"]?.int ?? 0) - 1))
        #expect(rest["models"]?.array?.count == 1 && rest["nextOffset"]?.isNull == true)

        // MCP servers, secrets, project and sandbox settings.
        try await perform(MCPCalls.add(name: "files", transport: .stdio, target: "npx -y @example/files-mcp", headers: []))
        try await perform(MCPCalls.setEnabled("files", false))
        try await perform(MCPCalls.setToolAllowlist("docs", ["search"]))
        var servers = try await perform(MCPCalls.list)
        #expect(servers["files"]?["disabled"]?.bool == true && servers["files"]?["command"]?.string == "npx -y @example/files-mcp")
        #expect(servers["docs"]?["toolAllowlist"] == ["search"])
        try await perform(MCPCalls.remove("files"))
        servers = try await perform(MCPCalls.list)
        #expect(Array((servers.object ?? [:]).keys) == ["docs"])

        let secret: JSONValue = ["key": "REGISTRY_TOKEN", "value": "placeholder"]
        try await client.call("secrets/update", ["projectPath": .string(project), "secrets": [secret]])
        #expect(try await perform(SecretCalls.get(project)) == [secret])
        #expect(try await perform(SecretCalls.get(nil)) == [])

        let idle = IdleCompactionStore(projectPath: project) { try await perform($0) }
        await idle.setEnabled(true)
        let reread = IdleCompactionStore(projectPath: project) { try await perform($0) }
        await reread.load()
        #expect(reread.hours == CompactionSettings.defaultIdleHours)
        #expect(await refused(client, "projects/idleCompaction/set", ["projectPath": .string(project), "hours": 0]) != nil)

        try await perform(InstructionsCalls.set(projectPath: project, "Prefer small commits."))
        try await perform(SandboxCalls.setTrust(project, false))
        let projects = try await client.call("projects/list")
        let harbor = try #require(projects.array?.first { $0[0]?.string == project }?[1])
        #expect(harbor["customInstructions"]?.string == "Prefer small commits." && harbor["trusted"]?.bool == false)
        #expect(harbor["workspaces"]?.array?.count == 3)
        #expect(await refused(client, "workspace/create", ["projectPath": .string(project), "runtimeConfig": ["type": "local"]])?.hasPrefix("This project must be trusted") == true)

        #expect(try await perform(SandboxCalls.allowedHosts(["example.com"]))["global"]?["allowedHosts"] == ["example.com"])
        #expect(try await perform(SandboxCalls.setProject(project, ["enabled": true]))["projects"]?[project]?["enabled"]?.bool == true)
        #expect(try await perform(SandboxCalls.get)["global"]?["allowedHosts"] == ["example.com"])
        #expect(try await perform(SandboxCalls.setLimitsEnabled(true))["enabled"]?.bool == true)
        // A project's own limits read back through the settings screen's decoder; empty ones clear it.
        let projectLimits = SandboxSettings.LimitsState(try await perform(SandboxCalls.setProjectLimits(project, ["cpuCores": 2, "memoryGiB": 4])))
        #expect(projectLimits.scoped(project) == ["cpuCores": 2, "memoryGiB": 4])
        #expect(SandboxSettings.LimitsState(try await perform(SandboxCalls.getLimits)).scoped(project) == ["cpuCores": 2, "memoryGiB": 4])
        #expect(try await perform(SandboxCalls.setProjectLimits(project, [:]))["projects"]?[project] == nil)

        // Memory opened with the experiment above; the Settings surface (no workspace) sees global only.
        let path = "/memories/global/style.md"
        let sha = try await perform(MemoryCalls.save(nil, path, content: "Use tabs.\n", expectedSha256: nil))["data"]?["sha256"]?.string
        #expect(sha == "2d812d6fdf8ecb4d6d131cf2d3f289294aa941e08ff5776bfab097cae4a099ac")
        try await perform(MemoryCalls.setPinned(nil, path, true))
        #expect(try await perform(MemoryCalls.list(nil))["data"]?["files"]?.array?.contains { $0["path"]?.string == path && $0["pinned"]?.bool == true } == true)
        #expect(try await perform(MemoryCalls.read(nil, path))["data"]?["content"]?.string == "Use tabs.\n")
        try await perform(MemoryCalls.delete(nil, path))
        #expect(try await perform(MemoryCalls.list(nil))["data"]?["files"]?.array?.contains { $0["path"]?.string == path } == false)

        try await perform(SettingsCalls.setSSHHost("devbox.example.net"))
        #expect(try await perform(SettingsCalls.getSSHHost).string == "devbox.example.net")
    }

    @Test func whatWouldLeaveTheAppIsRefusedInPlainWords() async throws {
        let client = demoClient()
        let plain = DemoServer.unavailableMessage
        #expect(plain == "Not available in the demo.")
        // Each of these would open a browser, reach another host or restart a real process.
        let calls: [(String, JSONValue?)] = [
            ("copilotOauth/startDeviceFlow", nil), ("codexOauth/startDeviceFlow", nil), ("coderOauth/disconnect", nil),
            ("mcpOauth/startServerFlow", ["serverName": "docs", "flowId": "f"]), ("mcp/test", ["name": "docs"]),
            ("agentPlugins/install", ["source": "example/plugin"]), ("backup/push", [:]), ("general/restartApp", nil),
            ("server/setApiServerSettings", ["bindHost": .null, "port": .null, "serveWebUi": .null]), ("serverAuth/revokeOtherSessions", nil),
            ("workspace/backgroundBashes/terminate", ["workspaceId": "4b1e9a70c2", "processId": "p"]),
        ]
        for (procedure, body) in calls {
            #expect(await refused(client, procedure, body) == plain, "\(procedure)")
        }
        await #expect(throws: APIError.rejected(plain)) {
            _ = try await client.startCoderServerFlow(deploymentUrl: "https://coder.example.com", flowId: "f")
        }
        // A script the app does not send is not run, and says so in the tool's own result shape.
        let bash = try await client.call("workspace/executeBash", ["workspaceId": "4b1e9a70c2", "script": "rm -rf /"])
        #expect(bash["data"]?["success"]?.bool == false && bash["data"]?["error"]?.string == plain)
    }

    @Test func aServersErrorMessageIsShownInsteadOfItsJSON() {
        let body = #"{"defined":false,"inferable":false,"code":"BAD_REQUEST","message":"Agent memory is disabled"}"#
        #expect(APIError.http(400, body).localizedDescription == "Agent memory is disabled")
    }

    // MARK: - Fixtures

    /// Nothing bundled looks like a credential, a person's machine or a reachable private host.
    @Test func theFixturesHoldNoKeysHostsOrMachinePaths() throws {
        let forbidden = [#/sk-[A-Za-z0-9_-]{8,}/#, #/gh[pousr]_[A-Za-z0-9]{8,}/#, #/xox[abp]-/#, #/AKIA[0-9A-Z]{12,}/#, #/Bearer\s+[A-Za-z0-9._-]{12,}/#,
                         #/\/Users\//#, #/[A-Za-z]:\\\\/#, #/\b(?!127\.0\.0\.1\b)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/#, #/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[a-z]{2,}/#]
        for name in ["demo-server", "demo-chats", "demo-turns"] {
            let url = try #require(Bundle.main.url(forResource: name, withExtension: "json"))
            let text = try String(contentsOf: url, encoding: .utf8)
            for pattern in forbidden {
                #expect(text.firstMatch(of: pattern) == nil, "\(name): \(text.firstMatch(of: pattern).map { String($0.0) } ?? "")")
            }
            // Every host named is the demo's own or a reserved example domain.
            for match in text.matches(of: #/https?:\/\/([A-Za-z0-9.-]+)/#) {
                let host = String(match.1)
                #expect(host == DemoServer.host || host == "example.com" || host.hasSuffix(".example.com"), "\(name): \(host)")
            }
            for match in text.matches(of: #/"(\/[A-Za-z0-9_.-]+\/[^"]*)"/#) where !["/v1/", "/dev/", "/memories/"].contains(where: String(match.1).hasPrefix) {
                #expect(String(match.1).hasPrefix("/home/demo/"), "\(name): \(match.1)")
            }
        }
    }
}
