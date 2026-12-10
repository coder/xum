import Foundation
import Testing
@testable import Xum

/// /goal as the web's registry parses it and chatCommands.ts handleGoalCommand runs it (#8400).
@MainActor
struct SlashGoalTests {
    private func parse(_ text: String) -> SlashCommands.Command? { SlashCommands.parse(text, skills: []) }

    private func store(_ server: FakeServer) -> ChatStore {
        ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                  call: { try await server.call($0, $1) })
    }

    private let usage = "/goal [-b <amount>] [--turns <n>] <objective>|budget <amount>|clear"

    /// iOS Smart Punctuation types `--` as an em dash and quotes as curly ones (a paste can carry
    /// them too): the header's flags and quoted words still read as the user meant them.
    @Test func smartPunctuationInTheHeaderReadsAsTyped() {
        #expect(parse("/goal \u{2014}turns 3 smart test") == .goal(.set(objective: "smart test", budgetCents: nil, turnCap: 3)))
        #expect(parse("/goal \u{2013}turns 2 x") == .goal(.set(objective: "x", budgetCents: nil, turnCap: 2)))
        #expect(parse("/goal complete \u{2014}summary \u{201C}all done\u{201D}") == .goal(.complete(summary: "all done")))
        #expect(parse("/clear \u{2014}soft") == .clear(soft: true))
        // A dash between words is the objective's own text.
        #expect(parse("/goal fix it \u{2014} then ship") == .goal(.set(objective: "fix it \u{2014} then ship", budgetCents: nil, turnCap: nil)))
    }

    @Test func subcommandsParseAsTheWebParsesThem() {
        #expect(parse("/goal") == .goal(.show))
        #expect(parse("/goal pause") == .goal(.pause))
        #expect(parse("/goal Resume") == .goal(.resume))
        #expect(parse("/goal clear") == .goal(.clear))
        #expect(parse("/goal clear\nnow") == .invalid("'now' is not valid for /goal. Usage: \(usage)"))
        #expect(parse("/goal complete") == .goal(.complete(summary: nil)))
        #expect(parse("/goal complete --summary \"all  done \"") == .goal(.complete(summary: "all  done")))
        #expect(parse("/goal complete --summary") == .goal(.complete(summary: nil)))
        #expect(parse("/goal complete --force") == .invalid("Unknown flag for /goal: --force. Usage: \(usage)"))
        #expect(parse("/goal complete now") == .invalid("'now' is not valid for /goal. Usage: /goal complete --summary \"<summary>\""))
        #expect(parse("/goal budget $5.25") == .goal(.budget(cents: 525)))
        #expect(parse("/goal budget 0") == .goal(.budget(cents: 0)))
        #expect(parse("/goal budget") == .invalid("/goal requires arguments. Usage: /goal budget <amount>"))
        #expect(parse("/goal budget 5 6") == .invalid("'5 6' is not valid for /goal. Usage: /goal budget <amount>"))
        #expect(parse("/goal budget five") == .invalid("'five' is not valid for /goal. Usage: /goal budget <amount>"))
    }

    @Test func anObjectiveTakesTheLeadingFlagsAndTheLinesAfterIt() {
        #expect(parse("/goal ship it") == .goal(.set(objective: "ship it", budgetCents: nil, turnCap: nil)))
        #expect(parse("/goal -b 500c --turns 3 fix -b flags") == .goal(.set(objective: "fix -b flags", budgetCents: 500, turnCap: 3)))
        #expect(parse("/goal --turns 2 \"quoted words\"") == .goal(.set(objective: "quoted words", budgetCents: nil, turnCap: 2)))
        #expect(parse("/goal ship it\nwith tests") == .goal(.set(objective: "ship it\nwith tests", budgetCents: nil, turnCap: nil)))
        #expect(parse("/goal ship it\n\n  with tests\n") == .goal(.set(objective: "ship it\n\n  with tests", budgetCents: nil, turnCap: nil)))
        #expect(parse("/goal -b 5\nbody only") == .goal(.set(objective: "body only", budgetCents: 500, turnCap: nil)))
        #expect(parse("/goal -b") == .invalid("/goal requires arguments. Usage: \(usage)"))
        #expect(parse("/goal -b lots x") == .invalid("'lots' is not valid for /goal. Usage: \(usage)"))
        #expect(parse("/goal --turns 0 x") == .invalid("'0' is not valid for /goal. Usage: \(usage)"))
        #expect(parse("/goal -b 5 --turns 2") == .invalid("/goal requires arguments. Usage: \(usage)"))
        #expect(SlashCommands.suggestions("/go", skills: [], plugins: []).first?.available == true)
    }

    @Test func showOpensTheGoalTabOrSaysThereIsNone() async {
        let server = FakeServer()
        server.answers["workspace/getGoal"] = ["goal": .null]
        let s = store(server)
        await s.goal(.show, typed: "/goal")
        #expect(s.commandNotice?.text == "No goal is set. Use /goal <objective> to create one.")
        #expect(s.goalTabRequest == nil)
        server.answers["workspace/getGoal"] = ["goal": goal("g1", "active")]
        await s.goal(.show, typed: "/goal")
        #expect(s.goalTabRequest?.completeInput == false)
    }

    @Test func pauseAndCompleteNeedAGoalThatCanTakeThem() async {
        let server = FakeServer()
        server.answers["workspace/getGoal"] = ["goal": goal("g1", "complete")]
        let s = store(server)
        s.draft.setText("/goal pause")
        await s.goal(.pause, typed: "/goal pause")
        #expect(s.lastError == "No running goal to pause.")
        #expect(s.draft.text == "/goal pause")
        await s.goal(.complete(summary: nil), typed: "/goal complete")
        #expect(s.lastError == "No goal to complete.")
        #expect(server.bodies("workspace/setGoal").isEmpty)

        server.answers["workspace/getGoal"] = ["goal": goal("g1", "paused")]
        await s.goal(.complete(summary: nil), typed: "/goal complete")
        #expect(s.goalTabRequest?.completeInput == true)
        await s.goal(.resume, typed: "/goal resume")
        await s.goal(.complete(summary: "done"), typed: "/goal complete --summary done")
        #expect(server.bodies("workspace/setGoal") == [
            ["workspaceId": "ws", "status": "active", "expectedGoalId": "g1"],
            ["workspaceId": "ws", "status": "complete", "completionSummary": "done", "expectedGoalId": "g1"],
        ])
        #expect(s.commandNotice?.text == "Goal marked complete")
    }

    @Test func aNewObjectiveTakesTheDefaultsForWhatWasNotTyped() async {
        let server = FakeServer()
        server.answers["workspace/getGoal"] = ["goal": .null]
        server.answers["config/getConfig"] = ["goalDefaults": ["defaultBudgetCents": 300, "defaultTurnCap": 8, "alwaysRequireExplicitBudget": true]]
        server.answers["workspace/goalDefaults/get"] = ["defaultTurnCap": 4]
        let s = store(server)
        await s.goal(.set(objective: "ship", budgetCents: nil, turnCap: nil), typed: "/goal ship")
        await s.goal(.set(objective: "ship", budgetCents: 0, turnCap: 2), typed: "/goal -b 0 --turns 2 ship")
        #expect(server.bodies("workspace/setGoal") == [
            ["workspaceId": "ws", "objective": "ship", "budgetCents": 300, "turnCap": 4, "expectedGoalId": .null],
            ["workspaceId": "ws", "objective": "ship", "budgetCents": .null, "turnCap": 2, "expectedGoalId": .null],
        ])
        #expect(s.goalTabRequest != nil)
        #expect(s.commandNotice == nil)
    }

    @Test func aRefusedWritePutsTheCommandBack() async {
        let server = FakeServer()
        server.answers["workspace/getGoal"] = ["goal": goal("g1", "active")]
        server.failures["workspace/setGoal"] = APIError.rejected("goal conflict")
        server.answers["workspace/clearGoal"] = ["cleared": false]
        let s = store(server)
        s.draft.setText("/goal budget 5")
        await s.goal(.budget(cents: 500), typed: "/goal budget 5")
        #expect(s.lastError == "Goal changed in another window. Please try again.")
        #expect(s.draft.text == "/goal budget 5")
        #expect(s.goalTabRequest == nil)
        await s.goal(.clear, typed: "/goal clear")
        #expect(s.commandNotice?.text == "No goal was set")
    }

    private func goal(_ id: String, _ status: String) -> JSONValue {
        ["goalId": .string(id), "objective": "o", "status": .string(status)]
    }
}
