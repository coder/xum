import Foundation
import Testing
@testable import Xum

@MainActor
struct SlashCommandsTests {
    private let skills = [
        InvocableSkill(name: "code-review", description: "Review code", scope: "project", argumentHint: "[pr]"),
        InvocableSkill(name: "pstack:tdd", description: "Test first", scope: "global"),
        InvocableSkill(name: "compact", description: "Shadows a built-in", scope: "project"),
        InvocableSkill(name: "hidden", description: "Model only", scope: "project", userInvocable: false),
    ]
    private let plugins = [
        PluginSlashCommand(name: "deploy", description: nil, expansion: "Deploy the app", pluginName: "ops"),
        PluginSlashCommand(name: "code-review", description: "Loses to the skill", expansion: "x", pluginName: "ops"),
    ]

    private func ids(_ input: String) -> [String] {
        SlashCommands.suggestions(input, skills: skills, plugins: plugins).map(\.id)
    }

    @Test func theMenuOpensOnlyWhileTheFirstWordIsTyped() {
        #expect(!ids("/").isEmpty)
        #expect(ids("/compact ").isEmpty)
        #expect(ids(" /c").isEmpty)
        #expect(ids("hello /c").isEmpty)
    }

    @Test func commandsComeFirstThenSkillsThenPluginCommands() {
        let all = ids("/")
        #expect(all.prefix(SlashCommands.builtins.filter(\.experiments.isEmpty).count).allSatisfy { $0.hasPrefix("command:") })
        // A skill named like a built-in, and one that is not user-invocable, are not offered.
        #expect(!all.contains("skill:compact"))
        #expect(!all.contains("skill:hidden"))
        // A plugin command loses to a skill of the same name.
        let beforeAliases = all.filter { !$0.hasPrefix("model-oneshot:") }
        #expect(beforeAliases.suffix(3) == ["skill:code-review", "skill:pstack:tdd", "plugin-command:deploy"])
    }

    @Test func matchingIsByNameOrSegmentPrefix() {
        #expect(ids("/CO").prefix(2) == ["command:compact", "skill:code-review"])
        #expect(ids("/tdd") == ["skill:pstack:tdd"])
        #expect(ids("/review") == ["skill:code-review"])
        #expect(ids("/llm") == ["command:debug-llm-request"])
    }

    /// suggestions.test.ts: an exact name, then a whole-name prefix, then a segment prefix,
    /// across the row kinds; equal matches keep their listed order.
    @Test func betterNameMatchesComeFirst() {
        let skills = ["auto-lint", "run-lint", "lint", "lint-fix", "lint-staged"].map {
            InvocableSkill(name: $0, description: "Check", scope: "project")
        }
        let plugin = PluginSlashCommand(name: "lint-all", description: nil, expansion: "x", pluginName: "ops")
        func names(_ input: String) -> [String] {
            SlashCommands.suggestions(input, skills: skills, plugins: [plugin]).map(\.display)
        }
        #expect(names("/LINT") == ["/lint", "/lint-fix", "/lint-staged", "/lint-all", "/auto-lint", "/run-lint"])
        #expect(names("/").filter { $0.contains("lint") } == ["/auto-lint", "/run-lint", "/lint", "/lint-fix", "/lint-staged", "/lint-all"])
        #expect(InlineSkills.suggestions("lint", skills: skills).map(\.display)
            == ["$lint", "$lint-fix", "$lint-staged", "$auto-lint", "$run-lint"])
    }

    /// suggestions.test.ts: rows found only by a word prefix of their shown description follow
    /// the name matches; every typed word must start a description word.
    @Test func descriptionWordsFindRowsAfterNameMatches() {
        #expect(ids("/reset") == ["command:clear"])
        #expect(ids("/first") == ["skill:pstack:tdd"])
        #expect(ids("/ops").last == "plugin-command:deploy")
        #expect(ids("/irst").isEmpty)
        #expect(SlashCommands.matchesWords("Test first", "te-fi"))
        #expect(!SlashCommands.matchesWords("Test first", "te-xi"))
        #expect(!SlashCommands.matchesWords("Test first", "--"))
    }

    @Test func rowsCarryTheWebReplacementAndDescription() throws {
        let rows = SlashCommands.suggestions("/", skills: skills, plugins: plugins)
        let clear = try #require(rows.first { $0.id == "command:clear" })
        #expect(clear.replacement == "/clear")
        #expect(clear.available)
        #expect(rows.first { $0.id == "command:compact" }?.replacement == "/compact ")
        #expect(rows.first { $0.id == "command:side" }?.available == true)
        #expect(rows.first { $0.id == "command:vim" }?.available == false)
        let review = try #require(rows.first { $0.id == "skill:code-review" })
        #expect(review.display == "/code-review [pr]")
        #expect(review.replacement == "/code-review ")
        #expect(review.description == "Review code (project)")
        #expect(rows.first { $0.id == "skill:pstack:tdd" }?.description == "Test first (user)")
        let deploy = try #require(rows.first { $0.id == "plugin-command:deploy" })
        #expect(deploy.replacement == "Deploy the app")
        #expect(deploy.description == "Plugin command (plugin:ops)")
    }

    @Test func shadowedPluginSkillsAreListedQualifiedAfterTheRest() {
        let list = InvocableSkill.list([
            "skills": [["name": "tdd", "description": "d", "scope": "project"]],
            "shadowedPluginSkills": [["name": "tdd", "description": "d", "scope": "global", "pluginName": "zeta"],
                                     ["name": "tdd", "description": "d", "scope": "global", "pluginName": "alpha"]],
        ])
        #expect(list.map(\.name) == ["tdd", "alpha:tdd", "zeta:tdd"])
    }

    @Test func typedCommandsParseAsTheWebParsesThem() {
        #expect(SlashCommands.parse("hello", skills: skills) == nil)
        #expect(SlashCommands.parse("/clear", skills: skills) == .clear(soft: false))
        #expect(SlashCommands.parse("  /clear --soft ", skills: skills) == .clear(soft: true))
        #expect(SlashCommands.parse("/clear all", skills: skills) == .invalid("Unknown command: /clear all"))
        #expect(SlashCommands.parse("/compact -t 5000 -m openai:gpt-5\nthen fix the tests", skills: skills)
            == .compact(maxOutputTokens: 5000, model: "openai:gpt-5", continueMessage: "then fix the tests"))
        #expect(SlashCommands.parse("/compact", skills: skills) == .compact(maxOutputTokens: nil, model: nil, continueMessage: nil))
        #expect(SlashCommands.parse("/compact -m haiku", skills: skills)
            == .compact(maxOutputTokens: nil, model: "anthropic:claude-haiku-5-5", continueMessage: nil))
        #expect(SlashCommands.parse("/compact -m nope", skills: skills)
            == .invalid("Invalid model format: \"nope\". Use an alias or provider:model-id."))
        #expect(SlashCommands.parse("/compact -t 0", skills: skills) == .invalid("Unknown command: /compact -t requires a positive number, got 0"))
        #expect(SlashCommands.parse("/compact now", skills: skills) == .invalid("Unknown command: /compact Unexpected argument: now"))
        #expect(SlashCommands.parse("/vim", skills: skills) == .unavailable("/vim is not available in the iOS app."))
        #expect(SlashCommands.parse("/fast", skills: skills) == .speedToggle(ultrafast: false))
        #expect(SlashCommands.parse(" /ultrafast ", skills: skills) == .speedToggle(ultrafast: true))
        #expect(SlashCommands.parse("/fast on now", skills: skills) == .invalid("'on now' is not valid for /fast. Usage: /fast"))
        #expect(SlashCommands.parse("/nope x", skills: skills) == .invalid("Unknown command: /nope x"))
        #expect(SlashCommands.parse("/hidden", skills: skills) == .invalid("Unknown command: /hidden"))
    }

    @Test func aSkillSendNamesTheSkillForTheModel() throws {
        guard case .skill(let s, let text, let args)? = SlashCommands.parse("/code-review  fix #12 \nthanks", skills: skills) else {
            Issue.record("not a skill")
            return
        }
        #expect(s.name == "code-review")
        #expect(text == "Using skill code-review: fix #12 \nthanks")
        #expect(args == "fix #12 \nthanks")
        #expect(SlashCommands.parse("/pstack:tdd", skills: skills) == .skill(skills[1], text: "Use skill pstack:tdd", arguments: ""))
        // Without a separator the name is not the skill's.
        #expect(SlashCommands.parse("/code-reviewer", skills: skills) == .invalid("Unknown command: /code-reviewer"))
        let meta = SlashCommands.skillMetadata(s, rawCommand: "/code-review fix", arguments: "fix")
        #expect(meta["agentSkillRefs"] == [["skillName": "code-review", "scope": "project", "source": "slash"]])
        #expect(meta["commandPrefix"] == "/code-review")
    }

    @Test func compactionGoesOutAsTheWebBuildsIt() throws {
        let body = SlashCommands.compactionRequest(
            workspaceId: "ws", maxOutputTokens: 5000, model: nil, continueMessage: "then fix the tests", attachments: [],
            base: ["model": "anthropic:sonnet", "agentId": "exec", "thinkingLevel": "high", "muxMetadata": ["type": "normal"]],
            compactDefaults: ["modelString": " openai:mini ", "thinkingLevel": "low"])
        let message = try #require(body["message"]?.string)
        // 5000 tokens at 1.3 tokens per word.
        #expect(message.contains("approximately 3846 words."))
        #expect(message.hasSuffix("\n\nThe user wants to continue with: then fix the tests"))
        let o = try #require(body["options"])
        #expect(o["agentId"] == "compact")
        #expect(o["model"] == "openai:mini")
        #expect(o["thinkingLevel"] == "low")
        #expect(o["maxOutputTokens"] == 5000)
        #expect(o["skipAiSettingsPersistence"] == true)
        #expect(o["toolPolicy"] == [["regex_match": ".*", "action": "disable"]])
        let meta = try #require(o["muxMetadata"])
        #expect(meta["type"] == "compaction-request")
        #expect(meta["rawCommand"] == "/compact -t 5000\nthen fix the tests")
        #expect(meta["commandPrefix"] == "/compact -t 5000")
        // The follow-up keeps the user's own model, agent and thinking.
        #expect(meta["parsed"]?["followUpContent"] == ["text": "then fix the tests", "model": "anthropic:sonnet", "agentId": "exec", "thinkingLevel": "high"])
        #expect(meta["parsed"]?["model"] == "openai:mini")
        #expect(meta["requestedModel"] == "openai:mini")
    }

    @Test func aBareCompactUsesTheComposerModel() {
        let body = SlashCommands.compactionRequest(workspaceId: "ws", maxOutputTokens: nil, model: nil, continueMessage: nil, attachments: [],
                                                   base: ["model": "anthropic:sonnet", "agentId": "exec"], compactDefaults: nil)
        #expect(body["message"]?.string?.contains("approximately 2000 words.") == true)
        #expect(body["options"]?["model"] == "anthropic:sonnet")
        #expect(body["options"]?["muxMetadata"]?["parsed"] == [:])
        #expect(body["options"]?["muxMetadata"]?["rawCommand"] == "/compact")
    }

    @Test func clearTruncatesAllOfTheHistoryOnceTheTranscriptIsLoaded() async {
        let server = FakeServer()
        let store = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                              call: { try await server.call($0, $1) })
        store.draft.setText("/clear")
        await store.clear(soft: false, typed: "/clear")
        #expect(server.bodies("workspace/truncateHistory").isEmpty)
        store.apply(["type": "caught-up", "workspaceId": "ws"])
        await store.clear(soft: false, typed: "/clear")
        #expect(server.bodies("workspace/truncateHistory") == [["workspaceId": "ws", "percentage": 1]])
        #expect(store.draft.text == "")
        #expect(store.commandNotice?.text == "Chat history cleared")
        #expect(store.commandNotice?.kind == .success)
    }

    /// An informational notice (a side chat closed elsewhere) is not a command result: it renders
    /// as info and leaves the error a failed command left.
    @Test func anInfoNoticeKeepsTheErrorASuccessNoticeWouldClear() async throws {
        let server = FakeServer()
        let store = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                              call: { try await server.call($0, $1) })
        server.failures["workspace/truncateHistory"] = APIError.rejected("busy")
        store.apply(["type": "caught-up", "workspaceId": "ws"])
        store.draft.setText("/clear")
        await store.clear(soft: false, typed: "/clear")
        #expect(store.lastError != nil)

        store.notice("The side chat was closed elsewhere.", kind: .info)
        #expect(store.commandNotice?.kind == .info)
        #expect(store.lastError != nil)

        store.notice("Model changed to sonnet")
        #expect(store.commandNotice?.kind == .success)
        #expect(store.lastError == nil)
    }
}
