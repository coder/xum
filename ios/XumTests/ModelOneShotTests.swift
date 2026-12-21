import Foundation
import Testing
@testable import Xum

/// The web's `/<alias>[+level] message` one-shot (slashCommands/parser.ts parseOneshotCommandKey,
/// ChatInput/prepareMessagePayload.ts).
@MainActor
struct ModelOneShotTests {
    private let sonnet = "anthropic:claude-sonnet-5-6"
    private let opus = "anthropic:claude-opus-5-6"
    private let haiku = "anthropic:claude-haiku-5-5"

    private func oneShot(_ text: String, skills: [InvocableSkill] = []) -> SlashCommands.OneShot? {
        if case .modelOneShot(let o)? = SlashCommands.parse(text, skills: skills) { return o }
        return nil
    }

    @Test func aliasesAndThinkingFormsParseAsTheWebParsesThem() {
        #expect(oneShot("/sonnet hello") == .init(model: sonnet, thinking: nil, message: "hello"))
        #expect(oneShot("/opus+high review my changes") == .init(model: opus, thinking: .level(.high), message: "review my changes"))
        #expect(oneShot("/haiku+0 explain") == .init(model: haiku, thinking: .index(0), message: "explain"))
        #expect(oneShot("/haiku+med x") == .init(model: haiku, thinking: .level(.medium), message: "x"))
        #expect(oneShot("/+2 hi") == .init(model: nil, thinking: .index(2), message: "hi"))
        #expect(oneShot("/+HIGH hi") == .init(model: nil, thinking: .level(.high), message: "hi"))
        // Only spaces after the key are dropped: a multiline message keeps its lines.
        #expect(oneShot("/haiku   first\nsecond") == .init(model: haiku, thinking: nil, message: "first\nsecond"))
    }

    @Test func aBadAliasOrLevelIsAnUnknownCommand() {
        for text in ["/nope+2 x", "/opus+ x", "/opus+10 x", "/opus+02 x", "/opus+ultra x", "/Sonnet x", "/+ x"] {
            let key = String(text.dropFirst().prefix { $0 != " " })
            #expect(SlashCommands.parse(text, skills: []) == .invalid("Unknown command: /\(key) x"), "\(text)")
        }
    }

    @Test func anAliasWithoutAMessageShowsTheModelHelp() {
        #expect(SlashCommands.parse("/sonnet", skills: []) == .invalid(SlashCommands.modelHelp))
        #expect(SlashCommands.parse("/+2   ", skills: []) == .invalid(SlashCommands.modelHelp))
    }

    @Test func builtInsComeFirstAndAliasesBeatSkills() {
        let skill = InvocableSkill(name: "sonnet", description: "Shadowed", scope: "project")
        #expect(oneShot("/sonnet hi", skills: [skill]) == .init(model: sonnet, thinking: nil, message: "hi"))
        #expect(oneShot("/compact") == nil)
    }

    @Test func aNumericLevelIndexesTheModelsLadderAndClampsAtItsTop() {
        let ladder = ThinkingPolicy.allowedLevels(for: haiku)
        #expect(SlashCommands.ThinkingInput.index(0).resolve(for: haiku) == ladder.first)
        #expect(SlashCommands.ThinkingInput.index(9).resolve(for: haiku) == ladder.last)
        #expect(SlashCommands.ThinkingInput.level(.max).resolve(for: haiku) == .max)
    }

    @Test func theMenuOffersEachAliasAfterTheOtherRows() {
        let rows = SlashCommands.suggestions("/", skills: [], plugins: [])
        let aliasIds = rows.map(\.id).filter { $0.hasPrefix("model-oneshot:") }
        #expect(aliasIds == ModelIdentity.aliases.keys.sorted().map { "model-oneshot:\($0)" })
        #expect(rows.last?.id.hasPrefix("model-oneshot:") == true)
        let haikuRow = SlashCommands.suggestions("/hai", skills: [], plugins: []).first { $0.id == "model-oneshot:haiku" }
        #expect(haikuRow?.replacement == "/haiku ")
    }

    @Test func aOneShotSendsItsModelAndLevelForThatMessageOnly() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        let typed = "/opus+0 review it"
        let o = try #require(oneShot(typed))
        try await s.send(typed, options: ["model": .string(sonnet), "agentId": "exec", "thinkingLevel": "medium"], oneShot: o)
        for _ in 0..<20 { await Task.yield() }
        let sent = try #require(server.bodies("workspace/sendMessage").first)
        #expect(sent["message"]?.string == "review it")
        let options = try #require(sent["options"])
        #expect(options["model"]?.string == opus)
        #expect(options["thinkingLevel"]?.string == ThinkingPolicy.allowedLevels(for: opus).first?.rawValue)
        #expect(options["skipAiSettingsPersistence"]?.bool == true)
        #expect(options["autoModelRouting"]?.bool == false)
        #expect(options["autoThinkingLevel"]?.bool == false)
        #expect(options["muxMetadata"]?["requestedModel"]?.string == opus)
        #expect(options["muxMetadata"]?["rawCommand"]?.string == typed)
        #expect(options["muxMetadata"]?["commandPrefix"]?.string == "/opus+0")
        server.finishSend()
    }

    @Test func aThinkingOnlyOneShotKeepsTheComposerModelAndItsRouting() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        let o = try #require(oneShot("/+high hi"))
        try await s.send("/+high hi", options: ["model": .string(sonnet), "agentId": "exec", "thinkingLevel": "low"], oneShot: o)
        for _ in 0..<20 { await Task.yield() }
        let options = try #require(server.bodies("workspace/sendMessage").first?["options"])
        #expect(options["model"]?.string == sonnet)
        #expect(options["thinkingLevel"]?.string == "high")
        #expect(options["skipAiSettingsPersistence"]?.bool == true)
        #expect(options["autoModelRouting"] == nil)
        #expect(options["autoThinkingLevel"]?.bool == false)
        server.finishSend()
    }

    /// The composer's reasoning, speed and Auto choices go with the send; a one-shot level still ends Auto thinking.
    @Test func aSendCarriesTheComposerSelection() async throws {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        let selection = AgentDefaults.Selection(reasoningMode: "pro", autoModel: true, autoThinking: true).sendOptions(autoRouting: true)
        let o = try #require(oneShot("/+high hi"))
        let selected = selection.merging(["model": .string(sonnet), "agentId": "exec", "thinkingLevel": "low"]) { _, new in new }
        try await s.send("/+high hi", options: selected, oneShot: o)
        for _ in 0..<20 { await Task.yield() }
        let options = try #require(server.bodies("workspace/sendMessage").first?["options"])
        #expect(options["model"]?.string == sonnet)
        #expect(options["reasoningMode"]?.string == "pro")
        #expect(options["autoModelRouting"]?.bool == true)
        #expect(options["autoThinkingLevel"]?.bool == false)
        server.finishSend()
    }
}

extension ModelOneShotTests {
    /// applyCompactionOverrides: compaction resolves as the compact agent, so its Settings reasoning
    /// (or the implicit Exec base's) outranks the chat's.
    @Test func compactionTakesTheCompactAgentsReasoning() async throws {
        let server = FakeServer()
        server.answers["config/getConfig"] = ["agentAiDefaults": ["exec": ["reasoningMode": "pro"]]]
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        let sonnet = self.sonnet
        let done = Task {
            await s.compact(maxOutputTokens: nil, model: nil, continueMessage: nil, typed: "/compact", attachments: [],
                            options: ["model": .string(sonnet), "agentId": "exec", "thinkingLevel": "low", "reasoningMode": "standard"],
                            dispatch: .toolEnd)
        }
        for _ in 0..<20 { await Task.yield() }
        let options = try #require(server.bodies("workspace/sendMessage").first?["options"])
        #expect(options["agentId"] == "compact")
        #expect(options["reasoningMode"] == "pro")
        server.finishSend()
        await done.value
    }
}
