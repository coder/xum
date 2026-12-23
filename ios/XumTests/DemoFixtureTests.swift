import Foundation
import Testing
@testable import Xum

/// The bundled demo data decodes through the decoders the app uses for a real server.
@MainActor
struct DemoFixtureTests {
    private let fixtures = DemoFixtures.load()

    @Test func theVersionIsAXumServers() {
        #expect(ServerVersion(xumJSON: fixtures.version)?.short == "v0.32.6")
    }

    @Test func everyWorkspaceDecodesWithItsProjectAndActivity() {
        let workspaces = fixtures.workspaces.compactMap(Workspace.init(json:))
        #expect(workspaces.count == 7)
        #expect(workspaces.count == fixtures.workspaces.count)
        #expect(workspaces.filter(\.isArchived).map(\.id) == ["a91c0e55d7"])
        // The demo's one devcontainer drives the runtime-status routes (workspace menu, PR badge).
        #expect(workspaces.filter { $0.runtime == .devcontainer }.map(\.id) == ["3f8b1c4e9a"])
        let projectPaths = (fixtures.projects.array ?? []).compactMap { $0[0]?.string }
        #expect(projectPaths.count == 3)
        for w in workspaces {
            #expect(w.title?.isEmpty == false)
            #expect(projectPaths.contains(w.projectPath))
            #expect(!w.projectName.isEmpty)
            #expect(w.createdAt != nil)
            #expect(!w.isScratch && !w.isSideChat)
            if w.isArchived { continue }
            let activity = fixtures.activity[w.id].map(WorkspaceActivity.init(json:))
            #expect(activity?.streaming == false)
            #expect(activity?.lastModel == fixtures.config["defaultModel"]?.string)
            #expect(activity?.recency.map { $0 <= Date() && $0 > Date().addingTimeInterval(-7 * 86_400) } == true)
        }
        #expect(workspaces.contains { $0.pinnedAt != nil })
    }

    @Test func everyProjectIsAPathWithItsConfig() {
        for pair in fixtures.projects.array ?? [] {
            #expect(pair[0]?.string?.hasPrefix("/") == true)
            #expect(pair[1]?["trusted"]?.bool == true)
            #expect(pair[1]?["workspaces"]?.array?.isEmpty == false)
        }
    }

    @Test func theServersModelsHoldItsDefault() throws {
        let catalog = ModelName.catalog(providers: fixtures.providers, builtIn: fixtures.catalog.filter { $0["builtIn"]?.bool == true }.compactMap { $0["id"]?.string })
        let serverDefault = try #require(fixtures.config["defaultModel"]?.string)
        #expect(catalog.contains(serverDefault))
        #expect(ModelSettings.hiddenModels(fixtures.config).isEmpty)
        #expect(ListPreferences(config: fixtures.config) == ListPreferences())
    }

    @Test func theAgentMenuOffersExecAndPlan() {
        let agents = (fixtures.agents.array ?? []).compactMap(AgentDescriptor.init(json:))
        #expect(agents.count == fixtures.agents.array?.count)
        #expect(AgentDescriptor.menuSections(agents).builtIn.map(\.id) == ["exec", "plan"])
        #expect(AgentDescriptor.menuSections(agents).custom.isEmpty)
    }

    @Test func theSlashMenuSourcesDecode() {
        #expect(InvocableSkill.list(fixtures.skills).contains { $0.name == "init" })
        #expect((fixtures.pluginSlashCommands.array ?? [JSONValue.null]).compactMap(PluginSlashCommand.init(json:)).isEmpty)
    }

    @Test func everyChatReplaysThroughTheStore() {
        #expect(Set(fixtures.chats.keys) == Set(fixtures.workspaces.compactMap { $0["id"]?.string }))
        for (id, rows) in fixtures.chats {
            let store = ChatStore(workspaceId: id, client: APIClient(baseURL: URL(string: "https://fixtures.invalid/")!, credential: nil), call: { _, _ in .null })
            for row in rows { store.apply(row.setting("type", "message")) }
            store.apply(["type": "caught-up", "replay": "full", "historyReplayStatus": "complete", "hasOlderHistory": false])
            if id == "2e6fb04d93" {
                let groups = TranscriptItem.build(store.messages).compactMap(\.activity)
                #expect(groups.count == 1)
                #expect(groups.first?.events.map(\.tone) == [.neutral, .failure, .sky])
                #expect(groups.first?.events.map { $0.tools.count } == [0, 2, 0])
            }
            #expect(store.hasLoaded)
            #expect(store.messages.count == rows.count)
            #expect(store.messages.first?.role == .user)
            #expect(store.messages.last?.role == .assistant)
            #expect(store.messages.last?.text.isEmpty == false)
            #expect(store.messages.allSatisfy { $0.timestamp != nil && $0.failure == nil && !$0.isPartial })
            #expect(store.messages.flatMap(\.tools).allSatisfy { $0.state == .done })
            #expect(store.pendingQuestion == nil && !store.isStreaming && store.lastError == nil)
        }
        let tools = fixtures.chats.values.joined().flatMap { ChatReplay.parseTimedParts($0["parts"]?.array ?? [], messageId: "m").parts }
        #expect(tools.contains { if case .reasoning = $0 { true } else { false } })
        #expect(tools.contains { if case .tool(let t) = $0 { t.name == "bash" } else { false } })
    }

    @Test func timesFollowTheClock() {
        let later = Date().addingTimeInterval(90 * 86_400)
        let moved = DemoFixtures.load(now: later)
        let newest = moved.activity.values.compactMap { WorkspaceActivity(json: $0).recency }.max()
        #expect(newest.map { later.timeIntervalSince($0) < 3600 } == true)
        let created = moved.workspaces.compactMap { Workspace(json: $0)?.createdAt }
        #expect(created.count == 7 && created.allSatisfy { $0 > Date() })
    }

    @Test func everyScriptHasStepsAndKeywordsPickTheirScript() {
        #expect(fixtures.scripts.count == 4)
        #expect(fixtures.scripts.allSatisfy { !$0.steps.isEmpty })
        #expect(DemoScript.pick(fixtures.scripts, message: "Ask me a QUESTION first", after: nil)?.id == "question")
        #expect(DemoScript.pick(fixtures.scripts, message: "needs sandbox approval", after: "tests")?.id == "sandbox")
        // Any other message takes the next script, so four sends show every kind of turn.
        var played: [String] = []
        for _ in 0..<5 { played.append(DemoScript.pick(fixtures.scripts, message: "hello", after: played.last)?.id ?? "") }
        #expect(played == ["tests", "question", "read", "sandbox", "tests"])
    }
}
